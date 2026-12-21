import { it } from 'node:test';
import assert from 'node:assert/strict';
import { initBridgeContext } from 'claude-to-im/src/lib/bridge/context.js';
import { _testOnly } from 'claude-to-im/src/lib/bridge/bridge-manager.js';
import fs from 'node:fs';
import path from 'node:path';
import { CTI_HOME } from '../config.js';
import { ClaudeSettings, userDefaults } from '../claude-settings.js';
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

const current = [
  { value: 'default', resolvedModel: 'claude-opus-5-5', supportedEffortLevels: ['low','high','xhigh'] },
  { value: 'fable', resolvedModel: 'claude-fable-5-2', supportedEffortLevels: ['low','high','xhigh'] },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', supportedEffortLevels: ['low','high'] },
];

it('uses the selected model’s user settings for both display and execution, reloading on changes', () => {
  const dir = fs.mkdtempSync(path.join(CTI_HOME, 'defaults-'));
  const file = path.join(dir, 'settings.json');
  const settings = { model: 'fable', effortLevel: 'low', modelSettings: {
    'claude-fable-5-2': {effortLevel: 'xhigh'},
    'claude-sonnet-5-5': {effortLevel: 'high'},
  } };
  fs.writeFileSync(file, JSON.stringify(settings));
  const store = new JsonFileStore(new Map());
  const id = store.createSession('test', '', undefined, '/tmp', 'code').id;
  const b = store.upsertChannelBinding({ channelType: 'feishu', chatId: 'defaults',
    codepilotSessionId: id, workingDirectory: '/tmp', model: '' });
  const controls = new ClaudeSettings(store, current, userDefaults({CLAUDE_CONFIG_DIR: dir}));
  assert.deepEqual(controls.options(id), {model:'fable', effort:'xhigh'});
  assert.match(controls.describe(b).model, /claude-fable-5-2/);
  assert.match(controls.describe(b).effort, /xhigh/);
  controls.command(b, '/model', 'sonnet');
  assert.deepEqual(controls.options(id), {model:'sonnet', effort:'high'});
  controls.command(b, '/effort', 'low');
  controls.command(b, '/model', 'default');
  assert.deepEqual(controls.options(id), {model:'fable', effort:'low'});
  controls.command(b, '/effort', 'default');
  assert.deepEqual(controls.options(id), {model:'fable', effort:'xhigh'});
  settings.model = 'claude-sonnet-5-5';
  fs.writeFileSync(file, JSON.stringify(settings));
  assert.deepEqual(controls.options(id), {model:'claude-sonnet-5-5', effort:'high'});
  assert.deepEqual(store.getClaudeOverrides(id), {model: 'default'});
});

it('ignores user-level effortLevel on new models and applies it to legacy models', () => {
  const store = new JsonFileStore(new Map());
  for (const model of ['fable', 'sonnet', 'claude-haiku-5-5','claude-opus-5-5','claude-fable-5-3']) {
    const controls = new ClaudeSettings(store, current, {model, effortLevel: 'low'});
    assert.deepEqual(controls.options('unused'), {model});
  }
  const legacy = new ClaudeSettings(store, current, {model:'claude-opus-4-6', effortLevel:'high'});
  assert.equal(legacy.options('unused').effort, 'high');
});

it('respects explicit environment settings over inherited values', () => {
  const store = new JsonFileStore(new Map());
  const controls = new ClaudeSettings(store, current, userDefaults({
    CTI_DEFAULT_MODEL:'sonnet', ANTHROPIC_MODEL:'fable', CLAUDE_CODE_EFFORT_LEVEL:'low', HOME:CTI_HOME,
  }));
  assert.deepEqual(controls.options('unused'), {model:'sonnet', effort:'low'});
});

it('resolves aliases when the service advertises only versioned model IDs', () => {
  const store = new JsonFileStore(new Map());
  const models = ['claude-fable-5-1', 'claude-fable-5-2', 'claude-fable-5'].map(value => ({
    value, resolvedModel: value, supportedEffortLevels: ['high','xhigh'],
  }));
  const defaults = {model:'fable', modelSettings:{
    'claude-fable-5-1': {effortLevel:'high'},
    'claude-fable-5-2': {effortLevel:'xhigh'},
  }};
  assert.deepEqual(new ClaudeSettings(store, models, defaults).options('unused'), {model:'fable', effort:'xhigh'});
  const pinned = [...models, { ...models[0], value:'fable' }];
  assert.equal(new ClaudeSettings(store, pinned, defaults).options('unused').effort, 'high');
});
