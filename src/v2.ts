import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, parseModel, validateConfig, type RateLimitFallbackConfig } from './config';
import { createLogger } from './log';

// Minimal OpenCode v2 adapter.
//
// OpenCode v2 loads the default export's `id` + `setup` and ignores the
// legacy v1 `server()` hook, so the fallback logic has to run from setup:
// subscribe to the v2 event stream, pattern-match execution failures
// (v2 has no session.error / session.status retry events), switch the
// session model, and replay the last user message. V2 exposes no revert,
// so the replayed prompt is appended to the session history.

interface V2Event {
  type: string;
  data?: {
    sessionID?: string;
    error?: { type?: string; message?: string; data?: { message?: string } };
    message?: string;
  };
}

interface V2Context {
  event: {
    subscribe(_options?: { types?: string[]; signal?: AbortSignal }): AsyncIterable<V2Event>;
  };
  session: {
    switchModel(_input: {
      sessionID: string;
      model: { providerID: string; id: string };
    }): Promise<void>;
    context(_input: { sessionID: string }): Promise<readonly unknown[]>;
    prompt(_input: { sessionID: string; text: string }): Promise<unknown>;
  };
}

interface SessionState {
  index: number;
  retries: number;
  inflight: boolean;
}

// OpenCode v2 may instantiate the plugin several times (observed 6-7x on
// v2.6.7, as separate module copies), and every instance receives the same
// failure event. Shared in-process state dedupes instances in one module
// copy; a per-session+step lock file dedupes across copies/processes.
const sessions = new Map<string, SessionState>();

function lockDir(): string {
  if (process.env.RATE_LIMIT_FALLBACK_LOCK_DIR) {
    return process.env.RATE_LIMIT_FALLBACK_LOCK_DIR;
  }
  const dataHome = process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share');
  return join(dataHome, 'opencode', 'rate-limit-fallback-locks');
}

// Atomically claim one fallback step for a session. Returns false when
// another instance already claimed this step recently.
function claimStep(sessionID: string, index: number): boolean {
  try {
    const dir = lockDir();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${sessionID}-${index}.lock`);
    try {
      writeFileSync(file, String(Date.now()), { flag: 'wx' });
      return true;
    } catch {
      const ageMs = Date.now() - statSync(file).mtimeMs;
      if (ageMs < 120_000) return false;
      writeFileSync(file, String(Date.now()));
      return true;
    }
  } catch {
    // If locking is unavailable, fall back to in-process dedupe only.
    return true;
  }
}

function clearStepLocks(sessionID: string): void {
  try {
    const dir = lockDir();
    for (const name of readdirSync(dir)) {
      if (name.startsWith(`${sessionID}-`)) rmSync(join(dir, name), { force: true });
    }
  } catch {}
}

function isRateLimitMessage(message: string, patterns: string[]): boolean {
  const lower = message.toLowerCase();
  return patterns.some((pattern) => lower.includes(pattern.toLowerCase()));
}

function errorMessage(event: V2Event): string {
  return (
    event.data?.error?.message ??
    event.data?.error?.data?.message ??
    event.data?.message ??
    event.data?.error?.type ??
    ''
  );
}

// V2 history messages carry `type` ('user' | 'assistant' | ...) and text in
// one of a few shapes depending on version; extract defensively.
function userMessageText(message: unknown): string | null {
  if (typeof message !== 'object' || message === null) return null;
  const m = message as Record<string, unknown>;
  const role = m.type ?? m.role ?? (m.info as Record<string, unknown> | undefined)?.role;
  if (role !== 'user') return null;
  if (typeof m.text === 'string' && m.text.length > 0) return m.text;
  const parts = (m.parts ?? m.content) as unknown;
  if (Array.isArray(parts)) {
    const texts = parts
      .map((p) => {
        if (typeof p === 'string') return p;
        if (typeof p === 'object' && p !== null) {
          const part = p as Record<string, unknown>;
          if ((part.type === 'text' || part.type === undefined) && typeof part.text === 'string') {
            return part.text;
          }
        }
        return '';
      })
      .filter((t) => t.length > 0);
    if (texts.length > 0) return texts.join('\n');
  }
  return null;
}

export async function setupV2(
  ctx: V2Context,
  configOverride?: RateLimitFallbackConfig
): Promise<() => void> {
  const config = validateConfig(configOverride ?? loadConfig());
  const logger = createLogger(config.logging);
  const fallbackModels = config.fallbackModels.map(parseModel);

  await logger.info('Plugin initialized', {
    enabled: config.enabled,
    fallbackModels: config.fallbackModels,
    patterns: config.patterns,
    fallbackOnAllErrors: config.fallbackOnAllErrors,
    maxRetries: config.maxRetries,
    runtime: 'v2',
  });

  if (!config.enabled) {
    await logger.info('Plugin disabled via config');
    return () => {};
  }

  const controller = new AbortController();

  async function processFallback(sessionID: string, message: string): Promise<void> {
    const existing = sessions.get(sessionID);
    if (existing?.inflight) {
      await logger.info('Fallback already in progress, ignoring failure', { sessionID });
      return;
    }
    if ((existing?.retries ?? 0) >= config.maxRetries) {
      await logger.info('Max retries exceeded, no more fallbacks allowed', { sessionID });
      return;
    }
    const nextIndex = (existing?.index ?? -1) + 1;
    if (nextIndex >= fallbackModels.length) {
      await logger.info('All fallback models exhausted, no more models to try', { sessionID });
      return;
    }

    if (!claimStep(sessionID, nextIndex)) {
      // Another plugin instance is handling this step; mirror its state
      // so the next failure advances from the right index.
      sessions.set(sessionID, {
        index: nextIndex,
        retries: (existing?.retries ?? 0) + 1,
        inflight: false,
      });
      await logger.info('Fallback step claimed by another instance, skipping', {
        sessionID,
        index: nextIndex,
      });
      return;
    }

    const model = fallbackModels[nextIndex];
    const state: SessionState = {
      index: existing?.index ?? -1,
      retries: existing?.retries ?? 0,
      inflight: true,
    };
    sessions.set(sessionID, state);

    const fromLabel = state.index < 0 ? '?' : String(config.fallbackModels[state.index]);
    await logger.info(
      `Rate limit hit: ${fromLabel} → ${String(config.fallbackModels[nextIndex])}`,
      { sessionID, reason: message.split('\n')[0].substring(0, 80) }
    );

    try {
      const messages = await ctx.session.context({ sessionID });
      let text: string | null = null;
      for (let i = messages.length - 1; i >= 0; i--) {
        text = userMessageText(messages[i]);
        if (text) break;
      }
      if (!text) {
        await logger.error('No user message text found in session', { sessionID });
        return;
      }

      await ctx.session.switchModel({
        sessionID,
        model: { providerID: model.providerID, id: model.modelID },
      });
      await ctx.session.prompt({ sessionID, text });

      state.index = nextIndex;
      await logger.info('Fallback prompt sent successfully', { sessionID, index: nextIndex });
    } catch (err) {
      await logger.error('Failed to send fallback prompt', {
        sessionID,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      state.retries += 1;
      state.inflight = false;
    }
  }

  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({
        types: ['session.execution.failed', 'session.execution.succeeded', 'session.deleted'],
        signal: controller.signal,
      })) {
        const sessionID = event.data?.sessionID;
        if (!sessionID) continue;
        if (event.type === 'session.deleted') {
          sessions.delete(sessionID);
          clearStepLocks(sessionID);
          continue;
        }
        if (event.type === 'session.execution.succeeded') {
          // A clean turn ends the fallback sequence; the next failure
          // starts again at the top of the chain.
          sessions.delete(sessionID);
          clearStepLocks(sessionID);
          continue;
        }
        if (event.type !== 'session.execution.failed') continue;
        const message = errorMessage(event);
        if (!config.fallbackOnAllErrors && !isRateLimitMessage(message, config.patterns)) {
          continue;
        }
        await processFallback(sessionID, message || 'Unknown error');
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        await logger.error('Event subscription ended', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  })();

  return () => controller.abort();
}
