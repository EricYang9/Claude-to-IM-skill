import { sessionHelp } from './session-help.js';
import fs from 'node:fs';
import path from 'node:path';
import type { SessionControls } from 'claude-to-im/src/lib/bridge/host.js';
import type { ChannelBinding } from 'claude-to-im/src/lib/bridge/types.js';
import type { JsonFileStore } from './store.js';
import { codexHome, readCodexConfig } from './codex-config.js';

export type CodexOverrides = { model?: string; effort?: string };
const levels = ['minimal', 'low', 'medium', 'high', 'xhigh'];

function catalog(): Map<string, string[]> {
  const models = new Map<string, string[]>();
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(codexHome(), 'models_cache.json'), 'utf8'));
    for (const m of cache.models) {
      if (m.visibility !== 'list' || !/^[a-z0-9][a-z0-9._-]*$/i.test(m.slug)) continue;
      const allowed = m.supported_reasoning_levels?.map((x: { effort: string }) => x.effort);
      models.set(m.slug, levels.filter(level => allowed?.includes(level)));
    }
  } catch { /* A fresh CLI installation may have no model cache yet. */ }
  return models;
}

export function forwardedModel(model?: string): string | undefined {
  return process.env.CTI_CODEX_PASS_MODEL === 'true' ? model : undefined;
}

export class CodexSettings implements SessionControls {
  constructor(private store: JsonFileStore) {}

  get help() {
    return sessionHelp(catalog().keys().next().value);
  }

  // Resume retains previous turn parameters unless the current defaults are sent explicitly.
  // Treat legacy "default" markers and absent overrides identically, field by field.
  private resolve(saved: CodexOverrides, bridgeModel?: string) {
    const config = readCodexConfig();
    const defaults = {
      model: config.model || forwardedModel(bridgeModel),
      effort: config.model_reasoning_effort,
    };
    const model = saved.model && saved.model !== 'default' ? saved.model : undefined;
    const effort = saved.effort && saved.effort !== 'default' ? saved.effort : undefined;
    return {
      defaults,
      options: { model: model || defaults.model, effort: effort || defaults.effort },
      display: {
        model: model || (defaults.model ? defaults.model + '（默认）' : 'Codex 默认'),
        effort: effort || (defaults.effort ? defaults.effort + '（默认）' : 'Codex 默认'),
      },
    };
  }

  threadOptions(sessionId: string, bridgeModel?: string) {
    return this.resolve(this.store.getCodexOverrides(sessionId), bridgeModel).options;
  }

  describe(binding: ChannelBinding) {
    return this.resolve(this.store.getCodexOverrides(binding.codepilotSessionId), binding.model).display;
  }

  command(binding: ChannelBinding, cmd: '/model' | '/effort', args: string): string {
    const id = binding.codepilotSessionId;
    const saved = this.store.getCodexOverrides(id);
    const models = catalog();
    const field = cmd === '/model' ? 'model' : 'effort';
    const label = field === 'model' ? '模型' : '思考强度';
    const value = args.trim();
    const reset = value === 'default';
    const next = { ...saved };
    if (reset) delete next[field];
    else if (value) next[field] = value;
    const { defaults, options, display } = this.resolve(next, binding.model);
    const allowed = models.get(options.model || '') ?? levels.slice(1);
    const choices = field === 'model'
      ? [...new Set([...models.keys(), ...(defaults.model ? [defaults.model] : [])])]
      : allowed;
    const list = choices.length ? choices.join('、') : '暂无可用列表';
    if (!value) {
      return [`当前${label}：${display[field]}`, `可选：${list}`,
        `切换：${cmd} <${label}>，恢复默认：${cmd} default`].join('\n');
    }
    if (!reset && !choices.includes(value)) return `不支持该${label}。可选：${list}`;
    if (next.effort && next.effort !== 'default' && !allowed.includes(next.effort)) {
      return '该模型不支持当前思考强度，请先发送 /effort default。';
    }
    try {
      this.store.setCodexOverrides(id, next);
    } catch {
      return '保存失败，原设置已保留。请检查会话存储。';
    }
    return `本会话${label}：${display[field]}，从下一条消息生效。`;
  }
}
