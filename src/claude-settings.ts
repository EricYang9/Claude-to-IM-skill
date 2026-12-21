import { sessionHelp } from './session-help.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { SessionControls } from 'claude-to-im/src/lib/bridge/host.js';
import type { ChannelBinding } from 'claude-to-im/src/lib/bridge/types.js';
import type { JsonFileStore } from './store.js';

export type ClaudeOverrides = { model?: string; effort?: string };
type Model = { value: string; supportsEffort?: boolean; supportedEffortLevels?: string[] };
const levels = ['low', 'medium', 'high', 'xhigh', 'max'];

function userDefaults(env: Record<string, string>): ClaudeOverrides {
  let settings: { effortLevel?: string } = {};
  try {
    const dir = env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude');
    settings = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  } catch { /* No user settings. */ }
  return {
    model: env.CTI_DEFAULT_MODEL || env.ANTHROPIC_MODEL,
    effort: env.CLAUDE_CODE_EFFORT_LEVEL || settings.effortLevel,
  };
}

export class ClaudeSettings implements SessionControls {
  private models = new Map<string, string[]>();
  readonly help: string[];

  constructor(private store: JsonFileStore, catalog: Model[], private defaults: ClaudeOverrides) {
    for (const m of catalog) {
      if (!/^[a-z0-9][a-z0-9._-]*$/i.test(m.value)) continue;
      this.models.set(m.value, m.supportsEffort === false ? []
        : levels.filter(level => m.supportedEffortLevels?.includes(level)));
    }
    const example = this.models.has('sonnet') ? 'sonnet' : this.choices()[0];
    this.help = sessionHelp(example);
  }

  static async discover(store: JsonFileStore, cli: string, env: Record<string, string>) {
    let models: Model[] = [];
    let probe: ReturnType<typeof query> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Initialize the installed CLI without sending a prompt or saving a session.
      probe = query({ prompt: (async function* () {})(), options: {
        pathToClaudeCodeExecutable: cli, env, persistSession: false,
      } });
      models = await Promise.race([probe.supportedModels(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('model discovery timeout')), 4000);
      })]);
    } catch {
      console.warn('[claude-settings] CLI model list unavailable. Using standard aliases.');
      models = ['default', 'opus', 'sonnet', 'haiku'].map(value => ({
        value, supportedEffortLevels: ['low', 'medium', 'high'],
      }));
    } finally {
      clearTimeout(timer);
      probe?.close();
    }
    return new ClaudeSettings(store, models, userDefaults(env));
  }

  private choices() {
    return [...this.models.keys()].filter(name => name !== 'default');
  }

  private efforts(model?: string) {
    const selected = model && model !== 'default' ? model : this.defaults.model || 'default';
    return this.models.get(selected) ?? this.models.get('default') ?? [];
  }

  describe(binding: ChannelBinding) {
    const saved = this.store.getClaudeOverrides(binding.codepilotSessionId);
    const last = this.store.getSession(binding.codepilotSessionId)?.model;
    const fallback = this.defaults.model ? this.defaults.model + '（默认）' : 'Claude 默认';
    const model = saved.model === 'default' ? fallback : saved.model ||
      (!this.defaults.model && last?.startsWith('claude-') ? last + '（上次使用）' : fallback);
    return {
      model,
      effort: saved.effort || (this.defaults.effort ? this.defaults.effort + '（默认）' : 'Claude 默认'),
    };
  }

  options(id: string) {
    const saved = this.store.getClaudeOverrides(id);
    // On resume, omitting --model carries over the prior selection.
    return saved.model === 'default'
      ? { ...saved, model: this.defaults.model || 'default' }
      : saved;
  }

  command(binding: ChannelBinding, cmd: '/model' | '/effort', args: string): string {
    const id = binding.codepilotSessionId;
    const next = { ...this.store.getClaudeOverrides(id) };
    const key = cmd === '/model' ? 'model' : 'effort';
    const label = key === 'model' ? '模型' : '思考强度';
    const choices = key === 'model' ? this.choices() : this.efforts(next.model);
    const list = choices.join('、') || '暂无可选项';
    const value = args.trim();
    if (!value) return [
      `当前${label}：${this.describe(binding)[key]}`, `可选：${list}`,
      ...(choices.length ? [`切换：${cmd} ${choices[0]}`] : []), `恢复默认：${cmd} default`,
    ].join('\n');
    if (value === 'default' && key === 'model') next.model = 'default';
    else if (value === 'default') delete next[key];
    else if (choices.includes(value)) next[key] = value;
    else return `不支持该${label}。可选：${list}。恢复默认：${cmd} default`;
    if (next.effort && !this.efforts(next.model).includes(next.effort)) {
      return '目标模型不支持当前思考强度，请先发送 /effort default。';
    }
    try {
      this.store.setClaudeOverrides(id, next);
    } catch {
      return '保存失败，原设置已保留。';
    }
    return `本会话${label}：${this.describe(binding)[key]}，从下一条消息生效。`;
  }
}
