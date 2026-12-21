import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'smol-toml';

export function codexHome(): string {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

export function readCodexConfig() {
  try {
    return parse(fs.readFileSync(path.join(codexHome(), 'config.toml'), 'utf8')) as {
      model?: string;
      model_reasoning_effort?: string;
      projects?: Record<string, { trust_level?: string }>;
    };
  } catch {
    return {};
  }
}

// Older SDK binaries require a Git repo even for explicitly trusted workspaces.
export function allowNonGitDirectory(cwd?: string): boolean {
  if (process.env.CTI_CODEX_SKIP_GIT_REPO_CHECK !== undefined) {
    return process.env.CTI_CODEX_SKIP_GIT_REPO_CHECK === 'true';
  }
  if (!cwd || !path.isAbsolute(cwd)) return false;
  try {
    const real = fs.realpathSync(cwd);
    return real === path.resolve(cwd) && readCodexConfig().projects?.[real]?.trust_level === 'trusted';
  } catch {
    return false;
  }
}
