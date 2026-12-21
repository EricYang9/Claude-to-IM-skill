import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CTI_HOME } from '../config.js';
import { JsonFileStore } from '../store.js';
import { CodexProvider } from '../codex-provider.js';
import { PendingPermissions } from '../permission-gateway.js';
import { allowNonGitDirectory } from '../codex-config.js';
import { initBridgeContext } from 'claude-to-im/src/lib/bridge/context.js';
import { _testOnly } from 'claude-to-im/src/lib/bridge/bridge-manager.js';

const home = fs.mkdtempSync(path.join(CTI_HOME, 'mock-codex-'));
process.env.CODEX_HOME = home;
delete process.env.CTI_CODEX_SKIP_GIT_REPO_CHECK;
delete process.env.CTI_CODEX_PASS_MODEL;
fs.writeFileSync(path.join(home, 'config.toml'), `model = "test-a"
model_reasoning_effort = "medium"
[projects."${home}"]
trust_level = "trusted"
`);
fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({ models:
  ['test-a', 'test-b', 'hidden'].map(slug => ({
    slug, visibility: slug === 'hidden' ? 'hide' : 'list',
    supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }],
  })),
}));

it('limits implicit non-Git access to an explicitly trusted canonical directory', () => {
  assert.ok(allowNonGitDirectory(home));
  assert.equal(allowNonGitDirectory(path.dirname(home)), false);
  assert.equal(allowNonGitDirectory(fs.mkdtempSync(path.join(home, 'child-'))), false);
  const alias = path.join(home, 'alias');
  fs.symlinkSync(home, alias);
  assert.equal(allowNonGitDirectory(alias), false);
  process.env.CTI_CODEX_SKIP_GIT_REPO_CHECK = 'false';
  assert.equal(allowNonGitDirectory(home), false);
  delete process.env.CTI_CODEX_SKIP_GIT_REPO_CHECK;
});

it('routes commands, persists settings per session and forwards both on resume', async () => {
  const store = new JsonFileStore(new Map());
  const llm = new CodexProvider(new PendingPermissions(), store);
  initBridgeContext({ store, llm, lifecycle: {} as any, permissions: {} as any });
  const address = { channelType: 'feishu' as const, chatId: 'test-settings' };
  const responses: string[] = [];
  const adapter = {
    channelType: 'feishu',
    send: async (m: {text: string}) => { responses.push(m.text); return {ok:true, messageId:'m'}; },
  };
  async function run(text: string) {
    await _testOnly.handleMessage(adapter as any, { address, text, messageId: text, timestamp: Date.now() });
    return responses.at(-1)!;
  }
  assert.match(await run('/model'), /test-a.*默认[\s\S]*test-b/);
  assert.match(await run('/effort'), /medium.*默认/);
  assert.match(await run('/model hidden'), /不支持/);
  assert.match(await run('/model test-b'), /下一条/);
  assert.match(await run('/effort high'), /下一条/);
  assert.match(await run('/effort low'), /不支持/);
  assert.match(await run('/status'), /test-b[\s\S]*high/);
  const id = store.getChannelBinding('feishu', address.chatId)!.codepilotSessionId;
  const restarted = new CodexProvider(new PendingPermissions(), new JsonFileStore(new Map()));
  let opts: any;
  (restarted as any).sdk = {};
  (restarted as any).codex = {
    resumeThread: (thread: string, options: unknown) => {
      assert.equal(thread, 'original');
      opts = options;
      return { runStreamed: () => ({events: []}) };
    },
  };
  await restarted.streamChat({sessionId:id, sdkSessionId:'original', workingDirectory:home, prompt:'test'}).getReader().read();
  assert.equal(opts.model, 'test-b');
  assert.equal(opts.modelReasoningEffort, 'high');
  assert.equal(opts.skipGitRepoCheck, true);
  await run('/new');
  assert.match(await run('/status'), /test-a[\s\S]*medium/);
  await run('/bind ' + id);
  assert.match(await run('/status'), /test-b[\s\S]*high/);
  await run('/model default');
  await run('/effort default');
  assert.deepEqual(llm.sessionControls!.threadOptions(id), { model: 'test-a', effort: 'medium' });
  assert.match(await run('/status'), /test-a[\s\S]*medium/);
});

it('reloads defaults on resume without a reset and preserves independent overrides', async () => {
  const store = new JsonFileStore(new Map());
  const llm = new CodexProvider(new PendingPermissions(), store);
  const controls = llm.sessionControls!;
  const session = store.createSession('test', 'old-model', undefined, home, 'code');
  const binding = store.upsertChannelBinding({
    channelType:'feishu', chatId:'inherited', workingDirectory:home,
    model:'old-model', codepilotSessionId:session.id, sdkSessionId:'existing',
  });
  const file = path.join(home, 'config.toml');
  const original = fs.readFileSync(file, 'utf8');
  const requests: unknown[] = [];
  (llm as any).sdk = {};
  (llm as any).codex = {
    resumeThread: (id: string, options: any) => {
      requests.push([id, options.model, options.modelReasoningEffort]);
      return { runStreamed: () => ({events: []}) };
    },
  };
  async function turn() {
    await llm.streamChat({sessionId:session.id, sdkSessionId:'existing', model:binding.model, prompt:'test'}).getReader().read();
  }
  try {
    await turn();
    fs.writeFileSync(file, 'model = "test-b"\nmodel_reasoning_effort = "high"\n');
    await turn();
    assert.deepEqual(controls.describe(binding), {model:'test-b（默认）', effort:'high（默认）'});
    assert.deepEqual(store.getCodexOverrides(session.id), {});
    controls.command(binding, '/model', 'test-a');
    fs.writeFileSync(file, 'model = "test-b"\nmodel_reasoning_effort = "medium"\n');
    await turn();
    assert.deepEqual(controls.describe(binding), {model:'test-a', effort:'medium（默认）'});
    controls.command(binding, '/effort', 'high');
    controls.command(binding, '/model', 'default');
    await turn();
    assert.deepEqual(controls.describe(binding), {model:'test-b（默认）', effort:'high'});
    controls.command(binding, '/effort', 'default');
    await turn();
    assert.deepEqual(store.getCodexOverrides(session.id), {});
    store.setCodexOverrides(session.id, {model:'default', effort:'default'});
    fs.writeFileSync(file, original);
    await turn();
    assert.deepEqual(requests, [
      ['existing','test-a','medium'], ['existing','test-b','high'],
      ['existing','test-a','medium'], ['existing','test-b','high'],
      ['existing','test-b','medium'], ['existing','test-a','medium'],
    ]);
  } finally {
    fs.writeFileSync(file, original);
  }
});
