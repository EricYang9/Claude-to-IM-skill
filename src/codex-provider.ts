/**
 * Codex Provider — LLMProvider implementation backed by @openai/codex-sdk.
 *
 * Maps Codex SDK thread events to the SSE stream format consumed by
 * the bridge conversation engine, making Codex a drop-in alternative
 * to the Claude Code SDK backend.
 *
 * Requires `@openai/codex-sdk` to be installed (optionalDependency).
 * The provider lazily imports the SDK at first use and throws a clear
 * error if it is not available.
 */

import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { readDaemonThread, sharedThread, useDaemon } from './codex-daemon.js';
import path from 'node:path';

import type { LLMProvider, StreamChatParams } from 'claude-to-im/src/lib/bridge/host.js';
import type { PendingPermissions } from './permission-gateway.js';
import type { JsonFileStore } from './store.js';
import { CodexSettings, forwardedModel } from './codex-settings.js';
import { allowNonGitDirectory } from './codex-config.js';
import { sseEvent } from './sse-utils.js';

/** MIME → file extension for temp image files. */
const MIME_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

// All SDK types kept as `any` because @openai/codex-sdk is optional.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type CodexModule = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type CodexInstance = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ThreadInstance = any;

/**
 * Map bridge permission modes to Codex approval policies.
 * - 'acceptEdits' (code mode) → 'on-failure' (auto-approve most things)
 * - 'plan' → 'on-request' (ask before executing)
 * - 'default' (ask mode) → 'on-request'
 */
function toApprovalPolicy(permissionMode?: string): string {
  switch (permissionMode) {
    case 'acceptEdits': return 'on-failure';
    case 'plan': return 'on-request';
    case 'default': return 'on-request';
    default: return 'on-request';
  }
}

function shouldEnableCodexNetworkAccess(): boolean {
  return process.env.CTI_CODEX_NETWORK_ACCESS !== 'false';
}

export class CodexProvider implements LLMProvider {
  private sdk: CodexModule | null = null;
  private codex: CodexInstance | null = null;

  /** Maps session IDs to Codex thread IDs for resume. */
  private threadIds = new Map<string, string>();

  readonly sessionControls?: CodexSettings;

  constructor(private pendingPerms: PendingPermissions, store?: JsonFileStore) {
    if (store) this.sessionControls = new CodexSettings(store);
  }

  /**
   * Lazily load the Codex SDK. Throws a clear error if not installed.
   */
  private async ensureSDK(): Promise<{ sdk: CodexModule; codex: CodexInstance }> {
    if (this.sdk && this.codex) {
      return { sdk: this.sdk, codex: this.codex };
    }

    if (!this.sdk) {
      try {
        this.sdk = await (Function('return import("@openai/codex-sdk")')() as Promise<CodexModule>);
      } catch {
        throw new Error(
          '[CodexProvider] @openai/codex-sdk is not installed. ' +
          'Install it with: npm install @openai/codex-sdk'
        );
      }
    }

    // Resolve API key: CTI_CODEX_API_KEY > CODEX_API_KEY > OPENAI_API_KEY > (login auth)
    const apiKey = process.env.CTI_CODEX_API_KEY
      || process.env.CODEX_API_KEY
      || process.env.OPENAI_API_KEY
      || undefined;
    const baseUrl = process.env.CTI_CODEX_BASE_URL || undefined;
    const networkAccess = shouldEnableCodexNetworkAccess();

    const CodexClass = this.sdk.Codex;
    this.codex = new CodexClass({
      codexPathOverride: process.env.CTI_CODEX_CLI_PATH || undefined,
      ...(apiKey ? { apiKey } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(networkAccess ? {
        config: {
          sandbox_workspace_write: { network_access: true },
        },
      } : {}),
    });

    return { sdk: this.sdk, codex: this.codex };
  }

  streamChat(params: StreamChatParams): ReadableStream<string> {
    const self = this;

    return new ReadableStream<string>({
      start(controller) {
        (async () => {
          const tempFiles: string[] = [];
          try {
            const { codex } = await self.ensureSDK();

            // Resolve or create thread
            const inMemoryThreadId = self.threadIds.get(params.sessionId);
            const savedThreadId = inMemoryThreadId || params.sdkSessionId || undefined;

            const approvalPolicy = toApprovalPolicy(params.permissionMode);
            const overrides = self.sessionControls?.threadOptions(params.sessionId, params.model);
            const model = overrides?.model || forwardedModel(params.model);

            const threadOptions: Record<string, unknown> = {
              ...(model ? { model } : {}),
              ...(overrides?.effort ? { modelReasoningEffort: overrides.effort } : {}),
              ...(params.workingDirectory ? { workingDirectory: params.workingDirectory } : {}),
              ...(allowNonGitDirectory(params.workingDirectory) ? { skipGitRepoCheck: true } : {}),
              approvalPolicy,
            };

            // Build input: Codex SDK UserInput supports { type: "text" } and
            // { type: "local_image", path: string }. We write base64 data to
            // temp files so the SDK can read them as local images.
            const imageFiles = params.files?.filter(
              f => f.type.startsWith('image/')
            ) ?? [];

            let input: string | Array<Record<string, string>>;
            if (imageFiles.length > 0) {
              const parts: Array<Record<string, string>> = [
                { type: 'text', text: params.prompt },
              ];
              for (const file of imageFiles) {
                const ext = MIME_EXT[file.type] || '.png';
                const tmpPath = path.join(os.tmpdir(), `cti-img-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`);
                fs.writeFileSync(tmpPath, Buffer.from(file.data, 'base64'));
                tempFiles.push(tmpPath);
                parts.push({ type: 'local_image', path: tmpPath });
              }
              input = parts;
            } else {
              input = params.prompt;
            }

            let thread: ThreadInstance;
            if (sharedThread(savedThreadId) &&
                useDaemon(await readDaemonThread(savedThreadId), params.workingDirectory)) {
              if (imageFiles.length) throw new Error('共享会话正在其他客户端打开，暂不支持图片。');
              if (!process.env.CTI_CODEX_CLI_PATH) throw new Error('共享会话需要配置 CTI_CODEX_CLI_PATH。');
              // The owning server controls workspace, network and approvals.
              const client = new self.sdk.Codex({
                codexPathOverride: fileURLToPath(new URL('../scripts/codex-daemon-resume.sh', import.meta.url)),
              });
              thread = client.resumeThread(savedThreadId, {
                model, modelReasoningEffort: overrides?.effort, skipGitRepoCheck: threadOptions.skipGitRepoCheck,
              });
            } else if (savedThreadId) {
              thread = codex.resumeThread(savedThreadId, threadOptions);
            } else {
              thread = codex.startThread(threadOptions);
            }

            if (params.abortController?.signal.aborted) {
              controller.close();
              return;
            }
            const { events } = await thread.runStreamed(input);

            const startedTools = new Set<string>();
            for await (const event of events) {
              if (params.abortController?.signal.aborted) {
                break;
              }

              switch (event.type) {
                case 'thread.started': {
                  const threadId = event.thread_id as string;
                  self.threadIds.set(params.sessionId, threadId);

                  controller.enqueue(sseEvent('status', {
                    session_id: threadId,
                  }));
                  break;
                }

                case 'item.started': {
                  const item = event.item as Record<string, unknown>;
                  if (typeof item.id === 'string' && !startedTools.has(item.id) &&
                      self.emitToolStart(controller, item, item.id)) {
                    startedTools.add(item.id);
                  }
                  break;
                }

                case 'item.completed': {
                  const item = event.item as Record<string, unknown>;
                  self.handleCompletedItem(controller, item, startedTools.delete(item.id as string));
                  break;
                }

                case 'turn.completed': {
                  const usage = event.usage as Record<string, unknown> | undefined;
                  const threadId = self.threadIds.get(params.sessionId);

                  controller.enqueue(sseEvent('result', {
                    usage: usage ? {
                      input_tokens: usage.input_tokens ?? 0,
                      output_tokens: usage.output_tokens ?? 0,
                      cache_read_input_tokens: usage.cached_input_tokens ?? 0,
                    } : undefined,
                    ...(threadId ? { session_id: threadId } : {}),
                  }));
                  break;
                }

                case 'turn.failed': {
                  const error = (event as { message?: string }).message;
                  controller.enqueue(sseEvent('error', error || 'Turn failed'));
                  break;
                }

                case 'error': {
                  const error = (event as { message?: string }).message;
                  controller.enqueue(sseEvent('error', error || 'Thread error'));
                  break;
                }

                // item.updated, turn.started — no action needed
              }
            }

            controller.close();
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            console.error('[codex-provider] Error:', err instanceof Error ? err.stack || err.message : err);
            try {
              controller.enqueue(sseEvent('error', message));
              controller.close();
            } catch {
              // Controller already closed
            }
          } finally {
            // Clean up temp image files
            for (const tmp of tempFiles) {
              try { fs.unlinkSync(tmp); } catch { /* ignore */ }
            }
          }
        })();
      },
    });
  }

  private emitToolStart(
    controller: ReadableStreamDefaultController<string>,
    item: Record<string, unknown>,
    id: string,
  ): boolean {
    let name: string;
    let input: unknown;
    switch (item.type) {
      case 'command_execution':
        name = 'Bash';
        input = { command: item.command || '' };
        break;
      case 'file_change':
        name = 'Edit';
        input = { files: item.changes || [] };
        break;
      case 'mcp_tool_call':
        name = `mcp__${item.server || ''}__${item.tool || ''}`;
        input = item.arguments;
        break;
      default:
        return false;
    }
    controller.enqueue(sseEvent('tool_use', { id, name, input }));
    return true;
  }

  /**
   * Map a completed Codex item to SSE events.
   */
  private handleCompletedItem(
    controller: ReadableStreamDefaultController<string>,
    item: Record<string, unknown>,
    started = false,
  ): void {
    const itemType = item.type as string;

    switch (itemType) {
      case 'agent_message': {
        const text = (item.text as string) || '';
        if (text) {
          controller.enqueue(sseEvent('text', text));
        }
        break;
      }

      case 'command_execution': {
        const toolId = (item.id as string) || `tool-${Date.now()}`;
        const output = item.aggregated_output as string || '';
        const exitCode = item.exit_code as number | undefined;
        const isError = item.status === 'failed' || (exitCode != null && exitCode !== 0);

        if (!started) this.emitToolStart(controller, item, toolId);

        const resultContent = output || (isError ? `Exit code: ${exitCode}` : 'Done');
        controller.enqueue(sseEvent('tool_result', {
          tool_use_id: toolId,
          content: resultContent,
          is_error: isError,
          exit_code: exitCode,
        }));
        break;
      }

      case 'file_change': {
        const toolId = (item.id as string) || `tool-${Date.now()}`;
        const changes = item.changes as Array<{ path: string; kind: string }> || [];
        const summary = changes.map(c => `${c.kind}: ${c.path}`).join('\n');

        if (!started) this.emitToolStart(controller, item, toolId);

        controller.enqueue(sseEvent('tool_result', {
          tool_use_id: toolId,
          content: summary || 'File changes applied',
          is_error: item.status === 'failed',
        }));
        break;
      }

      case 'mcp_tool_call': {
        const toolId = (item.id as string) || `tool-${Date.now()}`;
        const result = item.result as { content?: unknown; structured_content?: unknown } | undefined;
        const error = item.error as { message?: string } | undefined;

        const resultContent = result?.content ?? result?.structured_content;
        const resultText = typeof resultContent === 'string' ? resultContent : (resultContent ? JSON.stringify(resultContent) : undefined);

        if (!started) this.emitToolStart(controller, item, toolId);

        controller.enqueue(sseEvent('tool_result', {
          tool_use_id: toolId,
          content: error?.message || resultText || 'Done',
          is_error: !!error || item.status === 'failed',
        }));
        break;
      }

      case 'reasoning': {
        // Reasoning is internal; emit as status
        const text = (item.text as string) || '';
        if (text) {
          controller.enqueue(sseEvent('status', { reasoning: text }));
        }
        break;
      }
    }
  }
}
