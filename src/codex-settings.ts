import { sessionHelp } from './session-help.js';
import fs from 'node:fs';
import path from 'node:path';
import type { SessionControls } from 'claude-to-im/src/lib/bridge/host.js';
import type { ChannelBinding } from 'claude-to-im/src/lib/bridge/types.js';
import type { JsonFileStore } from './store.js';
import { codexHome, readCodexConfig, lastThreadSettings } from './codex-config.js';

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

  // Sending no option on resume preserves the last turn, even after a reset.
  threadOptions(sessionId: string, bridgeModel?: string) {
    const saved = this.store.getCodexOverrides(sessionId);
    const config = saved.model === 'default' || saved.effort === 'default' ? readCodexConfig() : {};
    return {
      model: saved.model === 'default' ? forwardedModel(bridgeModel) || config.model
        : saved.model || forwardedModel(bridgeModel),
      effort: saved.effort === 'default' ? config.model_reasoning_effort : saved.effort,
    };
  }

  describe(binding: ChannelBinding) {
    const config = readCodexConfig();
    const saved = this.store.getCodexOverrides(binding.codepilotSessionId);
    const previous = lastThreadSettings(binding.sdkSessionId);
    const model = forwardedModel(binding.model);
    function display(field: 'model' | 'effort', fallback?: string) {
      if (saved[field] && saved[field] !== 'default') return saved[field];
      if (!saved[field] && previous?.[field] && !(field === 'model' && model)) return previous[field];
      return fallback ? fallback + '（默认）' : 'Codex 默认';
    }
    return {
      model: display('model', model || config.model),
      effort: display('effort', config.model_reasoning_effort),
    };
  }

  command(binding: ChannelBinding, cmd: '/model' | '/effort', args: string): string {
    const id = binding.codepilotSessionId;
    const saved = this.store.getCodexOverrides(id);
    const config = readCodexConfig();
    const defaults = { model: forwardedModel(binding.model) || config.model, effort: config.model_reasoning_effort };
    const models = catalog();
    const field = cmd === '/model' ? 'model' : 'effort';
    const label = field === 'model' ? '模型' : '思考强度';
    const value = args.trim();
    const reset = value === 'default';
    const next = { ...saved };
    if (reset && !defaults[field]) return '未找到对应的 Codex 默认值，请指定具体值。';
    if (value) next[field] = value;
    const model = next.model === 'default' ? defaults.model || ''
      : next.model || forwardedModel(binding.model) || lastThreadSettings(binding.sdkSessionId)?.model || defaults.model || '';
    const allowed = models.get(model) ?? levels.slice(1);
    const choices = field === 'model'
      ? [...new Set([...models.keys(), ...(defaults.model ? [defaults.model] : [])])]
      : allowed;
    const list = choices.length ? choices.join('、') : '暂无可用列表';
    if (!value) {
      return [`当前${label}：${this.describe(binding)[field]}`, `可选：${list}`,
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
    return `本会话${label}：${this.describe(binding)[field]}，从下一条消息生效。`;
  }
}
