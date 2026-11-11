"""Read-only snapshot of loaded Codex TUI sessions for CC Quota.

No rollout contents, daemon launch, thread resume, subscription, or mutation RPCs.
The snapshot has no terminal identity; callers must not assign these rows to a tty.
"""

import base64
import hashlib
import json
import math
import os
import re
import socket
import struct
import time
from datetime import datetime

MAX_BYTES = 16 * 1024 * 1024
MAX_LOADED = 64
DEADLINE = 8.0
METHODS = frozenset(('initialize', 'thread/loaded/list', 'thread/read', 'thread/turns/list'))
ID_RE = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')


class SnapshotError(Exception):
    """A bounded, generic collection failure. Never expose the RPC body."""


class Client:
    def __init__(self, path, deadline=None):
        self.deadline = deadline or time.monotonic() + DEADLINE
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.rest = b''
        self.seq = 0
        try:
            self._timeout()
            self.sock.connect(path)
            key = base64.b64encode(os.urandom(16)).decode('ascii')
            request = ('GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\n'
                       'Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\n'
                       'Sec-WebSocket-Key: ' + key + '\r\n\r\n')
            self.sock.sendall(request.encode('ascii'))
            data = b''
            while b'\r\n\r\n' not in data:
                self._timeout()
                chunk = self.sock.recv(4096)
                if not chunk:
                    raise SnapshotError()
                data += chunk
                if len(data) > 65536:
                    raise SnapshotError()
            head, self.rest = data.split(b'\r\n\r\n', 1)
            lines = head.decode('latin-1').split('\r\n')
            headers = dict((line.split(':', 1)[0].lower(), line.split(':', 1)[1].strip())
                           for line in lines[1:] if ':' in line)
            accept = base64.b64encode(hashlib.sha1((key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()).decode()
            if (not lines[0].startswith('HTTP/1.1 101 ')
                    or headers.get('sec-websocket-accept') != accept
                    or headers.get('upgrade', '').lower() != 'websocket'
                    or 'upgrade' not in [x.strip() for x in headers.get('connection', '').lower().split(',')]):
                raise SnapshotError()
            self.call('initialize', {'clientInfo': {'name': 'cc_quota_sessions', 'version': '1.0'},
                                     'capabilities': {'experimentalApi': True}})
            self._send_json({'method': 'initialized'})
        except Exception:
            self.close()
            raise

    def close(self):
        self.sock.close()

    def _timeout(self):
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise SnapshotError()
        self.sock.settimeout(remaining)

    def _exact(self, n):
        if n > MAX_BYTES:
            raise SnapshotError()
        while len(self.rest) < n:
            self._timeout()
            chunk = self.sock.recv(min(n - len(self.rest), 65536))
            if not chunk:
                raise SnapshotError()
            self.rest += chunk
        data, self.rest = self.rest[:n], self.rest[n:]
        return data

    def _frame(self, opcode, data=b''):
        if len(data) > MAX_BYTES:
            raise SnapshotError()
        head = bytes((0x80 | opcode,))
        if len(data) < 126:
            head += bytes((0x80 | len(data),))
        elif len(data) < 65536:
            head += bytes((0xfe,)) + struct.pack('!H', len(data))
        else:
            head += bytes((0xff,)) + struct.pack('!Q', len(data))
        mask = os.urandom(4)
        self._timeout()
        self.sock.sendall(head + mask + bytes(c ^ mask[i & 3] for i, c in enumerate(data)))

    def _send_json(self, value):
        self._frame(1, json.dumps(value, separators=(',', ':')).encode('utf-8'))

    def _message(self):
        chunks = []
        total = 0
        fragmented = False
        while True:
            a, b = self._exact(2)
            fin, opcode, masked = bool(a & 0x80), a & 15, bool(b & 0x80)
            length = b & 127
            if length == 126:
                length = struct.unpack('!H', self._exact(2))[0]
            elif length == 127:
                length = struct.unpack('!Q', self._exact(8))[0]
            if length > MAX_BYTES or total + length > MAX_BYTES:
                raise SnapshotError()
            if opcode >= 8 and (not fin or length > 125):
                raise SnapshotError()
            mask = self._exact(4) if masked else None
            data = self._exact(length)
            if mask:
                data = bytes(c ^ mask[i & 3] for i, c in enumerate(data))
            if opcode == 9:
                self._frame(10, data)
                continue
            if opcode == 10:
                continue
            if opcode == 8:
                raise SnapshotError()
            if opcode == 1 and not fragmented:
                fragmented = not fin
            elif opcode == 0 and fragmented:
                fragmented = not fin
            else:
                raise SnapshotError()
            chunks.append(data)
            total += length
            if fin:
                try:
                    value = json.loads(b''.join(chunks))
                except (UnicodeError, ValueError):
                    raise SnapshotError()
                if not isinstance(value, dict):
                    raise SnapshotError()
                return value

    def call(self, method, params):
        if method not in METHODS:
            raise SnapshotError()
        self.seq += 1
        seq = self.seq
        self._send_json({'id': seq, 'method': method, 'params': params})
        while True:
            self._timeout()
            reply = self._message()
            if reply.get('id') != seq:
                continue
            if 'error' in reply or not isinstance(reply.get('result'), dict):
                raise SnapshotError()
            return reply['result']


def _epoch(value):
    if isinstance(value, (float, int)) and not isinstance(value, bool):
        if not math.isfinite(value) or value < 0:
            return None
        return int(value / 1000) if value > 100000000000 else int(value)
    if isinstance(value, str):
        try:
            stamp = int(datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp())
            return stamp if stamp >= 0 else None
        except (ValueError, OverflowError):
            pass
    return None


def _text(value):
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return '\n'.join(x.get('text', '') for x in value
                         if isinstance(x, dict) and x.get('type') in ('text', 'inputText')
                         and isinstance(x.get('text'), str))
    return ''


def _limited(value, chars, byte_limit=None):
    if not isinstance(value, str):
        return ''
    value = value[:chars]
    if byte_limit is not None:
        value = value.encode('utf-8')[:byte_limit].decode('utf-8', 'ignore')
    return value


def _flags(status):
    value = status.get('activeFlags') if isinstance(status, dict) else None
    if isinstance(value, dict):
        return {key for key, enabled in value.items() if enabled}
    if isinstance(value, list):
        return {x for x in value if isinstance(x, str)}
    return set()


def _base_state(status):
    flags = _flags(status)
    if 'waitingOnApproval' in flags:
        return 'approval'
    if 'waitingOnUserInput' in flags:
        return 'needsYou'
    kind = status.get('type') if isinstance(status, dict) else None
    return {'active': 'working', 'idle': 'idle'}.get(kind, 'unknown')


def _root_candidate(thread):
    return (thread.get('originator') == 'codex-tui'
            and not thread.get('parentThreadId')
            and not isinstance(thread.get('source'), dict)
            and not thread.get('agentNickname'))


def _session(thread):
    name = thread.get('name')
    cwd = thread.get('cwd')
    cwd = _limited(cwd, 4096, 4096)
    name = _limited(name, 160) or _limited(os.path.basename(cwd), 160) or 'Codex会话'
    return {'id': thread['id'], 'name': name,
            'cwd': cwd,
            'state': _base_state(thread.get('status')),
            'since': None, 'lastPrompt': None, 'jobs': [], 'detailsAvailable': False}


def _details(session, turn):
    if not isinstance(turn, dict) or not isinstance(turn.get('items'), list):
        return
    session['detailsAvailable'] = True
    turn_running = turn.get('status') == 'inProgress'
    if session['state'] in ('approval', 'needsYou'):
        session['since'] = None  # Turn start is not the start of a user wait.
    elif session['state'] == 'idle' and turn_running:
        session['state'] = 'working'  # Runtime and turn reads straddled a new turn.
        session['since'] = _epoch(turn.get('startedAt'))
    elif session['state'] == 'working' and not turn_running:
        session['since'] = None  # Runtime and turn reads straddled a transition.
    else:
        session['since'] = _epoch(turn.get('startedAt') if turn_running else turn.get('completedAt'))
    last_user = None
    final = ''
    for item in turn['items']:
        if not isinstance(item, dict):
            continue
        if item.get('type') == 'userMessage':
            last_user = _text(item.get('content'))
        elif item.get('type') == 'agentMessage' and item.get('phase') in ('final_answer', 'final'):
            final = _text(item.get('text'))
        elif (item.get('type') == 'commandExecution' and item.get('status') == 'inProgress'
              and turn.get('status') == 'inProgress'):
            # The API exposes this turn's command, not an exhaustive background job list.
            session['jobs'].append({'kind': '执行中命令', 'name': '命令执行中', 'state': 'working'})
    if last_user:
        session['lastPrompt'] = last_user.strip()[:80] or None
    if (session['state'] == 'idle' and not turn_running and final
            and final.rstrip().split('\n')[-1].lstrip().startswith('🔔')):
        session['state'] = 'needsYou'


def _resolve_root(tid, threads):
    seen = set()
    while tid not in seen and tid in threads:
        seen.add(tid)
        item = threads[tid]
        parent = item.get('parentThreadId')
        if not parent:
            return tid if _root_candidate(item) else None
        tid = parent
    return None


def collect(client):
    result = {'status': 'ok', 'updatedAt': int(time.time()), 'sessions': [], 'message': None}
    loaded = client.call('thread/loaded/list', {})
    ids = loaded.get('data')
    if not isinstance(ids, list):
        raise SnapshotError()
    ids = [x for x in ids if isinstance(x, str) and ID_RE.fullmatch(x)]
    if len(ids) > MAX_LOADED or loaded.get('nextCursor'):
        result['status'] = 'partial'
        result['message'] = '已加载会话超过采集范围，显示部分会话'
    ids = ids[:MAX_LOADED]
    threads = {}
    for tid in ids:
        try:
            thread = client.call('thread/read', {'threadId': tid, 'includeTurns': False}).get('thread')
            if isinstance(thread, dict) and thread.get('id') == tid:
                threads[tid] = thread
            else:
                result['status'] = 'partial'
        except Exception:
            result['status'] = 'partial'
    roots = {tid: t for tid, t in threads.items() if _root_candidate(t)
             and isinstance(t.get('status'), dict)
             and t['status'].get('type') in ('active', 'idle', 'systemError')}
    sessions = {tid: _session(t) for tid, t in roots.items()}
    for tid, thread in threads.items():
        if tid in roots or thread.get('status', {}).get('type') != 'active':
            continue
        root = _resolve_root(tid, threads)
        if root in sessions:
            nickname = thread.get('agentNickname')
            sessions[root]['jobs'].append({'kind': '子代理',
                                           'name': _limited(nickname, 80) or '子代理',
                                           'state': 'working'})
    for tid, session in sessions.items():
        try:
            response = client.call('thread/turns/list', {'threadId': tid, 'limit': 1,
                                   'sortDirection': 'desc', 'itemsView': 'full'})
            turns = response.get('data')
            if not isinstance(turns, list):
                raise SnapshotError()
            if turns:
                _details(session, turns[0])
        except Exception:
            result['status'] = 'partial'
        if len(session['jobs']) > 128:
            session['jobs'] = session['jobs'][:128]
            result['status'] = 'partial'
            result['message'] = '执行中任务较多，显示部分任务'
    result['sessions'] = list(sessions.values())
    if result['status'] == 'partial' and result['message'] is None:
        result['message'] = '部分会话资料暂不可用'
    return result


def main():
    result = {'status': 'unavailable', 'updatedAt': None,
              'sessions': [], 'message': '暂时无法读取 Codex 会话'}
    client = None
    try:
        home = os.environ.get('CODEX_HOME') or os.path.expanduser('~/.codex')
        client = Client(os.path.join(home, 'app-server-control', 'app-server-control.sock'))
        result = collect(client)
    except Exception:
        pass
    finally:
        if client:
            client.close()
    print(json.dumps(result, ensure_ascii=False, separators=(',', ':')))


if __name__ == '__main__':
    main()
