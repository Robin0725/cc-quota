"""Isolated tests for the read-only session snapshot."""
import importlib.util
from pathlib import Path
import struct
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / 'src' / 'codex_sessions.py'
spec = importlib.util.spec_from_file_location('codex_sessions', SOURCE)
sessions = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sessions)


def thread(tid, status='idle', parent=None, originator='codex-tui', name=None):
    return {'id': tid, 'name': name, 'cwd': '/tmp/work', 'originator': originator,
            'parentThreadId': parent, 'source': 'cli', 'agentNickname': name if parent else None,
            'status': {'type': status}}


class FakeClient:
    def __init__(self, threads, turns=None, cursor=None, failures=()):
        self.threads = threads
        self.turns = turns or {}
        self.cursor = cursor
        self.failures = set(failures)
        self.calls = []

    def call(self, method, params):
        assert method in sessions.METHODS
        self.calls.append((method, params))
        if method == 'thread/loaded/list':
            return {'data': list(self.threads), 'nextCursor': self.cursor}
        tid = params['threadId']
        if (method, tid) in self.failures:
            raise sessions.SnapshotError()
        if method == 'thread/read':
            assert params['includeTurns'] is False
            return {'thread': self.threads[tid]}
        if method == 'thread/turns/list':
            assert params == {'threadId': tid, 'limit': 1, 'sortDirection': 'desc', 'itemsView': 'full'}
            return {'data': self.turns.get(tid, []), 'nextCursor': None}
        raise AssertionError(method)


def tid(n):
    return '00000000-0000-0000-0000-%012d' % n


def turn(items, status='completed', started='2026-11-12T01:00:00Z', completed='2026-11-12T01:01:00Z'):
    return {'status': status, 'startedAt': started, 'completedAt': completed, 'items': items}


class CollectorTests(unittest.TestCase):
    def test_two_roots_and_grandchild_only_active_agents(self):
        a, b, child, grandchild, idle_child = [tid(i) for i in range(1, 6)]
        data = {a: thread(a, 'active'), b: thread(b),
                child: thread(child, 'active', a, name='Agent A'),
                grandchild: thread(grandchild, 'active', child, name='Agent B'),
                idle_child: thread(idle_child, 'idle', b, name='Idle agent')}
        result = sessions.collect(FakeClient(data))
        rows = {x['id']: x for x in result['sessions']}
        self.assertEqual(set(rows), {a, b})
        self.assertEqual([j['name'] for j in rows[a]['jobs']], ['Agent A', 'Agent B'])
        self.assertEqual(rows[b]['jobs'], [])

    def test_status_flags_precede_turn_and_latest_bell(self):
        a, b, c = [tid(i) for i in range(1, 4)]
        data = {x: thread(x) for x in (a, b, c)}
        data[a]['status']['activeFlags'] = ['waitingOnApproval']
        data[b]['status']['activeFlags'] = {'waitingOnUserInput': True}
        latest = turn([{'type': 'agentMessage', 'phase': 'final_answer', 'text': '🔔 要你：验收'}])
        result = sessions.collect(FakeClient(data, {a: [latest], b: [latest], c: [latest]}))
        states = {x['id']: x['state'] for x in result['sessions']}
        self.assertEqual(states, {a: 'approval', b: 'needsYou', c: 'needsYou'})

    def test_old_bell_and_missing_user_do_not_contaminate_latest_turn(self):
        a = tid(1)
        data = {a: thread(a)}
        latest = turn([{'type': 'agentMessage', 'phase': 'final', 'text': 'Completed.'}])
        result = sessions.collect(FakeClient(data, {a: [latest]}))['sessions'][0]
        self.assertEqual(result['state'], 'idle')
        self.assertIsNone(result['lastPrompt'])

    def test_latest_prompt_trim_and_running_command(self):
        a = tid(1)
        data = {a: thread(a, 'active')}
        items = [{'type': 'userMessage', 'content': [{'type': 'text', 'text': 'x' * 100}]},
                 {'type': 'commandExecution', 'status': 'inProgress', 'command': 'secret'}]
        row = sessions.collect(FakeClient(data, {a: [turn(items, status='inProgress')]}))['sessions'][0]
        self.assertEqual(row['lastPrompt'], 'x' * 80)
        self.assertEqual(row['jobs'], [{'kind': '执行中命令', 'name': '命令执行中', 'state': 'working'}])
        self.assertEqual(row['state'], 'working')
        self.assertTrue(row['detailsAvailable'])

    def test_detail_error_does_not_turn_working_into_idle(self):
        a = tid(1)
        result = sessions.collect(FakeClient({a: thread(a, 'active')},
                         failures={('thread/turns/list', a)}))
        self.assertEqual(result['status'], 'partial')
        self.assertEqual(result['sessions'][0]['state'], 'working')
        self.assertFalse(result['sessions'][0]['detailsAvailable'])

    def test_runtime_idle_new_turn_never_uses_old_bell(self):
        a = tid(1)
        latest = turn([{'type': 'agentMessage', 'phase': 'final', 'text': '🔔 old'}],
                      status='inProgress')
        row = sessions.collect(FakeClient({a: thread(a)}, {a: [latest]}))['sessions'][0]
        self.assertEqual(row['state'], 'working')
        self.assertIsNotNone(row['since'])

    def test_wait_flag_since_is_unknown(self):
        a = tid(1)
        data = {a: thread(a, 'active')}
        data[a]['status']['activeFlags'] = ['waitingOnApproval']
        row = sessions.collect(FakeClient(data, {a: [turn([], status='inProgress')]}))['sessions'][0]
        self.assertEqual(row['state'], 'approval')
        self.assertIsNone(row['since'])

    def test_active_runtime_completed_turn_stays_working_without_since(self):
        a = tid(1)
        row = sessions.collect(FakeClient({a: thread(a, 'active')},
                          {a: [turn([])]}))['sessions'][0]
        self.assertEqual(row['state'], 'working')
        self.assertIsNone(row['since'])

    def test_invalid_times_are_unknown(self):
        self.assertIsNone(sessions._epoch(-1))
        self.assertIsNone(sessions._epoch(float('nan')))
        self.assertIsNone(sessions._epoch('1969-01-01T00:00:00Z'))

    def test_read_error_partial_and_unknown_state(self):
        a, b = tid(1), tid(2)
        result = sessions.collect(FakeClient({a: thread(a, 'systemError'), b: thread(b)},
                         failures={('thread/read', b)}))
        self.assertEqual(result['status'], 'partial')
        self.assertEqual(result['sessions'][0]['state'], 'unknown')

    def test_cycle_is_not_attributed(self):
        a, b, c = [tid(i) for i in range(1, 4)]
        data = {a: thread(a), b: thread(b, 'active', c), c: thread(c, 'active', b)}
        self.assertEqual(sessions.collect(FakeClient(data))['sessions'][0]['jobs'], [])

    def test_loaded_limit_and_cursor_are_partial(self):
        data = {tid(i): thread(tid(i)) for i in range(70)}
        result = sessions.collect(FakeClient(data, cursor='more'))
        self.assertEqual(result['status'], 'partial')
        self.assertEqual(len(result['sessions']), 64)

    def test_no_unbounded_calls(self):
        a = tid(1)
        client = FakeClient({a: thread(a)})
        sessions.collect(client)
        self.assertEqual([m for m, _ in client.calls],
                         ['thread/loaded/list', 'thread/read', 'thread/turns/list'])

    def test_deadline_rejects_expired(self):
        client = object.__new__(sessions.Client)
        client.deadline = 0
        with self.assertRaises(sessions.SnapshotError):
            client._timeout()

    def test_output_strings_are_bounded_and_present(self):
        a = tid(1)
        item = thread(a, name='n' * 1000)
        item['cwd'] = '/tmp/' + '界' * 5000
        row = sessions.collect(FakeClient({a: item}))['sessions'][0]
        self.assertLessEqual(len(row['name']), 160)
        self.assertLessEqual(len(row['cwd'].encode()), 4096)
        self.assertIsInstance(row['name'], str)
        self.assertIsInstance(row['cwd'], str)


def server_frame(opcode, body, final=True, masked=False):
    marker = (0x80 if final else 0) | opcode
    if len(body) < 126:
        header = bytes((marker, len(body) | (0x80 if masked else 0)))
    elif len(body) < 65536:
        header = bytes((marker, 126 | (0x80 if masked else 0))) + struct.pack('!H', len(body))
    else:
        header = bytes((marker, 127 | (0x80 if masked else 0))) + struct.pack('!Q', len(body))
    if masked:
        mask = b'abcd'
        return header + mask + bytes(c ^ mask[i & 3] for i, c in enumerate(body))
    return header + body


class FrameTests(unittest.TestCase):
    def client(self, wire):
        client = object.__new__(sessions.Client)
        client.wire = wire
        client.offset = 0
        client.pongs = []
        def exact(n):
            result = client.wire[client.offset:client.offset + n]
            client.offset += n
            if len(result) != n:
                raise sessions.SnapshotError()
            return result
        client._exact = exact
        client._frame = lambda opcode, data=b'': client.pongs.append((opcode, data))
        return client

    def test_masked_fragmented_message_with_ping(self):
        client = self.client(server_frame(1, b'{"id":', False, True)
                             + server_frame(9, b'ping')
                             + server_frame(0, b'1}', True))
        self.assertEqual(client._message(), {'id': 1})
        self.assertEqual(client.pongs, [(10, b'ping')])

    def test_close_and_invalid_continuation(self):
        for wire in (server_frame(8, b''), server_frame(0, b'{}')):
            with self.assertRaises(sessions.SnapshotError):
                self.client(wire)._message()

    def test_announced_oversize_rejected_before_body_read(self):
        wire = bytes((0x81, 127)) + struct.pack('!Q', sessions.MAX_BYTES + 1)
        with self.assertRaises(sessions.SnapshotError):
            self.client(wire)._message()

    def test_fragment_aggregate_bound(self):
        with patch.object(sessions, 'MAX_BYTES', 10):
            wire = server_frame(1, b'{"id":', False) + server_frame(0, b'12345}', True)
            with self.assertRaises(sessions.SnapshotError):
                self.client(wire)._message()


if __name__ == '__main__':
    unittest.main()
