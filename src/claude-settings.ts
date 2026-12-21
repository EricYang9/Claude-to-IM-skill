import { sessionHelp } from './session-help.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { SessionControls } from 'claude-to-im/src/lib/bridge/host.js';
import type { ChannelBinding } from 'claude-to-im/src/lib/bridge/types.js';
import type { JsonFileStore } from './store.js';

export type ClaudeOverrides = { model?: string; effort?: string };
type Model = { value: string; resolvedModel?: string; supportsEffort?: boolean; supportedEffortLevels?: string[] };
const levels = ['low', 'medium', 'high', 'xhigh', 'max'];

type Defaults = ClaudeOverrides & {
  effortLevel?: string;
  modelSettings?: Record<string, { effortLevel?: string }>;
};

export function userDefaults(env: Record<string, string>): () => Defaults {
  const dir = env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude');
  const model = env.CTI_DEFAULT_MODEL || env.ANTHROPIC_MODEL;
  const effort = env.CLAUDE_CODE_EFFORT_LEVEL;
  // Re-read on each command and turn, including a resumed chat after a CLI settings change.
  return () => {
    let settings: Defaults = {};
    try {
      settings = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')) ?? {};
    } catch { /* No readable user settings. */ }
    return {
      model: model || (typeof settings.model === 'string' ? settings.model : undefined),
      effort, effortLevel: settings.effortLevel, modelSettings: settings.modelSettings,
    };
  };
}

// Current generations ignore user-level effortLevel. Only use it for known older models.
function legacyEffort(model: string, settings: Defaults) {
  const match = /^claude-(opus|sonnet|haiku|fable)-(\d+)-(\d+)/.exec(model);
  if (!match) return undefined;
  const [, family, major, minor] = match;
  return +major < 5 || (+major === 5 && +minor < (family === 'fable' ? 2 : 5))
    ? settings.effortLevel : undefined;
}

export class ClaudeSettings implements SessionControls {
  private models = new Map<string, string[]>();
  private resolved = new Map<string, string>();
  readonly help: string[];

  constructor(private store: JsonFileStore, catalog: Model[], private defaults: Defaults | (() => Defaults)) {
    for (const m of catalog) {
      if (!/^[a-z0-9][a-z0-9._-]*$/i.test(m.value)) continue;
      if (m.resolvedModel) this.resolved.set(m.value, m.resolvedModel);
      this.models.set(m.value, m.supportsEffort === false ? []
        : levels.filter(level => m.supportedEffortLevels?.includes(level)));
    }
    // Some accounts list only versioned IDs for a family. Prefer an explicit
    // CLI alias when present, otherwise match its newest advertised release.
    for (const family of ['fable', 'opus', 'sonnet', 'haiku']) {
      if (this.resolved.has(family)) continue;
      const latest = [...this.models.keys()]
        .filter(id => id.startsWith('claude-' + family + '-') && /^claude-\w+-\d+(?:-\d{1,2})?$/.test(id))
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
      if (latest) {
        this.resolved.set(family, latest);
        this.models.set(family, this.models.get(latest)!);
      }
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

  private resolve(saved: ClaudeOverrides) {
    const defaults = typeof this.defaults === 'function' ? this.defaults() : this.defaults;
    const explicit = !!saved.model && saved.model !== 'default';
    const model = explicit ? saved.model : defaults.model || (saved.model === 'default' ? 'default' : undefined);
    const key = model || 'default';
    const full = (this.resolved.get(key) || key).replace(/\[1m\]$/i, '');
    const alias = [...this.resolved].find(([name, id]) => name !== 'default' && id === full)?.[0];
    const supported = this.models.get(key) ?? this.models.get(full)
      ?? (alias ? this.models.get(alias) : undefined) ?? this.models.get('default') ?? [];
    const inherited = defaults.modelSettings?.[full]?.effortLevel ?? legacyEffort(full, defaults);
    const forced = defaults.effort;
    const requested = forced || saved.effort || (inherited !== 'max' ? inherited : undefined);
    const effort = requested && levels.includes(requested)
      ? levels.slice(0, levels.indexOf(requested) + 1).reverse().find(level => supported.includes(level))
      : undefined;
    return { model, full, supported, effort, explicit, forced };
  }

  describe(binding: ChannelBinding) {
    const saved = this.store.getClaudeOverrides(binding.codepilotSessionId);
    const { model, full, effort, explicit, forced } = this.resolve(saved);
    const last = this.store.getSession(binding.codepilotSessionId)?.model;
    const label = model && model !== 'default' && model !== full ? model + ' · ' + full : full;
    return {
      model: !model && last?.startsWith('claude-') ? last + '（上次使用）'
        : full === 'default' ? 'Claude 默认' : label + (explicit ? '' : '（默认）'),
      effort: effort ? effort + (forced ? '（环境变量）' : saved.effort ? '' : '（默认）') : 'Claude 默认',
    };
  }

  options(id: string): ClaudeOverrides {
    const { model, effort } = this.resolve(this.store.getClaudeOverrides(id));
    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  }

  command(binding: ChannelBinding, cmd: '/model' | '/effort', args: string): string {
    const id = binding.codepilotSessionId;
    const next = { ...this.store.getClaudeOverrides(id) };
    const key = cmd === '/model' ? 'model' : 'effort';
    const label = key === 'model' ? '模型' : '思考强度';
    const choices = key === 'model' ? this.choices() : this.resolve(next).supported;
    const list = choices.join('、') || '暂无可选项';
    const value = args.trim();
    if (!value) return [
      `当前${label}：${this.describe(binding)[key]}`, `可选：${list}`,
      ...(choices.length ? [`切换：${cmd} ${choices[0]}`] : []), `恢复默认：${cmd} default`,
    ].join('\n');
    if (key === 'effort' && value !== 'default' && this.resolve(next).forced) {
      return '思考强度由 CLAUDE_CODE_EFFORT_LEVEL 环境变量指定，无法在会话中覆盖。';
    }
    if (value === 'default' && key === 'model') next.model = 'default';
    else if (value === 'default') delete next[key];
    else if (choices.includes(value)) next[key] = value;
    else return `不支持该${label}。可选：${list}。恢复默认：${cmd} default`;
    if (next.effort && !this.resolve(next).supported.includes(next.effort)) {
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
