#!/usr/bin/env python3
"""Turns a fresh agy sign-in into the box grant for nuko-box-services, then deletes the sign-in.

Usage (on home-server, after signing agy in with HOME set to a new empty folder):

  python3 make_grant.py --token-file <home>/.gemini/antigravity-cli/antigravity-oauth-token \
      --agy <path to the antigravity binary> --out ~/.nuko/box-services/neon-grant.json

agy refreshes with its own Google OAuth client, which its binary carries. This finds that client
(the token's `azp` from Google's tokeninfo) and the client secret that pairs with it (the one
Google accepts in a refresh), writes the grant at mode 600 and removes the sign-in file, so the
grant lives in one place only. It prints no token or secret.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from server import DEFAULT_TOKEN_URI, grant_lock, write_private_json

CLIENT_ID = re.compile(rb'[0-9]{6,}-[a-z0-9]{20,}\.apps\.googleusercontent\.com')
CLIENT_SECRET = re.compile(rb'GOCSPX-[A-Za-z0-9_-]{28}')


def candidates(binary: str) -> tuple[list[str], list[str]]:
    with open(binary, 'rb') as handle:
        data = handle.read()
    ids = sorted({m.decode() for m in CLIENT_ID.findall(data)})
    secrets = sorted({m.decode() for m in CLIENT_SECRET.findall(data)})
    return ids, secrets


def post_form(url: str, form: dict[str, str]) -> tuple[int, dict]:
    request = urllib.request.Request(url, data=urllib.parse.urlencode(form).encode(), method='POST')
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            return response.status, json.loads(response.read())
    except urllib.error.HTTPError as error:
        try:
            return error.code, json.loads(error.read())
        except ValueError:
            return error.code, {}


def token_client(access_token: str) -> str | None:
    status, info = post_form(
        'https://oauth2.googleapis.com/tokeninfo', {'access_token': access_token}
    )
    return info.get('azp') if status == 200 else None


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--token-file', required=True)
    parser.add_argument('--agy', required=True, help='the antigravity binary that signed in')
    parser.add_argument('--out', required=True)
    args = parser.parse_args()

    with open(args.token_file) as handle:
        signed_in = json.load(handle)
    token = signed_in.get('token') or {}
    refresh_token = token.get('refresh_token')
    if not refresh_token:
        print('The sign-in file has no refresh token; sign in again.', file=sys.stderr)
        return 1

    ids, secrets = candidates(args.agy)
    minted_by = token_client(token.get('access_token') or '')
    if minted_by:
        ids = [minted_by] + [i for i in ids if i != minted_by]
    for client_id in ids:
        for client_secret in secrets:
            status, answer = post_form(
                DEFAULT_TOKEN_URI,
                {
                    'grant_type': 'refresh_token',
                    'client_id': client_id,
                    'client_secret': client_secret,
                    'refresh_token': refresh_token,
                },
            )
            if status != 200 or not answer.get('access_token'):
                continue
            os.makedirs(os.path.dirname(os.path.abspath(args.out)), mode=0o700, exist_ok=True)
            with grant_lock(args.out):  # the running service refreshes under the same lock
                write_private_json(
                    args.out,
                    {
                        'type': 'nuko-box-neon-grant',
                        'client_id': client_id,
                        'client_secret': client_secret,
                        'refresh_token': answer.get('refresh_token') or refresh_token,
                        'token_uri': DEFAULT_TOKEN_URI,
                        'auth_method': signed_in.get('auth_method') or 'consumer',
                        'email': signed_in.get('id_token_email') or '',
                    },
                )
            os.remove(args.token_file)
            print(f'Grant written to {args.out} (mode 600); the sign-in file was removed.')
            print(f'Account: {signed_in.get("id_token_email") or "unknown"}')
            return 0
    print('No client in the agy binary refreshed this sign-in; nothing written.', file=sys.stderr)
    return 1


if __name__ == '__main__':
    sys.exit(main())
