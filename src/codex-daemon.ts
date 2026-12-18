import path from 'node:path';
import WebSocket from 'ws';
import { codexHome } from './codex-config.js';

type ThreadInfo = { id: string; cwd: string; status: { type: string } };

export function sharedThread(id?: string): id is string {
  return !!id && /^[0-9a-f-]{36}$/i.test(id) &&
    !!process.env.CTI_CODEX_DAEMON_THREADS?.split(',').some(t => t.trim() === id);
}

// Read metadata only. Never interrupt another client or retry a submitted prompt.
export function readDaemonThread(id: string): Promise<ThreadInfo | null> {
  const socket = path.join(codexHome(), 'app-server-control', 'app-server-control.sock');
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('ws+unix://' + socket + ':/');
    const timer = setTimeout(() => finish(), 4000);
    function finish(thread?: ThreadInfo) {
      clearTimeout(timer);
      if (thread?.id === id && thread.status?.type && thread.cwd) resolve(thread);
      else reject(new Error('无法确认本机 Codex 服务中的会话状态，消息未提交。'));
      ws.terminate();
    }
    ws.once('error', (err: NodeJS.ErrnoException) => {
      // With no daemon listening, the ordinary CLI still enforces its writer lock.
      if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') resolve(null);
      else finish();
    });
    ws.once('close', () => { clearTimeout(timer); reject(new Error('Codex 服务连接已关闭。')); });
    ws.once('open', () => ws.send(JSON.stringify({
      id: 1, method: 'initialize', params: { clientInfo: { name: 'cti_bridge', version: '1.0' } },
    })));
    ws.on('message', raw => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.error) return finish();
        if (msg.id === 1) {
          ws.send(JSON.stringify({ method: 'initialized' }));
          ws.send(JSON.stringify({ id: 2, method: 'thread/read', params: { threadId: id, includeTurns: false } }));
        } else if (msg.id === 2) finish(msg.result?.thread);
      } catch { finish(); }
    });
  });
}

export function useDaemon(thread: ThreadInfo | null, cwd?: string): boolean {
  if (!thread || thread.status.type === 'notLoaded') return false;
  if (thread.status.type !== 'idle') throw new Error('该会话正在其他客户端运行或暂不可用，请稍后重试。消息未提交。');
  if (cwd && path.resolve(cwd) !== thread.cwd) throw new Error('当前工作目录与共享会话不一致，消息未提交。');
  return true;
}
