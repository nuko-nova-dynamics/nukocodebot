"""Tests for nuko-box-services. Standard library only: python3 -m unittest test_server.py"""

from __future__ import annotations

import http.client
import importlib.util
import json
import os
import socket
import stat
import sys
import tempfile
import threading
import unittest
from pathlib import Path

SERVER_PATH = Path(__file__).with_name('server.py')
SPEC = importlib.util.spec_from_file_location('nuko_box_services', SERVER_PATH)
assert SPEC is not None and SPEC.loader is not None
server = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = server
SPEC.loader.exec_module(server)

BOX = 'nuko-box-1209-1340-327d'
BOX_NODE = 'nuko-worker-nuko-box-1209-1340-327d'
BOX_IP = '100.94.91.72'
LAPTOP_IP = '100.80.1.2'
SUSPENDED_IP = '100.80.1.3'
IMPOSTOR_IP = '100.80.1.4'


class Clock:
    def __init__(self) -> None:
        self.now = 1_000.0

    def __call__(self) -> float:
        return self.now


class FakeCli:
    """`tailscale whois --json` and `instabox ls --json` answers."""

    def __init__(self) -> None:
        self.calls: list[list[str]] = []
        self.nodes = {
            BOX_IP: {'Name': f'{BOX_NODE}.tail859aa4.ts.net.', 'Tags': ['tag:agentbox']},
            LAPTOP_IP: {'Name': 'julios-laptop.tail859aa4.ts.net.'},
            SUSPENDED_IP: {
                'Name': 'nuko-worker-neon-box.tail859aa4.ts.net.',
                'Tags': ['tag:agentbox'],
            },
            # A tagged node that named itself after the running box.
            IMPOSTOR_IP: {'Name': f'{BOX_NODE}.tail859aa4.ts.net.', 'Tags': ['tag:agentbox']},
        }
        self.box_ips = {BOX: [BOX_IP, 'fd7a:115c:a1e0::4428:5b49'], 'neon-box': [SUSPENDED_IP]}
        self.boxes = [
            {'name': BOX, 'state': 'running', 'metadata': {'role': 'nuko-worker'}},
            {'name': 'neon-box', 'state': 'suspended', 'metadata': {'role': 'nuko-worker'}},
            {'name': 'jwc-film-gpu', 'state': 'running', 'metadata': {'role': 'jwc-film-gpu'}},
        ]
        self.fail_instabox = False

    def __call__(self, argv: list[str]) -> str:
        self.calls.append(argv)
        if argv[1] == 'whois':
            node = self.nodes.get(argv[-1])
            if node is None:
                raise RuntimeError('no such node')
            return json.dumps({'Node': node, 'UserProfile': {'LoginName': 'tagged-devices'}})
        if self.fail_instabox:
            raise RuntimeError('instabox down')
        if argv[1] == 'ssh':
            assert argv[3:] == ['--', 'tailscale', 'ip']
            return '\n'.join(self.box_ips[argv[2]]) + '\n'
        assert argv[1:] == ['ls', '--meta', 'role=nuko-worker', '--json']
        return json.dumps(self.boxes)


class FakeUpstream:
    def __init__(self) -> None:
        self.calls: list[tuple[str, str, str | None, object]] = []
        self.timeouts: list[float] = []
        self.status = 200

    def __call__(self, method, url, key, body, timeout):
        self.calls.append((method, url, key, body))
        self.timeouts.append(timeout)
        if self.status != 200:
            return self.status, None
        if url.endswith('/recall'):
            return 200, {'results': [{'id': 'm1', 'text': 'shared fact'}]}
        if url.endswith('/memories'):
            return 200, {
                'success': True,
                'bank_id': 'nuko-test-shared',
                'items_count': 1,
                'async': False,
            }
        if '/memories/list' in url:
            return 404, None
        if url.endswith('v1/search'):
            return 200, {
                'facts': [
                    {
                        'fact': 'graph fact',
                        'episodes': [f'box:{BOX_NODE}:save-1', f'box:{BOX_NODE}-2:save-2', 'x'],
                    }
                ]
            }
        if url.endswith('v1/episodes'):
            return 200, {'added': True}
        return 500, None


def make_config(**overrides) -> object:
    values = {
        'listen_port': 0,
        'bank': 'nuko-test-shared',
        'hindsight_url': 'http://hindsight.test/',
        'hindsight_key': 'hk',
        'graphiti_url': 'http://graphiti.test/',
        'graphiti_key': 'gk',
    }
    values.update(overrides)
    return server.Config(**values)


class Harness:
    def __init__(self, config=None, neon=None, limits=None):
        self.config = config or make_config()
        self.cli = FakeCli()
        self.clock = Clock()
        self.upstream = FakeUpstream()
        self.callers = server.CallerCheck(self.config, run=self.cli, clock=self.clock)
        self.neon = neon or server.NeonTokens(None)
        self.app = server.App(
            self.config,
            self.callers,
            self.neon,
            limits or server.RateLimiter(dict(server.DEFAULT_LIMITS), clock=self.clock),
            upstream=self.upstream,
        )
        self.httpd = server.Server(('127.0.0.1', 0), server.make_handler(self.app))
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()

    def raw(self, payload: bytes) -> tuple[int, dict]:
        with socket.create_connection(('127.0.0.1', self.port), timeout=5) as conn:
            conn.sendall(payload)
            data = b''
            while b'\r\n\r\n' not in data:
                data += conn.recv(65536)
            head, _, rest = data.partition(b'\r\n\r\n')
            length = int(
                next(
                    line.split(b':', 1)[1]
                    for line in head.split(b'\r\n')
                    if line.lower().startswith(b'content-length')
                )
            )
            while len(rest) < length:
                rest += conn.recv(65536)
            return int(head.split(b' ')[1]), json.loads(rest[:length])

    def request(
        self,
        method: str,
        path: str,
        body=None,
        caller_ip: str | None = BOX_IP,
        headers: dict[str, str] | None = None,
    ) -> tuple[int, dict]:
        data = b'' if body is None else json.dumps(body).encode()
        lines = [f'{method} {path} HTTP/1.1', 'Host: 127.0.0.1', f'Content-Length: {len(data)}']
        lines += [f'{k}: {v}' for k, v in (headers or {}).items()]
        prefix = b''
        if caller_ip is not None:
            prefix = f'PROXY TCP4 {caller_ip} 100.105.15.37 51234 8890\r\n'.encode()
        return self.raw(prefix + ('\r\n'.join(lines) + '\r\n\r\n').encode() + data)


RECALL = '/hindsight/v1/default/banks/nuko-test-shared/memories/recall'
RETAIN = '/hindsight/v1/default/banks/nuko-test-shared/memories'
RECALL_BODY = {
    'query': 'what is shared',
    'budget': 'low',
    'max_tokens': 800,
    'prefer_observations': True,
    'include': {'source_facts': {'max_tokens': 4096}},
}
META: dict[str, str] = {'nuko_scope_service': 'nuko'}
RETAIN_BODY = {
    'items': [
        {
            'content': 'Boxes keep memory in the shared bank.',
            'document_id': 'abc123',
            'metadata': META,
        }
    ]
}


class CallerCheckTest(unittest.TestCase):
    def setUp(self) -> None:
        self.h = Harness()
        self.addCleanup(self.h.close)

    def test_box_host_names_match_the_boot_script(self) -> None:
        self.assertEqual(server.tailnet_host_for_box(BOX), BOX_NODE)
        self.assertEqual(server.tailnet_host_for_box('nuko-worker-1209'), 'nuko-worker-1209')
        self.assertEqual(server.tailnet_host_for_box('x' * 60), 'nuko-worker-' + 'x' * 50)

    def test_running_worker_box_is_accepted(self) -> None:
        status, answer = self.h.request('POST', RECALL, RECALL_BODY)
        self.assertEqual(status, 200, answer)
        self.assertEqual(answer['results'][0]['text'], 'shared fact')
        _method, url, key, body = self.h.upstream.calls[-1]
        self.assertEqual(
            url, 'http://hindsight.test/v1/default/banks/nuko-test-shared/memories/recall'
        )
        self.assertEqual(key, 'hk')
        self.assertEqual(body, RECALL_BODY)

    def test_untagged_node_gets_403(self) -> None:
        status, answer = self.h.request('POST', RECALL, RECALL_BODY, caller_ip=LAPTOP_IP)
        self.assertEqual(status, 403)
        self.assertIn('tag:agentbox', answer['error'])
        self.assertEqual(self.h.upstream.calls, [])

    def test_tagged_node_that_is_not_a_running_box_gets_403(self) -> None:
        status, _ = self.h.request('POST', RECALL, RECALL_BODY, caller_ip=SUSPENDED_IP)
        self.assertEqual(status, 403)

    def test_unknown_address_gets_403(self) -> None:
        status, _ = self.h.request('POST', RECALL, RECALL_BODY, caller_ip='100.64.9.9')
        self.assertEqual(status, 403)

    def test_loopback_without_proxy_header_gets_403(self) -> None:
        status, answer = self.h.request('POST', RECALL, RECALL_BODY, caller_ip=None)
        self.assertEqual(status, 403)
        self.assertIn('no tailnet caller', answer['error'])

    def test_test_caller_header_is_ignored_outside_test_mode(self) -> None:
        status, _ = self.h.request(
            'POST', RECALL, RECALL_BODY, caller_ip=None, headers={'X-Nuko-Box-Test-Caller': 'b'}
        )
        self.assertEqual(status, 403)

    def test_bad_proxy_header_gets_403(self) -> None:
        status, _ = self.h.raw(
            b'PROXY TCP4 not-an-ip 1.2.3.4 1 2\r\nGET /neon/token HTTP/1.1\r\n\r\n'
        )
        self.assertEqual(status, 403)

    def test_listing_is_cached_and_refreshed_for_a_resumed_box(self) -> None:
        self.h.request('POST', RECALL, RECALL_BODY)
        self.h.request('POST', RECALL, RECALL_BODY)
        listings = [c for c in self.h.cli.calls if c[1] == 'ls']
        self.assertEqual(len(listings), 1)
        # neon-box resumes: after the 5 s floor a miss lists again.
        self.h.cli.boxes[1]['state'] = 'running'
        self.h.clock.now += 6
        status, _ = self.h.request('POST', RECALL, RECALL_BODY, caller_ip=SUSPENDED_IP)
        self.assertEqual(status, 200)

    def test_instabox_outage_uses_a_recent_listing_then_fails_closed(self) -> None:
        self.h.request('POST', RECALL, RECALL_BODY)
        self.h.cli.fail_instabox = True
        self.h.clock.now += 60
        status, _ = self.h.request('POST', RECALL, RECALL_BODY)
        self.assertEqual(status, 200)
        self.h.clock.now += 700
        status, _ = self.h.request('POST', RECALL, RECALL_BODY)
        self.assertEqual(status, 503)

    def test_whoami_answers_the_caller_check_only(self) -> None:
        self.assertEqual(self.h.request('GET', '/whoami'), (200, {'box': BOX, 'node': BOX_NODE}))
        self.assertEqual(self.h.request('GET', '/whoami', caller_ip=LAPTOP_IP)[0], 403)
        self.assertEqual(self.h.upstream.calls, [])

    def test_node_named_after_a_box_without_its_address_gets_403(self) -> None:
        status, answer = self.h.request('POST', RECALL, RECALL_BODY, caller_ip=IMPOSTOR_IP)
        self.assertEqual(status, 403)
        self.assertIn("box's own", answer['error'])
        self.assertEqual(self.h.upstream.calls, [])

    def test_box_addresses_are_cached_and_asked_again_after_a_restart(self) -> None:
        self.h.request('POST', RECALL, RECALL_BODY)
        self.h.request('POST', RECALL, RECALL_BODY)
        self.assertEqual(len([c for c in self.h.cli.calls if c[1] == 'ssh']), 1)
        # The box restarts with a new address.
        new_ip = '100.94.91.99'
        self.h.cli.nodes[new_ip] = self.h.cli.nodes.pop(BOX_IP)
        self.h.cli.box_ips[BOX] = [new_ip]
        self.h.clock.now += 6
        status, _ = self.h.request('POST', RECALL, RECALL_BODY, caller_ip=new_ip)
        self.assertEqual(status, 200)

    def test_keep_alive_connection_keeps_its_caller(self) -> None:
        body = json.dumps(RECALL_BODY).encode()
        one = f'POST {RECALL} HTTP/1.1\r\nHost: x\r\nContent-Length: {len(body)}\r\n\r\n'.encode()
        with socket.create_connection(('127.0.0.1', self.h.port), timeout=5) as conn:
            conn.sendall(f'PROXY TCP4 {BOX_IP} 100.105.15.37 1 8890\r\n'.encode() + one + body)
            conn.sendall(one + body)
            data = b''
            while data.count(b'HTTP/1.1 200') < 2:
                chunk = conn.recv(65536)
                self.assertTrue(chunk, data)
                data += chunk


class RelayTest(unittest.TestCase):
    def setUp(self) -> None:
        self.h = Harness()
        self.addCleanup(self.h.close)

    def test_retain_is_append_only_and_tagged_with_the_box(self) -> None:
        status, answer = self.h.request('POST', RETAIN, RETAIN_BODY)
        self.assertEqual(status, 200, answer)
        _, url, key, body = self.h.upstream.calls[-1]
        self.assertTrue(url.endswith('/banks/nuko-test-shared/memories'))
        self.assertEqual(key, 'hk')
        item = body['items'][0]
        self.assertEqual(item['document_id'], f'box:{BOX_NODE}:abc123')
        self.assertEqual(item['metadata']['nuko_box'], BOX)
        self.assertEqual(item['metadata']['nuko_scope_service'], 'nuko')

    def test_other_banks_are_refused(self) -> None:
        for path in (
            '/hindsight/v1/default/banks/nuko-nico/memories/recall',
            '/hindsight/v1/default/banks/nuko-shared/memories/recall',
            '/hindsight/v1/default/banks/nuko-test-shared%2F..%2Fx/memories/recall',
        ):
            status, _ = self.h.request('POST', path, RECALL_BODY)
            self.assertEqual(status, 403, path)
        self.assertEqual(self.h.upstream.calls, [])

    def test_forget_retire_and_other_calls_are_refused(self) -> None:
        base = '/hindsight/v1/default/banks/nuko-test-shared'
        for method, path in (
            ('PATCH', f'{base}/memories/m1'),
            ('GET', f'{base}/memories/m1'),
            ('DELETE', f'{base}/documents/d1'),
            ('GET', f'{base}/memories/list?limit=100'),
            ('POST', f'{base}/memories/recall?x=1'),
            ('POST', '/graphiti/v1/episodes/delete'),
            ('POST', '/graphiti/v1/facts/end'),
            ('GET', '/'),
        ):
            status, _ = self.h.request(method, path, {} if method != 'GET' else None)
            self.assertEqual(status, 403, f'{method} {path}')
        self.assertEqual(self.h.upstream.calls, [])

    def test_readability_check_passes_404_through(self) -> None:
        status, _ = self.h.request(
            'GET', '/hindsight/v1/default/banks/nuko-test-shared/memories/list?limit=1'
        )
        self.assertEqual(status, 404)

    def test_bad_bodies_get_400(self) -> None:
        for path, body in (
            (RECALL, {**RECALL_BODY, 'budget': 'high'}),
            (RECALL, {**RECALL_BODY, 'tags': ['x']}),
            (RECALL, {**RECALL_BODY, 'max_tokens': 1_000_000}),
            (RETAIN, {'items': RETAIN_BODY['items'] * 2}),
            (RETAIN, {'items': [{**RETAIN_BODY['items'][0], 'document_id': None}]}),
            (RETAIN, {'items': RETAIN_BODY['items'], 'async': True}),
            (RETAIN, {'items': [{**RETAIN_BODY['items'][0], 'metadata': {'nuko_box': 'other'}}]}),
        ):
            status, _ = self.h.request('POST', path, body)
            self.assertEqual(status, 400, body)
        self.assertEqual(self.h.upstream.calls, [])

    def test_graphiti_shared_group_search_and_episode(self) -> None:
        status, answer = self.h.request(
            'POST', '/graphiti/v1/search', {'group': 'nuko-test-shared', 'query': 'q', 'limit': 5}
        )
        # The calling box gets its own episode ids back as it saved them; others stay prefixed.
        self.assertEqual(status, 200)
        self.assertEqual(
            answer['facts'][0]['episodes'], ['save-1', f'box:{BOX_NODE}-2:save-2', 'x']
        )
        episode = {
            'group': 'nuko-test-shared',
            'id': 'save-1',
            'body': 'a fact',
            'author': 'thread-123',
            'at': '2026-12-09T18:00:00Z',
        }
        status, answer = self.h.request('POST', '/graphiti/v1/episodes', episode)
        self.assertEqual((status, answer), (200, {'added': True}))
        _, url, key, body = self.h.upstream.calls[-1]
        self.assertEqual(url, 'http://graphiti.test/v1/episodes')
        self.assertEqual(key, 'gk')
        self.assertEqual(body['id'], f'box:{BOX_NODE}:save-1')
        self.assertEqual(body['author'], 'thread-123')
        self.assertEqual(body['description'], f'nuko box {BOX}')
        self.assertEqual(self.h.upstream.timeouts[-1], 300)

    def test_graphiti_own_groups_answer_empty_without_upstream(self) -> None:
        status, answer = self.h.request(
            'POST', '/graphiti/v1/search', {'group': 'nuko-bot-x', 'query': 'q'}
        )
        self.assertEqual((status, answer), (200, {'facts': []}))
        status, answer = self.h.request(
            'POST',
            '/graphiti/v1/episodes',
            {'group': 'nuko-bot-x', 'id': 'e', 'body': 'b', 'at': '2026-12-09T18:00:00Z'},
        )
        self.assertEqual((status, answer), (200, {'added': False}))
        self.assertEqual(self.h.upstream.calls, [])

    def test_upstream_error_bodies_are_not_passed_on(self) -> None:
        self.h.app.upstream = lambda *a: (500, {'detail': 'secret stuff'})
        status, answer = self.h.request('POST', RECALL, RECALL_BODY)
        self.assertEqual(status, 500)
        self.assertNotIn('secret', json.dumps(answer))

    def test_a_box_document_keeps_its_first_content(self) -> None:
        changed = {'items': [{**RETAIN_BODY['items'][0], 'content': 'Something else.'}]}
        self.h.upstream.status = 503
        status, _ = self.h.request('POST', RETAIN, RETAIN_BODY)
        self.assertEqual(status, 503)
        # Hindsight may have stored it: the id stays tied to that content.
        self.h.upstream.status = 200
        status, _ = self.h.request('POST', RETAIN, changed)
        self.assertEqual(status, 409)
        status, _ = self.h.request('POST', RETAIN, RETAIN_BODY)
        self.assertEqual(status, 200)
        forwarded = len(self.h.upstream.calls)
        status, answer = self.h.request('POST', RETAIN, RETAIN_BODY)
        self.assertEqual(status, 200)
        self.assertEqual(answer['bank_id'], 'nuko-test-shared')
        self.assertEqual(len(self.h.upstream.calls), forwarded)
        status, _ = self.h.request('POST', RETAIN, changed)
        self.assertEqual(status, 409)
        self.assertEqual(len(self.h.upstream.calls), forwarded)
        # The same text with new metadata (a later `until`) is saved again.
        item = RETAIN_BODY['items'][0]
        resaved = {'items': [{**item, 'metadata': {**META, 'nuko_until': '2027-01-01'}}]}
        status, _ = self.h.request('POST', RETAIN, resaved)
        self.assertEqual(status, 200)
        self.assertEqual(len(self.h.upstream.calls), forwarded + 1)

    def test_a_lost_answer_to_a_resave_is_not_taken_as_the_old_item(self) -> None:
        item = RETAIN_BODY['items'][0]
        later = {'items': [{**item, 'metadata': {**META, 'nuko_until': '2027-01-01'}}]}
        self.h.request('POST', RETAIN, RETAIN_BODY)
        self.h.upstream.status = 503  # Hindsight may have applied it anyway
        self.h.request('POST', RETAIN, later)
        self.h.upstream.status = 200
        forwarded = len(self.h.upstream.calls)
        status, _ = self.h.request('POST', RETAIN, RETAIN_BODY)
        self.assertEqual(status, 200)
        self.assertEqual(len(self.h.upstream.calls), forwarded + 1)

    def test_a_refused_resave_keeps_the_confirmed_item(self) -> None:
        later = {'items': [{**RETAIN_BODY['items'][0], 'metadata': {**META, 'nuko_until': 'x'}}]}
        self.h.request('POST', RETAIN, RETAIN_BODY)
        self.h.upstream.status = 422
        self.h.request('POST', RETAIN, later)
        self.h.upstream.status = 503  # would fail if forwarded
        status, _ = self.h.request('POST', RETAIN, RETAIN_BODY)
        self.assertEqual(status, 200)

    def test_a_refused_retain_frees_its_id(self) -> None:
        self.h.upstream.status = 400
        status, _ = self.h.request('POST', RETAIN, RETAIN_BODY)
        self.assertEqual(status, 400)
        self.h.upstream.status = 200
        changed = {'items': [{**RETAIN_BODY['items'][0], 'content': 'Something else.'}]}
        status, _ = self.h.request('POST', RETAIN, changed)
        self.assertEqual(status, 200)

    def test_body_framing_must_be_a_plain_length(self) -> None:
        for head in (
            f'POST {RECALL} HTTP/1.1\r\nHost: x\r\nContent-Length: -1\r\n\r\n',
            f'POST {RECALL} HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\nContent-Length: 2\r\n\r\n{{}}',
            f'POST {RECALL} HTTP/1.1\r\nHost: x\r\nContent-Length: ²\r\n\r\n',
            f'POST {RECALL} HTTP/1.1\r\nHost: x\r\nTransfer-Encoding:\r\nContent-Length: 2\r\n\r\n{{}}',
            f'POST {RECALL} HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n',
        ):
            status, _ = self.h.raw(
                f'PROXY TCP4 {BOX_IP} 100.105.15.37 1 8890\r\n'.encode() + head.encode()
            )
            self.assertEqual(status, 400, head)
        self.assertEqual(self.h.upstream.calls, [])

    def test_rate_limit_per_box(self) -> None:
        for _ in range(server.DEFAULT_LIMITS['retain']):
            status, _ = self.h.request('POST', RETAIN, RETAIN_BODY)
            self.assertEqual(status, 200)
        status, _ = self.h.request('POST', RETAIN, RETAIN_BODY)
        self.assertEqual(status, 429)
        self.h.clock.now += 6  # 20 a minute: two tokens back
        status, _ = self.h.request('POST', RETAIN, RETAIN_BODY)
        self.assertEqual(status, 200)


class RateLimiterTest(unittest.TestCase):
    def test_a_box_over_its_limit_does_not_use_the_shared_quota(self) -> None:
        clock = Clock()
        limits = server.RateLimiter({'retain': 1}, global_per_minute=2, clock=clock)
        self.assertTrue(limits.allow('a', 'retain'))
        for _ in range(5):
            self.assertFalse(limits.allow('a', 'retain'))
        self.assertTrue(limits.allow('b', 'retain'))


class TestModeTest(unittest.TestCase):
    def test_test_mode_refuses_the_real_shared_bank(self) -> None:
        with self.assertRaises(ValueError):
            server.config_from_env({'NUKO_BOX_SERVICES_TEST_MODE': '1'})
        with self.assertRaises(ValueError):
            server.config_from_env({'NUKO_BOX_SERVICES_LISTEN': '0.0.0.0:8890'})

    def test_test_caller_works_only_in_test_mode_on_loopback(self) -> None:
        config = server.config_from_env(
            {
                'NUKO_BOX_SERVICES_TEST_MODE': '1',
                'NUKO_BOX_SERVICES_BANK': 'nuko-test-shared',
                'NUKO_BOX_HINDSIGHT_URL': 'http://hindsight.test',
            }
        )
        h = Harness(config=server.Config(**{**config.__dict__, 'listen_port': 0}))
        self.addCleanup(h.close)
        status, _ = h.request(
            'POST', RECALL, RECALL_BODY, caller_ip=None, headers={'X-Nuko-Box-Test-Caller': 'b1'}
        )
        self.assertEqual(status, 200)
        # A tailnet caller still goes through whois and instabox in test mode.
        status, _ = h.request('POST', RECALL, RECALL_BODY, caller_ip=LAPTOP_IP)
        self.assertEqual(status, 403)


class NeonTest(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.grant = os.path.join(self.dir.name, 'neon-grant.json')
        self.clock = Clock()
        self.clock.now = 1_765_300_000.0
        self.refreshes: list[dict] = []
        self.answer = {'access_token': 'ya29.access', 'expires_in': 3599, 'token_type': 'Bearer'}

    def refresh(self, uri: str, form: dict) -> dict:
        self.refreshes.append(form)
        return dict(self.answer)

    def write_grant(self, mode: int = 0o600) -> None:
        server.write_private_json(
            self.grant,
            {
                'client_id': 'cid',
                'client_secret': 'csecret',
                'refresh_token': '1//refresh',
                'auth_method': 'consumer',
                'email': 'box@example.com',
            },
        )
        os.chmod(self.grant, mode)

    def neon(self) -> object:
        return server.NeonTokens(self.grant, refresh=self.refresh, clock=self.clock)

    def test_no_grant_gives_a_clear_error(self) -> None:
        h = Harness(neon=self.neon())
        self.addCleanup(h.close)
        status, answer = h.request('GET', '/neon/token')
        self.assertEqual((status, answer['error']), (503, 'no grant configured'))

    def test_token_file_has_the_agy_shape_and_no_refresh_token(self) -> None:
        self.write_grant()
        h = Harness(neon=self.neon())
        self.addCleanup(h.close)
        status, answer = h.request('GET', '/neon/token')
        self.assertEqual(status, 200, answer)
        self.assertEqual(set(answer), {'token', 'auth_method', 'id_token_email'})
        self.assertEqual(
            set(answer['token']), {'access_token', 'token_type', 'expiry', 'expires_in'}
        )
        self.assertEqual(answer['token']['access_token'], 'ya29.access')
        self.assertEqual(answer['token']['expires_in'], 3599)
        self.assertTrue(answer['token']['expiry'].endswith('Z'))
        self.assertNotIn('refresh', json.dumps(answer))
        self.assertNotIn('csecret', json.dumps(answer))
        self.assertEqual(self.refreshes[0]['refresh_token'], '1//refresh')

    def test_refreshes_only_below_25_minutes_left(self) -> None:
        self.write_grant()
        neon = self.neon()
        neon.token_file()
        self.clock.now += 30 * 60
        self.assertEqual(neon.token_file()['token']['expires_in'], 3599 - 1800)
        self.assertEqual(len(self.refreshes), 1)
        self.clock.now += 6 * 60  # 1799 - 360 = 1439 s < 25 min
        self.assertEqual(neon.token_file()['token']['expires_in'], 3599)
        self.assertEqual(len(self.refreshes), 2)

    def test_short_lived_answer_is_refused(self) -> None:
        self.write_grant()
        self.answer['expires_in'] = 600
        with self.assertRaises(RuntimeError):
            self.neon().token_file()

    def test_grant_must_be_mode_600(self) -> None:
        self.write_grant(mode=0o644)
        with self.assertRaises(RuntimeError):
            self.neon().token_file()

    def test_rotated_refresh_token_is_saved_atomically(self) -> None:
        self.write_grant()
        self.answer['refresh_token'] = '1//rotated'
        self.neon().token_file()
        with open(self.grant) as handle:
            self.assertEqual(json.load(handle)['refresh_token'], '1//rotated')
        self.assertEqual(stat.S_IMODE(os.stat(self.grant).st_mode), 0o600)
        self.assertEqual(
            sorted(os.listdir(self.dir.name)), ['neon-grant.json', 'neon-grant.json.lock']
        )

    def test_a_replaced_grant_drops_the_held_token(self) -> None:
        self.write_grant()
        neon = self.neon()
        neon.token_file()
        server.write_private_json(
            self.grant,
            {
                'client_id': 'cid',
                'client_secret': 'csecret',
                'refresh_token': '1//other-account',
                'email': 'other@example.com',
            },
        )
        self.answer['access_token'] = 'ya29.other'
        answer = neon.token_file()
        self.assertEqual(answer['token']['access_token'], 'ya29.other')
        self.assertEqual(answer['id_token_email'], 'other@example.com')
        self.assertEqual(self.refreshes[-1]['refresh_token'], '1//other-account')

    def test_rotation_never_overwrites_a_grant_replaced_meanwhile(self) -> None:
        self.write_grant()
        replacement = {
            'client_id': 'cid',
            'client_secret': 'csecret',
            'refresh_token': '1//new-grant',
        }

        def replace_then_rotate(uri: str, form: dict) -> dict:
            self.refreshes.append(form)
            if form['refresh_token'] == '1//refresh':
                # Another writer replaces the grant while Google rotates the old one.
                server.write_private_json(self.grant, replacement)
                return {**self.answer, 'access_token': 'ya29.old', 'refresh_token': '1//rot'}
            return {**self.answer, 'access_token': 'ya29.new'}

        answer = server.NeonTokens(
            self.grant, refresh=replace_then_rotate, clock=self.clock
        ).token_file()
        with open(self.grant) as handle:
            self.assertEqual(json.load(handle), replacement)
        # The token served comes from the grant in the file now.
        self.assertEqual(answer['token']['access_token'], 'ya29.new')

    def test_failed_refresh_answers_502_without_details(self) -> None:
        self.write_grant()

        def refuse(uri: str, form: dict) -> dict:
            raise RuntimeError('Google refused the refresh (400 invalid_grant)')

        h = Harness(neon=server.NeonTokens(self.grant, refresh=refuse, clock=self.clock))
        self.addCleanup(h.close)
        status, answer = h.request('GET', '/neon/token')
        self.assertEqual(status, 502)
        self.assertNotIn('invalid_grant', json.dumps(answer))

    def test_neon_route_needs_a_box_caller(self) -> None:
        self.write_grant()
        h = Harness(neon=self.neon())
        self.addCleanup(h.close)
        status, _ = h.request('GET', '/neon/token', caller_ip=LAPTOP_IP)
        self.assertEqual(status, 403)
        self.assertEqual(self.refreshes, [])


class HealthTest(unittest.TestCase):
    def test_health_needs_no_caller_and_says_nothing_secret(self) -> None:
        h = Harness()
        self.addCleanup(h.close)
        conn = http.client.HTTPConnection('127.0.0.1', h.port, timeout=5)
        self.addCleanup(conn.close)
        conn.request('GET', '/healthz')
        response = conn.getresponse()
        self.assertEqual(response.status, 200)
        self.assertEqual(
            json.loads(response.read()),
            {
                'ok': True,
                'bank': 'nuko-test-shared',
                'neon': False,
                'hindsight': True,
                'graphiti': True,
                'test_mode': False,
            },
        )


class RunCliTest(unittest.TestCase):
    def test_failure_logs_a_fixed_label_never_stderr(self):
        code = (
            'import sys; sys.stderr.write("Bad owner or permissions on 50-rex.conf\\n'
            'TOKEN=abc123secret\\n"); sys.exit(255)'
        )
        with self.assertRaises(RuntimeError) as caught:
            server.run_cli([sys.executable, '-c', code])
        message = str(caught.exception)
        self.assertTrue(message.endswith('exited 255 (ssh refused a config file (owner or mode))'))
        self.assertNotIn('abc123secret', message)
        self.assertNotIn('50-rex', message)

    def test_unknown_failure_has_no_label(self):
        code = 'import sys; sys.stderr.write("something else\\n"); sys.exit(3)'
        with self.assertRaisesRegex(RuntimeError, r'exited 3$'):
            server.run_cli([sys.executable, '-c', code])


if __name__ == '__main__':
    unittest.main()
