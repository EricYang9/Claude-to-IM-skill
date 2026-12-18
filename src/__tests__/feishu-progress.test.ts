import assert from 'node:assert/strict';
import { it } from 'node:test';
import { initBridgeContext } from 'claude-to-im/src/lib/bridge/context.js';
import { _testOnly } from 'claude-to-im/src/lib/bridge/bridge-manager.js';
import { FeishuAdapter } from 'claude-to-im/src/lib/bridge/adapters/feishu-adapter.js';
import { JsonFileStore } from '../store.js';
import { CodexProvider } from '../codex-provider.js';
import { PendingPermissions } from '../permission-gateway.js';

it('sends sanitized Codex steps and errors to one Feishu card', async () => {
  const llm = new CodexProvider(new PendingPermissions());
  (llm as any).sdk = {};
  (llm as any).codex = {
    startThread: () => ({
      runStreamed: () => ({
        events: (async function* () {
          for (let i = 0; i < 7; i++) {
            const item = { type: 'command_execution', id: 'test-' + i, command: 'npm test --token SENSITIVE' };
            yield { type: 'item.started', item };
            yield { type: 'item.completed', item: { ...item, exit_code: 2, aggregated_output: 'permission denied SENSITIVE' } };
          }
          yield { type: 'item.completed', item: { type: 'agent_message', text: 'Finished' } };
          yield { type: 'turn.completed' };
        })(),
      }),
    }),
  };
  initBridgeContext({ llm, store: new JsonFileStore(new Map()), lifecycle: {} as any, permissions: {} as any });
  const adapter = new FeishuAdapter() as any;
  const writes: string[] = [];
  let sent = 0;
  adapter.lastIncomingMessageId.set('chat', 'original');
  adapter.restClient = {
    im: {
      message: { reply: async () => { sent++; return { data: { message_id: 'reply' } }; } },
      messageReaction: { create: async () => ({}) },
    },
    cardkit: { v1: {
      card: {
        create: async () => ({ data: {card_id: 'one'} }),
        settings: async () => ({code: 0}),
        update: async (p: any) => { writes.push(p.data.card.data); return {code: 0}; },
      },
      cardElement: { content: async (p: any) => { writes.push(p.data.content); return {code: 0}; } },
    } },
  };
  await _testOnly.handleMessage(adapter, {
    address: {channelType:'feishu', chatId:'chat'}, messageId:'original', timestamp:Date.now(), text:'run test',
  });
  assert.equal(sent, 1);
  assert.doesNotMatch(writes.join(''), /SENSITIVE/);
  const final = writes.at(-1)!;
  assert.match(final, /Finished/);
  assert.match(final, /npm test.*权限不足.*退出码 2/);
  assert.match(final, /collapsible_panel/);
  assert.match(final, /共 7 步/);
});
