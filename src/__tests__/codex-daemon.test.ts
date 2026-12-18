import { it } from 'node:test';
import assert from 'node:assert/strict';
import { sharedThread, useDaemon, readDaemonThread } from '../codex-daemon.js';
import { CTI_HOME } from '../config.js';

const id = '00000000-0000-4000-8000-000000000000';
const thread = { id, cwd: '/project', status: { type: 'idle' } };

it('only routes explicitly shared thread IDs', () => {
  process.env.CTI_CODEX_DAEMON_THREADS = 'other, ' + id;
  assert.ok(sharedThread(id));
  assert.equal(sharedThread('other'), false);
  assert.equal(sharedThread(undefined), false);
  assert.equal(sharedThread(id.replace(/^0/, '1')), false);
});

it('uses the existing writer only when idle and in the expected directory', () => {
  assert.ok(useDaemon(thread, thread.cwd));
  assert.throws(() => useDaemon(thread, '/elsewhere'), /目录/);
  assert.throws(() => useDaemon({ ...thread, status: {type: 'active'} }), /未提交/);
  assert.throws(() => useDaemon({ ...thread, status: {type: 'systemError'} }), /未提交/);
  assert.equal(useDaemon({ ...thread, status: {type: 'notLoaded'} }), false);
});

it('keeps direct resume available when the local daemon is absent', async () => {
  process.env.CODEX_HOME = CTI_HOME;
  assert.equal(useDaemon(await readDaemonThread(id)), false);
});
