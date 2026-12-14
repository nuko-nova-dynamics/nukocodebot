#!/usr/bin/env python3
"""nuko-box-services: Neon (Antigravity) tokens and a narrow memory relay for instabox worker boxes.

Runs on home-server as a user service on loopback. `tailscale serve --tcp` publishes it on the
tailnet with PROXY protocol v1, so each connection starts with the caller's tailnet address. A
caller is accepted only when `tailscale whois` shows a `tag:agentbox` node whose name matches a
running instabox box with metadata `role=nuko-worker`.

Routes (see README.md):
  GET  /healthz                                             no caller check, no data
  GET  /whoami                                              the caller check alone (box, node)
  GET  /neon/token                                          an Antigravity access token file
  POST /hindsight/v1/default/banks/<bank>/memories/recall   recall from the shared bank
  POST /hindsight/v1/default/banks/<bank>/memories          append one memory to the shared bank
  GET  /hindsight/v1/default/banks/<bank>/memories/list     `?limit=1` only (a readability check)
  POST /graphiti/v1/search                                  search the shared group
  POST /graphiti/v1/episodes                                add one episode to the shared group
  CONNECT <host>:443                                        a tunnel to one of Antigravity's
                                                            Google hosts or Go's module hosts
                                                            (EGRESS_HOSTS), so Google sees
                                                            home-server's address, not a box's
Everything else answers 403. Standard library only, Python 3.12.
"""

from __future__ import annotations

import fcntl
import hashlib
import io
import ipaddress
import json
import logging
import os
import re
import select
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Generator
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

log = logging.getLogger('nuko-box-services')

MAX_BODY = 256 * 1024
SHARED_BANK = 'nuko-shared'
AGENTBOX_TAG = 'tag:agentbox'
WORKER_ROLE = 'nuko-worker'

# Every host Antigravity (agy 1.5.25) and Nuko's Antigravity code contacted in a full Neon turn
# with a tool call, provider status, model list and usage, captured on 2026-12-09 through a
# logging proxy with all other egress blocked (README, "Egress for Antigravity"). Exact names only.
# Go's module proxy and checksum database are added so Go in a Neon thread's shell commands can
# download modules (approved by the owner, 2026-12-09). A host missing here shows up in the log as
# `CONNECT <host> 403`.
EGRESS_HOSTS = frozenset(
    {
        'daily-cloudcode-pa.googleapis.com',  # turns, model list, usage
        'aicode.googleapis.com',  # agent configuration (JetskiRemoteAgentProxyService)
        'www.googleapis.com',  # account info for the signed-in user
        'play.googleapis.com',  # agy's own telemetry
        'lh3.googleusercontent.com',  # the account's profile picture
        'proxy.golang.org',  # Go's default module proxy (GOPROXY)
        'sum.golang.org',  # Go's checksum database (GOSUMDB)
    }
)
EGRESS_PORT = 443
EGRESS_IDLE = 15 * 60.0  # seconds without a byte either way before a tunnel is closed
EGRESS_PER_BOX = 48  # open tunnels per box
EGRESS_TOTAL = 256  # open tunnels for all boxes
_HOSTNAME = re.compile(r'(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}')


class Denied(Exception):
    def __init__(self, status: int, reason: str):
        super().__init__(reason)
        self.status = status
        self.reason = reason
        self.box: str | None = None  # the verified caller, when the refusal came after the check


# ----------------------------------------------------------------------------- configuration


@dataclass(frozen=True)
class Config:
    listen_host: str = '127.0.0.1'
    listen_port: int = 8890
    bank: str = SHARED_BANK
    hindsight_url: str | None = None
    hindsight_key: str | None = None
    graphiti_url: str | None = None
    graphiti_key: str | None = None
    neon_grant_file: str | None = None
    documents_db: str = ':memory:'
    test_mode: bool = False
    instabox: str = 'instabox'
    tailscale: str = 'tailscale'
    egress_hosts: frozenset[str] = EGRESS_HOSTS


def _test_egress_hosts(value: str, test_mode: bool) -> frozenset[str]:
    """Extra CONNECT hosts for a test-mode instance only (for example an address echo service,
    to show which public address the tunnels leave from)."""
    hosts = frozenset(h.strip().lower() for h in value.split(',') if h.strip())
    if hosts and not test_mode:
        raise ValueError('NUKO_BOX_SERVICES_TEST_EGRESS_HOSTS needs test mode')
    for host in hosts:
        if not _HOSTNAME.fullmatch(host):
            raise ValueError(f'not a host name: {host!r}')
    return hosts


def _base_url(value: str | None) -> str | None:
    value = (value or '').strip()
    if not value:
        return None
    if not re.match(r'^https?://', value):
        raise ValueError('memory URLs must start with http:// or https://')
    return value.rstrip('/') + '/'


def config_from_env(env: dict[str, str]) -> Config:
    listen = env.get('NUKO_BOX_SERVICES_LISTEN', '127.0.0.1:8890')
    host, _, port = listen.rpartition(':')
    if not ipaddress.ip_address(host).is_loopback:
        raise ValueError('NUKO_BOX_SERVICES_LISTEN must be a loopback address')
    test_mode = env.get('NUKO_BOX_SERVICES_TEST_MODE', '') == '1'
    bank = env.get('NUKO_BOX_SERVICES_BANK', SHARED_BANK).strip()
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,100}', bank):
        raise ValueError('NUKO_BOX_SERVICES_BANK must hold only letters, digits, _ and -')
    if test_mode and bank == SHARED_BANK:
        raise ValueError(f'test mode never runs against {SHARED_BANK}; set NUKO_BOX_SERVICES_BANK')
    return Config(
        listen_host=host,
        listen_port=int(port),
        bank=bank,
        hindsight_url=_base_url(env.get('NUKO_BOX_HINDSIGHT_URL') or env.get('NUKO_HINDSIGHT_URL')),
        hindsight_key=(env.get('NUKO_HINDSIGHT_API_KEY') or '').strip() or None,
        graphiti_url=_base_url(env.get('NUKO_BOX_GRAPHITI_URL') or env.get('NUKO_GRAPHITI_URL')),
        graphiti_key=(env.get('NUKO_GRAPHITI_API_KEY') or '').strip() or None,
        neon_grant_file=(env.get('NUKO_BOX_NEON_GRANT_FILE') or '').strip() or None,
        documents_db=env.get('NUKO_BOX_SERVICES_DOCUMENTS')
        or os.path.expanduser(f'~/.nuko/box-services/documents-{bank}.sqlite'),
        test_mode=test_mode,
        instabox=env.get('NUKO_BOX_SERVICES_INSTABOX', 'instabox'),
        tailscale=env.get('NUKO_BOX_SERVICES_TAILSCALE', 'tailscale'),
        egress_hosts=EGRESS_HOSTS
        | _test_egress_hosts(env.get('NUKO_BOX_SERVICES_TEST_EGRESS_HOSTS', ''), test_mode),
    )


# ----------------------------------------------------------------------------- caller check


@dataclass(frozen=True)
class Caller:
    box: str  # instabox box name
    node: str  # Tailscale node name (first DNS label)
    ip: str


def tailnet_host_for_box(name: str) -> str:
    """The Tailscale host name a worker box gives itself (fleet scripts/nuko-worker/boot.sh)."""
    host = name.removeprefix('instabox-')[:50]
    if not host.startswith('nuko-worker'):
        host = 'nuko-worker-' + host
    return host.lower()


Runner = Callable[[list[str]], str]

# Known local failures, logged as fixed labels so stderr text never reaches the log.
CLI_FAILURE_LABELS = (
    ('Bad owner or permissions', 'ssh refused a config file (owner or mode)'),
    ('Permission denied', 'ssh authentication refused'),
    ('Could not resolve hostname', 'host name not resolved'),
    ('not signed in', 'instabox CLI not signed in'),
)


def cli_failure_label(stderr: str) -> str:
    for needle, label in CLI_FAILURE_LABELS:
        if needle in stderr:
            return f' ({label})'
    return ''


def run_cli(argv: list[str]) -> str:
    env = {**os.environ, 'INSTABOX_NO_UPDATE_CHECK': '1'}
    done = subprocess.run(argv, capture_output=True, text=True, timeout=30, env=env, check=False)
    if done.returncode != 0:
        # Never log stderr itself: over `instabox ssh` it can carry the box's own output.
        raise RuntimeError(
            f'{argv[0]} {argv[1]} exited {done.returncode}{cli_failure_label(done.stderr)}'
        )
    return done.stdout


class CallerCheck:
    """whois on the caller's tailnet address, a cached `instabox ls` of live worker boxes, then the
    box's own tailnet addresses read over instabox's channel (`instabox ssh <box> tailscale ip`).

    The last step binds the caller to the instabox box: a node can choose its host name, but not
    the addresses the real box reports through instabox.
    """

    def __init__(
        self,
        config: Config,
        run: Runner = run_cli,
        clock: Callable[[], float] = time.monotonic,
        whois_ttl: float = 60.0,
        boxes_ttl: float = 30.0,
        boxes_refresh_floor: float = 5.0,
        boxes_stale_limit: float = 600.0,
        box_ips_ttl: float = 600.0,
    ):
        self.config = config
        self.run = run
        self.clock = clock
        self.whois_ttl = whois_ttl
        self.boxes_ttl = boxes_ttl
        self.boxes_refresh_floor = boxes_refresh_floor
        self.boxes_stale_limit = boxes_stale_limit
        self._lock = threading.Lock()
        self._whois: dict[str, tuple[float, tuple[frozenset[str], str] | None]] = {}
        self._boxes: tuple[float, dict[str, str]] | None = None
        self.box_ips_ttl = box_ips_ttl
        self._box_ips: dict[str, tuple[float, frozenset[str]]] = {}
        self._box_locks: dict[str, threading.Lock] = {}

    def _whois_node(self, ip: str) -> tuple[frozenset[str], str] | None:
        now = self.clock()
        cached = self._whois.get(ip)
        if cached is not None and now - cached[0] < self.whois_ttl:
            return cached[1]
        try:
            info = json.loads(self.run([self.config.tailscale, 'whois', '--json', ip]))
            node = info.get('Node') or {}
            tags = frozenset(node.get('Tags') or [])
            label = str(node.get('Name') or node.get('ComputedName') or '').split('.')[0].lower()
            result = (tags, label) if label else None
        except (RuntimeError, ValueError, subprocess.TimeoutExpired, AttributeError):
            result = None
        if len(self._whois) > 1024:
            self._whois.clear()
        self._whois[ip] = (now, result)
        return result

    def _list_boxes(self) -> dict[str, str]:
        listing = json.loads(
            self.run([self.config.instabox, 'ls', '--meta', f'role={WORKER_ROLE}', '--json'])
        )
        boxes: dict[str, str] = {}
        for box in listing if isinstance(listing, list) else []:
            if not isinstance(box, dict) or box.get('state') != 'running':
                continue
            if (box.get('metadata') or {}).get('role') != WORKER_ROLE:
                continue
            name = box.get('name')
            if isinstance(name, str) and name:
                boxes[tailnet_host_for_box(name)] = name
        return boxes

    def _live_boxes(self, want: str) -> dict[str, str]:
        now = self.clock()
        cached = self._boxes
        fresh = cached is not None and now - cached[0] < self.boxes_ttl
        # A box missing from a fresh listing may have just resumed: list again, at most every 5 s.
        if fresh and (want in cached[1] or now - cached[0] < self.boxes_refresh_floor):
            return cached[1]
        try:
            boxes = self._list_boxes()
        except (RuntimeError, ValueError, subprocess.TimeoutExpired) as error:
            log.warning('instabox listing failed: %s', error)
            if cached is not None and now - cached[0] < self.boxes_stale_limit:
                return cached[1]
            raise Denied(503, 'cannot list instabox boxes right now') from None
        self._boxes = (now, boxes)
        return boxes

    def _box_addresses(self, box: str, ip: str) -> frozenset[str]:
        now = self.clock()
        with self._lock:
            cached = self._box_ips.get(box)
        # A box gets new addresses when it restarts: ask again on a miss, at most every 5 s.
        if cached is not None and (
            (ip in cached[1] and now - cached[0] < self.box_ips_ttl)
            or now - cached[0] < self.boxes_refresh_floor
        ):
            return cached[1]
        try:
            out = self.run([self.config.instabox, 'ssh', box, '--', 'tailscale', 'ip'])
            ips = frozenset(
                str(ipaddress.ip_address(line.strip())) for line in out.splitlines() if line.strip()
            )
        except (RuntimeError, ValueError, subprocess.TimeoutExpired) as error:
            log.warning('could not read the addresses of %s: %s', box, error)
            raise Denied(503, 'cannot confirm the box right now') from None
        with self._lock:
            if len(self._box_ips) > 256:
                self._box_ips.clear()
            self._box_ips[box] = (now, ips)
        return ips

    def check(self, ip: str) -> Caller:
        with self._lock:
            node = self._whois_node(ip)
            if node is None:
                raise Denied(403, 'caller is not a known tailnet node')
            tags, label = node
            if AGENTBOX_TAG not in tags:
                raise Denied(403, f'caller is not tagged {AGENTBOX_TAG}')
            box = self._live_boxes(label).get(label)
            if box is None:
                raise Denied(403, 'caller is not a running nuko-worker box')
            if len(self._box_locks) > 256:
                self._box_locks.clear()
            box_lock = self._box_locks.setdefault(box, threading.Lock())
        # A slow `instabox ssh` holds up only callers claiming the same box.
        with box_lock:
            ips = self._box_addresses(box, ip)
        if ip not in ips:
            raise Denied(403, "caller address is not the box's own")
        return Caller(box=box, node=label, ip=ip)


# ----------------------------------------------------------------------------- rate limits


@dataclass
class Bucket:
    capacity: float
    per_second: float
    tokens: float
    at: float


@dataclass
class RateLimiter:
    """Token buckets per (box, route) plus one shared bucket for all boxes. A route listed in
    `separate_globals` has its own shared bucket, so it never uses up the others' quota."""

    per_minute: dict[str, int]
    global_per_minute: int = 300
    clock: Callable[[], float] = time.monotonic
    separate_globals: dict[str, int] = field(default_factory=lambda: {'egress': 1200})
    _buckets: dict[tuple[str, str], Bucket] = field(default_factory=dict)
    _lock: threading.Lock = field(default_factory=threading.Lock)

    def _refill(self, key: tuple[str, str], per_minute: int) -> Bucket:
        now = self.clock()
        bucket = self._buckets.get(key)
        if bucket is None:
            bucket = Bucket(per_minute, per_minute / 60.0, per_minute, now)
            self._buckets[key] = bucket
        bucket.tokens = min(bucket.capacity, bucket.tokens + (now - bucket.at) * bucket.per_second)
        bucket.at = now
        return bucket

    def allow(self, box: str, route: str) -> bool:
        """Takes one token from both buckets, or from neither: a box over its own limit does not
        use up the shared one."""
        with self._lock:
            if len(self._buckets) > 4096:
                self._buckets.clear()
            if route in self.separate_globals:
                shared = self._refill(('*', route), self.separate_globals[route])
            else:
                shared = self._refill(('*', '*'), self.global_per_minute)
            own = self._refill((box, route), self.per_minute[route])
            if shared.tokens < 1 or own.tokens < 1:
                return False
            shared.tokens -= 1
            own.tokens -= 1
            return True


DEFAULT_LIMITS = {
    'whoami': 6,
    'neon': 6,
    'recall': 60,
    'list': 30,
    'retain': 20,
    'search': 60,
    'episode': 10,
    # New tunnels. One Neon turn opened about 75 in two minutes, 10 of them in the same second.
    'egress': 240,
}


# ----------------------------------------------------------------------------- egress tunnels


def parse_connect_target(target: str, allowed: frozenset[str]) -> str:
    """`host:443` with host in `allowed` -> host. Anything else is refused."""
    host, sep, port = target.rpartition(':')
    host = host.lower().rstrip('.')
    if not sep or port != str(EGRESS_PORT) or not _HOSTNAME.fullmatch(host):
        raise Denied(403, f'only Antigravity hosts on port {EGRESS_PORT}')
    if host not in allowed:
        raise Denied(403, 'host not allowed: only Antigravity hosts')
    return host


def connect_public(host: str, port: int, timeout: float = 10.0) -> socket.socket:
    """Connects from home-server to a public address of `host`; never a private, loopback or
    tailnet one, whatever DNS answers."""
    last: OSError | None = None
    for family, kind, proto, _, address in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM):
        if not ipaddress.ip_address(address[0]).is_global:
            last = OSError(f'{host} resolved to a non-public address')
            continue
        sock = socket.socket(family, kind, proto)
        try:
            sock.settimeout(timeout)
            sock.connect(address)
            return sock
        except OSError as error:
            sock.close()
            last = error
    raise last or OSError(f'{host} has no address')


Connector = Callable[[str, int], socket.socket]

TLS_RECORD_MAX = 5 + 16384 + 256  # one TLS record with its header


def client_hello_name(data: bytes) -> str | None:
    """The server name (SNI) in a TLS ClientHello that fits in the first record; None when the
    hello has none. ValueError when `data` does not start with a whole ClientHello.

    Google's front ends serve every Google host, and Google-hosted apps, on the same addresses,
    so the name a client asks for inside TLS is the real destination, not the CONNECT line's."""
    try:
        if data[0] != 0x16 or data[1] != 3:
            raise ValueError('not a TLS handshake')
        size = int.from_bytes(data[3:5])
        if len(data) < 5 + size:
            raise ValueError('incomplete TLS record')
        record = data[5 : 5 + size]
        if record[0] != 1:
            raise ValueError('not a ClientHello')
        body = record[4 : 4 + int.from_bytes(record[1:4])]
        if len(body) != int.from_bytes(record[1:4]):
            raise ValueError('ClientHello longer than its first record')
        at = 2 + 32  # version, random
        at += 1 + body[at]  # session id
        at += 2 + int.from_bytes(body[at : at + 2])  # cipher suites
        at += 1 + body[at]  # compression methods
        if at == len(body):
            return None
        end = at + 2 + int.from_bytes(body[at : at + 2])
        at += 2
        while at < end:
            kind = int.from_bytes(body[at : at + 2])
            size = int.from_bytes(body[at + 2 : at + 4])
            ext = body[at + 4 : at + 4 + size]
            if len(ext) != size:
                raise ValueError('truncated extension')
            if kind == 0:  # server_name: list length, name type 0, name length, name
                if ext[2] != 0:
                    raise ValueError('unknown server name type')
                return ext[5 : 5 + int.from_bytes(ext[3:5])].decode('ascii').lower().rstrip('.')
            at += 4 + size
        return None
    except (IndexError, UnicodeDecodeError) as error:
        raise ValueError('malformed ClientHello') from error


def read_first_record(client: socket.socket, early: bytes, timeout: float = 10.0) -> bytes:
    """`early` plus whatever else the client sends until its first TLS record is complete (or
    TLS_RECORD_MAX bytes, or `timeout` in all)."""
    data = early
    deadline = time.monotonic() + timeout
    while len(data) < TLS_RECORD_MAX:
        if len(data) >= 5 and len(data) >= 5 + int.from_bytes(data[3:5]):
            break
        left = deadline - time.monotonic()
        if left <= 0:
            break
        client.settimeout(left)
        try:
            chunk = client.recv(TLS_RECORD_MAX - len(data))
        except TimeoutError:
            break
        if not chunk:
            break
        data += chunk
    return data


class TunnelSlots:
    """Counts open tunnels per box and in total."""

    def __init__(self, per_box: int = EGRESS_PER_BOX, total: int = EGRESS_TOTAL):
        self.per_box = per_box
        self.total = total
        self._lock = threading.Lock()
        self._open: dict[str, int] = {}

    def take(self, box: str) -> bool:
        with self._lock:
            if self._open.get(box, 0) >= self.per_box or sum(self._open.values()) >= self.total:
                return False
            self._open[box] = self._open.get(box, 0) + 1
            return True

    def give_back(self, box: str) -> None:
        with self._lock:
            left = self._open.get(box, 1) - 1
            if left > 0:
                self._open[box] = left
            else:
                self._open.pop(box, None)


@dataclass
class Tunnel:
    caller: Caller
    host: str
    upstream: socket.socket
    slots: TunnelSlots
    closed: bool = False

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        try:
            self.upstream.close()
        finally:
            self.slots.give_back(self.caller.box)


SPLICE_BUFFER = 256 * 1024  # bytes held per direction before reading from that side pauses


@dataclass
class _Way:
    """One direction of a tunnel: bytes read from `source` that wait to be written to `sink`."""

    source: socket.socket
    sink: socket.socket
    pending: bytearray
    moved: int = 0  # bytes written to the sink
    sending: bool = True  # the source has not closed its side yet
    shut: bool = False  # the half-close was passed on to the sink

    @property
    def done(self) -> bool:
        return not self.sending and not self.pending


def splice(
    client: socket.socket, early: bytes, upstream: socket.socket, idle: float = EGRESS_IDLE
) -> tuple[int, int]:
    """Copies bytes both ways, each direction with its own buffer, so a side that reads slowly
    holds up only its own direction. A side that stops sending is passed on as a half-close. Ends
    when both directions are done, on an error, or after `idle` seconds without a byte moving.
    `early` is what the client sent after its CONNECT headers. Returns (up, down) bytes."""
    up = _Way(client, upstream, bytearray(early))
    down = _Way(upstream, client, bytearray())
    for sock in (client, upstream):
        sock.setblocking(False)
    poller = select.poll()  # not select(): descriptors above 1024 are normal with many tunnels
    registered: set[int] = set()
    last = time.monotonic()
    try:
        while not (up.done and down.done):
            for sock, reading, writing in ((client, up, down), (upstream, down, up)):
                events = (
                    select.POLLIN if reading.sending and len(reading.pending) < SPLICE_BUFFER else 0
                ) | (select.POLLOUT if writing.pending else 0)
                fd = sock.fileno()
                if events and fd in registered:
                    poller.modify(fd, events)
                elif events:
                    poller.register(fd, events)
                    registered.add(fd)
                elif fd in registered:
                    poller.unregister(fd)
                    registered.discard(fd)
            left = idle - (time.monotonic() - last)
            if left <= 0:
                break
            for fd, event in poller.poll(int(min(left, 30.0) * 1000) + 1):
                reading, writing = (up, down) if fd == client.fileno() else (down, up)
                if event & (select.POLLIN | select.POLLHUP | select.POLLERR) and reading.sending:
                    room = SPLICE_BUFFER - len(reading.pending)
                    try:
                        data = reading.source.recv(min(65536, room)) if room > 0 else None
                    except BlockingIOError:
                        data = None
                    if data == b'':
                        reading.sending = False
                    elif data:
                        reading.pending += data
                        last = time.monotonic()
                if event & select.POLLOUT and writing.pending:
                    try:
                        sent = writing.sink.send(writing.pending)
                    except BlockingIOError:
                        sent = 0
                    del writing.pending[:sent]
                    writing.moved += sent
                    if sent:
                        last = time.monotonic()
            for way in (up, down):
                if way.done and not way.shut:
                    way.sink.shutdown(socket.SHUT_WR)
                    way.shut = True
    except OSError:
        pass
    return up.moved, down.moved


# ----------------------------------------------------------------------------- upstream HTTP


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


_opener = urllib.request.build_opener(_NoRedirect)


def http_json(
    method: str,
    url: str,
    key: str | None,
    body: Any | None,
    timeout: float,
) -> tuple[int, Any]:
    """Returns (status, JSON body or None). Raises OSError when the service does not answer."""
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(url, data=data, method=method)
    request.add_header('Accept', 'application/json')
    if data is not None:
        request.add_header('Content-Type', 'application/json')
    if key:
        request.add_header('Authorization', f'Bearer {key}')
    try:
        with _opener.open(request, timeout=timeout) as response:
            status, raw = response.status, response.read(4 * MAX_BODY)
    except urllib.error.HTTPError as error:
        return error.code, None
    try:
        return status, json.loads(raw) if raw else None
    except ValueError:
        return status, None


Upstream = Callable[[str, str, str | None, Any | None, float], tuple[int, Any]]


# ----------------------------------------------------------------------------- Neon tokens


class NoGrant(Exception):
    pass


class TransientRefreshError(RuntimeError):
    """Temporary upstream failure refreshing the Google grant (e.g. HTTP 5xx)."""


def write_private_json(path: str, value: Any) -> None:
    """Writes JSON atomically: temp file in the same folder, mode 600, then rename."""
    folder = os.path.dirname(os.path.abspath(path))
    fd, temp = tempfile.mkstemp(prefix='.tmp-', dir=folder)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w') as handle:
            json.dump(value, handle)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, path)
    except BaseException:
        try:
            os.unlink(temp)
        except FileNotFoundError:
            pass
        raise


def google_refresh(token_uri: str, form: dict[str, str], timeout: float = 20.0) -> dict[str, Any]:
    request = urllib.request.Request(
        token_uri, data=urllib.parse.urlencode(form).encode(), method='POST'
    )
    request.add_header('Content-Type', 'application/x-www-form-urlencoded')
    try:
        with _opener.open(request, timeout=timeout) as response:
            return json.loads(response.read(MAX_BODY))
    except urllib.error.HTTPError as error:
        reason = 'error'
        try:
            body = json.loads(error.read(MAX_BODY))
            if isinstance(body, dict) and isinstance(body.get('error'), str) and body['error']:
                reason = body['error']
        except (OSError, ValueError):
            pass
        error_type = TransientRefreshError if error.code >= 500 else RuntimeError
        raise error_type(f'Google refused the refresh ({error.code} {reason})') from None


@contextmanager
def grant_lock(grant_file: str) -> Generator[None]:
    """An exclusive lock beside the grant file, held while it is read, refreshed or replaced."""
    fd = os.open(grant_file + '.lock', os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


GRANT_FIELDS = ('client_id', 'client_secret', 'refresh_token')
DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token'


class NeonTokens:
    """Holds the box grant; refreshes it and hands out fresh access tokens."""

    def __init__(
        self,
        grant_file: str | None,
        refresh: Callable[[str, dict[str, str]], dict[str, Any]] = google_refresh,
        clock: Callable[[], float] = time.time,
        min_left: float = 25 * 60,
        cache_ttl: float = 5 * 60,
    ):
        self.grant_file = grant_file
        self.refresh = refresh
        self.clock = clock
        self.min_left = min_left
        self.cache_ttl = cache_ttl
        self._lock = threading.Lock()
        # token, type, expiry (epoch s), fetched_at (epoch s)
        self._access: tuple[str, str, float, float] | None = None
        # The refresh token the held access token came from: a replaced grant drops it.
        self._access_from: str | None = None

    def _grant(self) -> dict[str, Any]:
        if not self.grant_file or not os.path.exists(self.grant_file):
            raise NoGrant()
        mode = os.stat(self.grant_file).st_mode
        if stat.S_IMODE(mode) & 0o077:
            raise RuntimeError('the grant file must be mode 600')
        with open(self.grant_file) as handle:
            grant = json.load(handle)
        if not isinstance(grant, dict) or not all(
            isinstance(grant.get(name), str) and grant[name] for name in GRANT_FIELDS
        ):
            raise RuntimeError('the grant file lacks client_id, client_secret or refresh_token')
        return grant

    def configured(self) -> bool:
        return bool(self.grant_file) and os.path.exists(self.grant_file)

    def _refresh_locked(self) -> dict[str, Any]:
        assert self.grant_file is not None
        # make_grant.py takes the same lock to replace the grant.
        with grant_lock(self.grant_file):
            return self._refresh_holding_file_lock()

    def _refresh_holding_file_lock(self) -> dict[str, Any]:
        grant = self._grant()
        answer = self.refresh(
            grant.get('token_uri') or DEFAULT_TOKEN_URI,
            {
                'grant_type': 'refresh_token',
                'client_id': grant['client_id'],
                'client_secret': grant['client_secret'],
                'refresh_token': grant['refresh_token'],
            },
        )
        access = answer.get('access_token')
        lifetime = answer.get('expires_in')
        if not isinstance(access, str) or not access or not isinstance(lifetime, int | float):
            raise RuntimeError('Google answered without an access token')
        now = self.clock()
        self._access = (access, str(answer.get('token_type') or 'Bearer'), now + lifetime, now)
        self._access_from = grant['refresh_token']
        rotated = answer.get('refresh_token')
        if isinstance(rotated, str) and rotated and rotated != grant['refresh_token']:
            assert self.grant_file is not None  # _grant() raised NoGrant otherwise
            # Only over the grant this refresh used; a grant replaced meanwhile stays.
            if self._grant().get('refresh_token') == grant['refresh_token']:
                write_private_json(self.grant_file, {**grant, 'refresh_token': rotated})
                self._access_from = rotated
        return grant

    def refresh_now(self) -> None:
        with self._lock:
            self._refresh_locked()

    def token_file(self) -> dict[str, Any]:
        """The agy token file for a box: never the refresh token."""
        with self._lock:
            grant = self._grant()
            now = self.clock()
            grant_matches = self._access is not None and self._access_from == grant['refresh_token']
            meets_floor = grant_matches and self._access[2] - now >= self.min_left
            stale = grant_matches and now - self._access[3] >= self.cache_ttl
            if not meets_floor or stale:
                try:
                    grant = self._refresh_locked()
                    # Serve only a token from the grant that is in the file now.
                    current = self._grant()
                    if current['refresh_token'] != self._access_from:
                        grant = self._refresh_locked()
                        if self._grant()['refresh_token'] != self._access_from:
                            raise RuntimeError('the grant file kept changing during the refresh')
                except (OSError, TransientRefreshError) as error:
                    if not (
                        meets_floor
                        and self._access is not None
                        and self._grant()['refresh_token'] == self._access_from
                        and self._access[2] - self.clock() >= self.min_left
                    ):
                        raise
                    log.warning('neon freshness refresh failed; serving cached token: %s', error)
            assert self._access is not None
            access, token_type, expiry, _fetched_at = self._access
            if expiry - self.clock() < self.min_left:
                raise RuntimeError('Google issued a token with less than 25 minutes left')
        left = int(expiry - self.clock())
        return {
            'token': {
                'access_token': access,
                'token_type': token_type,
                'expiry': datetime.fromtimestamp(expiry, UTC).isoformat().replace('+00:00', 'Z'),
                'expires_in': left,
            },
            'auth_method': grant.get('auth_method') or 'consumer',
            'id_token_email': grant.get('email') or '',
        }


def refresh_loop(neon: NeonTokens, stop: threading.Event, every: float = 30 * 60) -> None:
    while not stop.wait(every):
        if not neon.configured():
            continue
        try:
            neon.refresh_now()
            log.info('neon grant refreshed')
        except (NoGrant, RuntimeError, OSError, ValueError) as error:
            log.warning('neon refresh failed: %s', error)


# ----------------------------------------------------------------------------- memory relay


class BadRequest(Exception):
    pass


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise BadRequest(message)


def _text(value: Any, limit: int, name: str, required: bool = True) -> None:
    if value is None and not required:
        return
    _require(isinstance(value, str) and 0 < len(value) <= limit, f'{name}: text up to {limit}')


def _int(value: Any, low: int, high: int, name: str) -> None:
    _require(
        isinstance(value, int) and not isinstance(value, bool) and low <= value <= high,
        f'{name}: whole number {low} to {high}',
    )


def _keys(body: Any, allowed: set[str], name: str) -> dict[str, Any]:
    _require(isinstance(body, dict), f'{name}: JSON object expected')
    extra = set(body) - allowed
    _require(not extra, f'{name}: fields not allowed through the box relay: {sorted(extra)}')
    return body


def check_recall(body: Any) -> dict[str, Any]:
    body = _keys(
        body,
        {'query', 'budget', 'max_tokens', 'prefer_observations', 'include', 'types'},
        'recall',
    )
    _text(body.get('query'), 8_000, 'query')
    _require(body.get('budget', 'low') == 'low', 'budget: only "low"')
    if 'max_tokens' in body:
        _int(body['max_tokens'], 1, 8_192, 'max_tokens')
    if 'prefer_observations' in body:
        _require(isinstance(body['prefer_observations'], bool), 'prefer_observations: true/false')
    if 'include' in body:
        include = _keys(body['include'], {'source_facts'}, 'include')
        if 'source_facts' in include:
            facts = _keys(include['source_facts'], {'max_tokens'}, 'include.source_facts')
            _int(facts.get('max_tokens'), 1, 8_192, 'include.source_facts.max_tokens')
    if 'types' in body:
        types = body['types']
        _require(
            isinstance(types, list)
            and 0 < len(types) <= 3
            and all(isinstance(t, str) for t in types)
            and set(types) <= {'world', 'experience', 'observation'},
            'types: world, experience, observation',
        )
    return body


def _scoped_id(prefix: str, value: Any, limit: int, name: str) -> str:
    _require(isinstance(value, str) and 0 < len(value), f'{name}: required')
    scoped = f'{prefix}{value}'
    _require(len(scoped) <= limit, f'{name}: too long')
    return scoped


def rewrite_retain(body: Any, caller: Caller) -> dict[str, Any]:
    """One memory, append-only: its document id is scoped to the box, so it never replaces one."""
    body = _keys(body, {'items'}, 'retain')
    items = body.get('items')
    if not isinstance(items, list) or len(items) != 1:
        raise BadRequest('items: exactly one')
    item = _keys(items[0], {'content', 'document_id', 'timestamp', 'metadata'}, 'item')
    _text(item.get('content'), 30_000, 'content')
    _text(item.get('timestamp'), 64, 'timestamp', required=False)
    metadata = item.get('metadata') or {}
    _require(isinstance(metadata, dict) and len(metadata) <= 20, 'metadata: up to 20 fields')
    for key, value in metadata.items():
        _require(
            isinstance(key, str)
            and 0 < len(key) <= 64
            and not key.startswith('nuko_box')
            and isinstance(value, str)
            and len(value) <= 1_000,
            'metadata: short text fields',
        )
    rewritten = {
        'content': item['content'],
        'document_id': _scoped_id(
            f'box:{caller.node}:', item.get('document_id'), 200, 'document_id'
        ),
        'metadata': {**metadata, 'nuko_box': caller.box, 'nuko_box_node': caller.node},
    }
    if item.get('timestamp') is not None:
        rewritten['timestamp'] = item['timestamp']
    return {'items': [rewritten]}


class DocumentLedger:
    """Box documents and the content each holds. Hindsight replaces a document retained again
    under the same id, so a box-scoped id stays tied to its first content. The tie is written
    before Hindsight is asked, so a lost answer or a restart cannot let other content through.
    The same content may go again: a retry, or new metadata such as a later `until`. An identical
    retain of a saved document is answered without Hindsight."""

    def __init__(self, path: str):
        if path != ':memory:':
            os.makedirs(os.path.dirname(os.path.abspath(path)), mode=0o700, exist_ok=True)
        self._db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self._db.execute(
            'CREATE TABLE IF NOT EXISTS box_documents (id TEXT PRIMARY KEY, content_sha TEXT NOT '
            'NULL, item_sha TEXT, saved INTEGER NOT NULL, at REAL NOT NULL)'
        )
        self._lock = threading.Lock()
        # Documents being forwarded, with the item last confirmed saved (restored on a refusal).
        self._pending: dict[str, str | None] = {}

    def begin(self, doc_id: str, content_sha: str, item_sha: str) -> tuple[str, bool]:
        """('forward', is_new), ('same', False), ('conflict', False) or ('busy', False)."""
        with self._lock:
            if doc_id in self._pending:
                return 'busy', False
            row = self._db.execute(
                'SELECT content_sha, item_sha, saved FROM box_documents WHERE id = ?', (doc_id,)
            ).fetchone()
            if row is not None and row[0] != content_sha:
                return 'conflict', False
            if row is not None and row[2] and row[1] == item_sha:
                return 'same', False
            if row is None:
                self._db.execute(
                    'INSERT INTO box_documents VALUES (?, ?, NULL, 0, ?)',
                    (doc_id, content_sha, time.time()),
                )
            else:
                # Hindsight may apply this item even if its answer is lost: forget which item
                # is stored until a save is confirmed, so any later retain goes through again.
                self._db.execute('UPDATE box_documents SET item_sha = NULL WHERE id = ?', (doc_id,))
            self._pending[doc_id] = None if row is None else row[1]
            return 'forward', row is None

    def finish(self, doc_id: str, item_sha: str, outcome: str, is_new: bool) -> None:
        """outcome: 'saved', 'refused' (Hindsight answered 4xx, stored nothing) or 'unknown'."""
        with self._lock:
            confirmed = self._pending.pop(doc_id, None)
            if outcome == 'saved':
                self._db.execute(
                    'UPDATE box_documents SET item_sha = ?, saved = 1, at = ? WHERE id = ?',
                    (item_sha, time.time(), doc_id),
                )
            elif outcome == 'refused' and is_new:
                self._db.execute('DELETE FROM box_documents WHERE id = ? AND saved = 0', (doc_id,))
            elif outcome == 'refused':
                # Hindsight stored nothing new: the item saved before is still what it holds.
                self._db.execute(
                    'UPDATE box_documents SET item_sha = ? WHERE id = ?', (confirmed, doc_id)
                )


def check_search(body: Any) -> dict[str, Any]:
    body = _keys(body, {'group', 'query', 'limit'}, 'search')
    _text(body.get('group'), 100, 'group')
    _text(body.get('query'), 4_000, 'query')
    if 'limit' in body:
        _int(body['limit'], 1, 50, 'limit')
    return body


def rewrite_episode(body: Any, caller: Caller) -> dict[str, Any]:
    """Tagged with the box (description) and the thread (author, the box Bot's thread id)."""
    body = _keys(
        body,
        {'group', 'id', 'body', 'source', 'description', 'author', 'scope', 'source_label', 'at'},
        'episode',
    )
    _text(body.get('group'), 100, 'group')
    _text(body.get('body'), 30_000, 'body')
    _text(body.get('at'), 64, 'at')
    _text(body.get('author'), 200, 'author', required=False)
    _text(body.get('source_label'), 200, 'source_label', required=False)
    _require(body.get('source', 'message') in ('message', 'text'), 'source: message or text')
    scope = body.get('scope')
    _require(
        scope is None
        or (
            isinstance(scope, dict)
            and len(scope) <= 8
            and all(isinstance(v, str) and len(v) <= 200 for v in scope.values())
        ),
        'scope: short text fields',
    )
    return {
        **body,
        'id': _scoped_id(f'box:{caller.node}:', body.get('id'), 200, 'id'),
        'description': f'nuko box {caller.box}'[:200],
    }


# ----------------------------------------------------------------------------- HTTP server


class _Prepended(io.RawIOBase):
    """Puts back a line already read from a connection."""

    def __init__(self, head: bytes, rest: io.BufferedIOBase):
        self.head = head
        self.rest = rest

    def readable(self) -> bool:
        return True

    def readinto(self, buffer: Any) -> int:
        if self.head:
            n = min(len(buffer), len(self.head))
            buffer[:n] = self.head[:n]
            self.head = self.head[n:]
            return n
        chunk = self.rest.read1(len(buffer))
        buffer[: len(chunk)] = chunk
        return len(chunk)


def parse_proxy_v1(line: bytes) -> str | None:
    """`PROXY TCP4 <src> <dst> <sport> <dport>` -> src. `PROXY UNKNOWN` -> None."""
    parts = line.decode('ascii', 'replace').strip().split(' ')
    if len(parts) == 6 and parts[1] in ('TCP4', 'TCP6'):
        address = ipaddress.ip_address(parts[2])
        if (parts[1] == 'TCP4') != (address.version == 4):
            raise ValueError('PROXY family mismatch')
        return str(address)
    if len(parts) >= 2 and parts[1] == 'UNKNOWN':
        return None
    raise ValueError('bad PROXY line')


class App:
    def __init__(
        self,
        config: Config,
        callers: CallerCheck,
        neon: NeonTokens,
        limits: RateLimiter,
        upstream: Upstream = http_json,
        documents: DocumentLedger | None = None,
        connect: Connector = connect_public,
        slots: TunnelSlots | None = None,
    ):
        self.config = config
        self.documents = documents or DocumentLedger(':memory:')
        self.callers = callers
        self.neon = neon
        self.limits = limits
        self.upstream = upstream
        self.connect = connect
        self.slots = slots or TunnelSlots()

    def open_tunnel(self, target: str, tailnet_ip: str | None, test_caller: str | None) -> Tunnel:
        """The caller check, the host list, the rate limit and the open-tunnel limits, then a
        connection from home-server to the host."""
        caller = self.caller(tailnet_ip, test_caller)
        try:
            host = parse_connect_target(target, self.config.egress_hosts)
            if not self.limits.allow(caller.box, 'egress'):
                raise Denied(429, 'rate limit')
            if not self.slots.take(caller.box):
                raise Denied(429, 'too many open connections')
            try:
                upstream = self.connect(host, EGRESS_PORT)
            except OSError as error:
                self.slots.give_back(caller.box)
                log.warning('egress to %s failed: %s', host, error)
                raise Denied(502, f'could not reach {host}') from None
        except Denied as denied:
            denied.box = caller.box
            raise
        return Tunnel(caller, host, upstream, self.slots)

    def handle(
        self,
        method: str,
        target: str,
        body: Any,
        tailnet_ip: str | None,
        test_caller: str | None,
    ) -> tuple[int, Any]:
        url = urllib.parse.urlsplit(target)
        path = url.path
        if method == 'GET' and path == '/healthz':
            return 200, {
                'ok': True,
                'bank': self.config.bank,
                'neon': self.neon.configured(),
                'hindsight': self.config.hindsight_url is not None,
                'graphiti': self.config.graphiti_url is not None,
                'egress': True,
                'test_mode': self.config.test_mode,
            }
        caller = self.caller(tailnet_ip, test_caller)
        route, forward = self.route(method, path, url.query, body, caller)
        if not self.limits.allow(caller.box, route):
            raise Denied(429, 'rate limit')
        return forward()

    def caller(self, tailnet_ip: str | None, test_caller: str | None) -> Caller:
        if tailnet_ip is not None:
            return self.callers.check(tailnet_ip)
        if self.config.test_mode and test_caller:
            _require(re.fullmatch(r'[a-z0-9-]{1,50}', test_caller) is not None, 'test caller')
            return Caller(box=test_caller, node=f'test-{test_caller}', ip='127.0.0.1')
        raise Denied(403, 'no tailnet caller (connect through tailscale serve)')

    def route(
        self, method: str, path: str, query: str, body: Any, caller: Caller
    ) -> tuple[str, Callable[[], tuple[int, Any]]]:
        if method == 'GET' and path == '/neon/token':
            return 'neon', self.neon_token
        if method == 'GET' and path == '/whoami':
            # The caller check alone: a box asks at boot whether it is accepted, whatever state
            # Hindsight and Graphiti are in.
            return 'whoami', lambda: (200, {'box': caller.box, 'node': caller.node})

        hindsight = re.fullmatch(
            r'/hindsight/v1/default/banks/([^/]+)/memories(/recall|/list)?', path
        )
        if hindsight is not None:
            bank = urllib.parse.unquote(hindsight.group(1))
            if bank != self.config.bank:
                raise Denied(403, 'only the shared bank is reachable through the box relay')
            action = hindsight.group(2)
            if method == 'POST' and action == '/recall' and not query:
                checked = check_recall(body)
                return 'recall', lambda: self.hindsight('POST', path, '', checked, 30)
            if method == 'POST' and action is None and not query:
                rewritten = rewrite_retain(body, caller)
                return 'retain', lambda: self.retain(path, rewritten)
            if method == 'GET' and action == '/list' and query == 'limit=1':
                return 'list', lambda: self.hindsight('GET', path, query, None, 15)
            raise Denied(403, 'not allowed through the box relay')

        if method == 'POST' and path == '/graphiti/v1/search':
            checked = check_search(body)
            if checked['group'] != self.config.bank:
                # A box Bot always searches its own group too; there is none behind the relay.
                return 'search', lambda: (200, {'facts': []})
            return 'search', lambda: self.search(checked, caller)
        if method == 'POST' and path == '/graphiti/v1/episodes':
            rewritten = rewrite_episode(body, caller)
            if body['group'] != self.config.bank:
                # Conversation lines for the box Bot's own group are dropped, not kept here.
                return 'episode', lambda: (200, {'added': False})
            # Graphiti writes to one group queue behind each other; Nuko allows them 5 minutes.
            return 'episode', lambda: self.graphiti('v1/episodes', rewritten, 300)
        raise Denied(403, 'not allowed through the box relay')

    def retain(self, path: str, rewritten: dict[str, Any]) -> tuple[int, Any]:
        item = rewritten['items'][0]
        doc_id = item['document_id']
        content_sha = hashlib.sha256(item['content'].encode()).hexdigest()
        item_sha = hashlib.sha256(json.dumps(item, sort_keys=True).encode()).hexdigest()
        state, is_new = self.documents.begin(doc_id, content_sha, item_sha)
        if state == 'same':
            return 200, {
                'success': True,
                'bank_id': self.config.bank,
                'items_count': 1,
                'async': False,
            }
        if state != 'forward':
            return 409, {'error': f'document id already in use ({state})'}
        outcome = 'unknown'
        try:
            status, answer = self.hindsight('POST', path, '', rewritten, 60)
            if 200 <= status < 300:
                outcome = 'saved'
            elif 400 <= status < 500:
                outcome = 'refused'
            return status, answer
        finally:
            self.documents.finish(doc_id, item_sha, outcome, is_new)

    def search(self, checked: dict[str, Any], caller: Caller) -> tuple[int, Any]:
        """The calling box's own episode ids go back in the form it saved them, which its Nuko
        matches for deduplication and expiry."""
        status, answer = self.graphiti('v1/search', checked, 30)
        prefix = f'box:{caller.node}:'
        for fact in answer.get('facts') or [] if isinstance(answer, dict) else []:
            episodes = fact.get('episodes') if isinstance(fact, dict) else None
            if isinstance(episodes, list):
                fact['episodes'] = [
                    e.removeprefix(prefix) if isinstance(e, str) else e for e in episodes
                ]
        return status, answer

    def neon_token(self) -> tuple[int, Any]:
        try:
            return 200, self.neon.token_file()
        except NoGrant:
            return 503, {'error': 'no grant configured', 'retry': False}
        except (RuntimeError, OSError, ValueError) as error:
            log.warning('neon token failed: %s', error)
            return 502, {'error': 'could not refresh the Neon grant', 'retry': True}

    def _forward(
        self, base: str | None, key: str | None, method: str, rel: str, body: Any, timeout: float
    ) -> tuple[int, Any]:
        if base is None:
            return 503, {'error': 'this memory engine is not configured on home-server'}
        try:
            status, answer = self.upstream(method, base + rel, key, body, timeout)
        except OSError:
            return 502, {'error': 'memory service did not answer'}
        if 200 <= status < 300:
            return status, answer if answer is not None else {}
        # Upstream error bodies can quote other data; pass the status only.
        return status, {'error': f'memory service answered {status}'}

    def hindsight(
        self, method: str, path: str, query: str, body: Any, timeout: float
    ) -> tuple[int, Any]:
        rel = path.removeprefix('/hindsight/') + (f'?{query}' if query else '')
        return self._forward(
            self.config.hindsight_url, self.config.hindsight_key, method, rel, body, timeout
        )

    def graphiti(self, rel: str, body: Any, timeout: float) -> tuple[int, Any]:
        return self._forward(
            self.config.graphiti_url, self.config.graphiti_key, 'POST', rel, body, timeout
        )


def make_handler(app: App) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'
        server_version = 'nuko-box-services'
        sys_version = ''
        timeout = 60

        def setup(self) -> None:
            super().setup()
            self.tailnet_ip: str | None = None
            self.proxy_error: str | None = None
            first = self.rfile.readline(256)
            if first.startswith(b'PROXY '):
                try:
                    self.tailnet_ip = parse_proxy_v1(first)
                except ValueError as error:
                    self.proxy_error = str(error)
                if self.tailnet_ip is None and self.proxy_error is None:
                    self.proxy_error = 'PROXY UNKNOWN'
            else:
                self.rfile = io.BufferedReader(_Prepended(first, self.rfile))

        def log_message(self, format: str, *args: Any) -> None:
            return

        def _reply(self, status: int, payload: Any) -> None:
            data = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(data)

        def _serve(self, method: str) -> None:
            started = time.monotonic()
            status, caller_ip = 500, self.tailnet_ip or '-'
            try:
                if self.proxy_error is not None:
                    raise Denied(403, 'bad PROXY header')
                lengths = self.headers.get_all('Content-Length') or []
                if (
                    'Transfer-Encoding' in self.headers
                    or len(lengths) > 1
                    or (lengths and re.fullmatch(r'[0-9]{1,9}', lengths[0]) is None)
                ):
                    self.close_connection = True
                    raise BadRequest('send the body with one plain Content-Length')
                length = int(lengths[0]) if lengths else 0
                if length > MAX_BODY:
                    self.close_connection = True
                    raise Denied(413, 'request too large')
                raw = self.rfile.read(length) if length else b''
                try:
                    body = json.loads(raw) if raw else None
                except ValueError:
                    raise BadRequest('body is not JSON') from None
                status, payload = app.handle(
                    method,
                    self.path,
                    body,
                    self.tailnet_ip,
                    self.headers.get('X-Nuko-Box-Test-Caller'),
                )
            except Denied as denied:
                status, payload = denied.status, {'error': denied.reason}
            except BadRequest as bad:
                status, payload = 400, {'error': str(bad)}
            except Exception:
                log.exception('request failed')
                status, payload = 500, {'error': 'internal error'}
            self._reply(status, payload)
            route = urllib.parse.urlsplit(self.path).path
            route = re.sub(r'/banks/[^/]+/', '/banks/<bank>/', route)
            log.info(
                '%s %s %s from %s in %.0f ms',
                method,
                route,
                status,
                caller_ip,
                (time.monotonic() - started) * 1000,
            )

        def do_GET(self) -> None:
            self._serve('GET')

        def do_POST(self) -> None:
            self._serve('POST')

        def do_PATCH(self) -> None:
            self._serve('PATCH')

        def do_DELETE(self) -> None:
            self._serve('DELETE')

        def do_PUT(self) -> None:
            self._serve('PUT')

        def _early_bytes(self) -> bytes | None:
            """Bytes the client sent after its CONNECT headers without waiting for the answer,
            all of them, in order: rfile may have read ahead of the headers. Taken without
            blocking. None when there are more than SPLICE_BUFFER of them."""
            chunks: list[bytes] = []
            total = 0
            self.connection.setblocking(False)
            try:
                while total <= SPLICE_BUFFER:
                    try:
                        data = self.rfile.read1(65536)
                    except BlockingIOError:
                        break
                    if not data:
                        break
                    chunks.append(data)
                    total += len(data)
            finally:
                self.connection.setblocking(True)
            return b''.join(chunks) if total <= SPLICE_BUFFER else None

        def do_CONNECT(self) -> None:
            """A tunnel to one allowed host (EGRESS_HOSTS). Logged once per connection: host, box, caller
            address, bytes each way and duration; never what goes through."""
            started = time.monotonic()
            self.close_connection = True
            name, _, port = self.path.rpartition(':')
            target = f'{name}:{port}' if _HOSTNAME.fullmatch(name) and port.isdigit() else '<bad>'
            try:
                if self.proxy_error is not None:
                    raise Denied(403, 'bad PROXY header')
                tunnel = app.open_tunnel(
                    self.path, self.tailnet_ip, self.headers.get('X-Nuko-Box-Test-Caller')
                )
            except (Denied, BadRequest) as refused:
                status = refused.status if isinstance(refused, Denied) else 400
                reason = refused.reason if isinstance(refused, Denied) else str(refused)
                box = refused.box if isinstance(refused, Denied) else None
                self._reply(status, {'error': reason})
                log.info(
                    'CONNECT %s %s from %s (%s): %s',
                    target,
                    status,
                    box or '-',
                    self.tailnet_ip or '-',
                    reason,
                )
                return
            except Exception:
                log.exception('CONNECT failed')
                self._reply(500, {'error': 'internal error'})
                return
            up = down = 0
            outcome = 'closed'
            try:
                self.send_response(200, 'Connection established')
                self.end_headers()
                early = self._early_bytes()
                if early is None:
                    outcome = 'refused: too many bytes before the answer'
                else:
                    hello = read_first_record(self.connection, early)
                    try:
                        if client_hello_name(hello) != tunnel.host:
                            outcome = 'refused: TLS server name is not the CONNECT host'
                    except ValueError as error:
                        outcome = f'refused: {error}'
                if not outcome.startswith('refused'):
                    up, down = splice(self.connection, hello, tunnel.upstream)
            except OSError:
                pass
            finally:
                tunnel.close()
                log.info(
                    'CONNECT %s:%d 200 from %s (%s): %s, up %d, down %d bytes in %.1f s',
                    tunnel.host,
                    EGRESS_PORT,
                    tunnel.caller.box,
                    tunnel.caller.ip,
                    outcome,
                    up,
                    down,
                    time.monotonic() - started,
                )

    return Handler


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 64


def main() -> int:
    logging.basicConfig(level=logging.INFO, format='%(levelname)s %(message)s', stream=sys.stdout)
    config = config_from_env(dict(os.environ))
    neon = NeonTokens(config.neon_grant_file)
    app = App(
        config,
        CallerCheck(config),
        neon,
        RateLimiter(dict(DEFAULT_LIMITS)),
        documents=DocumentLedger(config.documents_db),
    )
    stop = threading.Event()
    threading.Thread(target=refresh_loop, args=(neon, stop), daemon=True).start()
    server = Server((config.listen_host, config.listen_port), make_handler(app))
    log.info(
        'listening on %s:%d, bank %s, neon grant %s%s',
        config.listen_host,
        config.listen_port,
        config.bank,
        'present' if neon.configured() else 'missing',
        ', TEST MODE' if config.test_mode else '',
    )
    try:
        server.serve_forever()
    finally:
        stop.set()
    return 0


if __name__ == '__main__':
    sys.exit(main())
