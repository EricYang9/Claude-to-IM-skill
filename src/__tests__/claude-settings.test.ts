import { it } from 'node:test';
import assert from 'node:assert/strict';
import { initBridgeContext } from 'claude-to-im/src/lib/bridge/context.js';
import { _testOnly } from 'claude-to-im/src/lib/bridge/bridge-manager.js';
import { ClaudeSettings } from '../claude-settings.js';
import { JsonFileStore } from '../store.js';
import { SDKLLMProvider } from '../llm-provider.js';
import { PendingPermissions } from '../permission-gateway.js';

const catalog = [
  {value: 'default', supportedEffortLevels: ['medium', 'high']},
  {value: 'sonnet', supportedEffortLevels: ['medium', 'high', 'xhigh']},
  {value: 'opus', supportedEffortLevels: ['high', 'max']},
  {value: 'haiku', supportsEffort: false},
];

it('routes Claude commands, documents them in help and restores overrides by session', async () => {
  const store = new JsonFileStore(new Map());
  const controls = new ClaudeSettings(store, catalog, {});
  const llm = new SDKLLMProvider(new PendingPermissions(), undefined, false, controls);
  initBridgeContext({store, llm, permissions: {} as any, lifecycle: {} as any});
  const address = {channelType: 'feishu' as const, chatId: 'claude-controls'};
  const replies: string[] = [];
  const adapter = {
    channelType: 'feishu',
    send: async (msg: {text: string}) => { replies.push(msg.text); return {ok:true, messageId:'reply'}; },
  };
  async function run(text: string) {
    await _testOnly.handleMessage(adapter as any, {address, text, timestamp: Date.now(), messageId: text});
    return replies.at(-1)!;
  }
  const help = await run('/help');
  for (const usage of ['/model sonnet', '/effort high', '/model default', '/effort default']) {
    assert.ok(help.includes(usage));
  }
  assert.match(await run('/model'), /sonnet.*opus.*haiku/);
  assert.match(await run('/model sonnet'), /下一条/);
  assert.match(await run('/effort'), /xhigh/);
  assert.match(await run('/effort xhigh'), /下一条/);
  assert.match(await run('/effort max'), /不支持/);
  assert.match(await run('/model gpt-6'), /不支持/);
  assert.match(await run('/model haiku'), /不支持/);
  assert.match(await run('/status'), /sonnet[\s\S]*xhigh/);
  const id = store.getChannelBinding('feishu', address.chatId)!.codepilotSessionId;
  store.setCodexOverrides(id, { model: 'other' });
  const reloaded = new ClaudeSettings(new JsonFileStore(new Map()), catalog, {});
  assert.deepEqual(reloaded.options(id), {model:'sonnet', effort:'xhigh'});
  await run('/new');
  assert.doesNotMatch(await run('/status'), /xhigh/);
  await run('/bind ' + id);
  assert.match(await run('/status'), /sonnet[\s\S]*xhigh/);
  await run('/effort default');
  await run('/model default');
  assert.deepEqual(controls.options(id), {model:'default'});
  assert.equal(store.getCodexOverrides(id).model, 'other');
  assert.equal(new ClaudeSettings(store, catalog, {model:'opus'}).options(id).model, 'opus');
});
