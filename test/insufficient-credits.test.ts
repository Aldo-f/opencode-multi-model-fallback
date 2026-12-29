import { describe, expect, test, mock } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.RATE_LIMIT_FALLBACK_LOCK_DIR = mkdtempSync(join(tmpdir(), 'fallback-locks-'));
import { createPlugin } from '../src/plugin';
import { setupV2 } from '../src/v2';
import { DEFAULT_PATTERNS, type RateLimitFallbackConfig } from '../src/config';

const INSUFFICIENT_CREDITS =
  'Insufficient credits. Add more using https://openrouter.ai/settings/credits';

function testConfig(overrides?: Partial<RateLimitFallbackConfig>): RateLimitFallbackConfig {
  return {
    enabled: true,
    fallbackModels: ['opencode/hy4-flash-free', 'openrouter/free'],
    patterns: [...DEFAULT_PATTERNS],
    logging: false,
    maxRetries: 3,
    ...overrides,
  };
}

// --- v1 session.error path ---

function mockV1Client() {
  const abort = mock(() => Promise.resolve({} as any));
  const messages = mock(() =>
    Promise.resolve({
      data: [
        {
          info: { id: 'msg1', role: 'user', sessionID: 'sess-1' },
          parts: [{ id: 'p1', type: 'text', text: 'hello' }],
        },
      ],
    } as any)
  );
  const revert = mock(() => Promise.resolve({ data: { revert: true } } as any));
  const prompt = mock(() => Promise.resolve({} as any));
  const showToast = mock(() => Promise.resolve({} as any));
  return {
    session: { abort, messages, revert, prompt },
    tui: { showToast },
    app: { log: mock(() => Promise.resolve()) },
  } as any;
}

function mockV1Context(client: any) {
  return {
    client,
    project: {} as any,
    directory: '/tmp',
    worktree: '/tmp',
    serverUrl: new URL('http://localhost:4096'),
    $: {} as any,
  };
}

type V1Hooks = Awaited<ReturnType<typeof createPlugin>>;

function fireSessionError(hooks: V1Hooks, sessionID: string, message: string): Promise<void> {
  return hooks.event!({
    event: {
      type: 'session.error',
      properties: { sessionID, error: { message } },
    } as any,
  });
}

describe('insufficient credits pattern', () => {
  test('DEFAULT_PATTERNS includes insufficient credits with 17 entries', () => {
    expect(DEFAULT_PATTERNS).toContain('insufficient credits');
    expect(DEFAULT_PATTERNS.length).toBe(17);
  });

  test('session.error "Insufficient credits..." triggers fallback', async () => {
    const client = mockV1Client();
    const hooks = await createPlugin(mockV1Context(client), testConfig());

    await fireSessionError(hooks, 'sess-credits', INSUFFICIENT_CREDITS);

    expect(client.session.abort).toHaveBeenCalledWith({ path: { id: 'sess-credits' } });
    expect(client.session.prompt).toHaveBeenCalledTimes(1);
    expect(client.session.prompt.mock.calls[0][0].body.model).toEqual({
      providerID: 'opencode',
      modelID: 'hy4-flash-free',
    });
  });

  test('unrelated session.error does not trigger fallback', async () => {
    const client = mockV1Client();
    const hooks = await createPlugin(mockV1Context(client), testConfig());

    await fireSessionError(hooks, 'sess-unrelated', 'invalid request: unknown parameter');

    expect(client.session.abort).not.toHaveBeenCalled();
    expect(client.session.prompt).not.toHaveBeenCalled();
  });
});

// --- v2 session.execution.failed path ---

function mockV2Ctx() {
  const queue: any[] = [];
  let wake: (() => void) | null = null;
  let done = false;

  const subscribe = (options?: { signal?: AbortSignal }) => {
    options?.signal?.addEventListener('abort', () => {
      done = true;
      wake?.();
    });
    return (async function* () {
      while (!done) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          continue;
        }
        yield queue.shift();
      }
    })();
  };

  const switchModel = mock(() => Promise.resolve());
  const context = mock(() =>
    Promise.resolve([{ type: 'user', text: 'hello fallback' }] as any)
  );
  const prompt = mock(() => Promise.resolve({} as any));

  return {
    ctx: { event: { subscribe }, session: { switchModel, context, prompt } } as any,
    push(event: any) {
      queue.push(event);
      wake?.();
    },
    switchModel,
    prompt,
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

function failed(sessionID: string, message: string) {
  return {
    type: 'session.execution.failed',
    data: { sessionID, error: { type: 'provider.rateLimit', message } },
  };
}

describe('insufficient credits execution.failed (v2)', () => {
  test('session.execution.failed "Insufficient credits..." triggers fallback', async () => {
    const m = mockV2Ctx();
    const cleanup = await setupV2(m.ctx, testConfig());

    m.push(failed('sess-v2-credits', INSUFFICIENT_CREDITS));
    await tick();

    expect(m.switchModel).toHaveBeenCalledWith({
      sessionID: 'sess-v2-credits',
      model: { providerID: 'opencode', id: 'hy4-flash-free' },
    });
    expect(m.prompt).toHaveBeenCalledWith({ sessionID: 'sess-v2-credits', text: 'hello fallback' });
    cleanup();
  });

  test('unrelated execution.failed does not trigger fallback', async () => {
    const m = mockV2Ctx();
    const cleanup = await setupV2(m.ctx, testConfig());

    m.push(failed('sess-v2-unrelated', 'invalid request: unknown parameter'));
    await tick();

    expect(m.switchModel).not.toHaveBeenCalled();
    expect(m.prompt).not.toHaveBeenCalled();
    cleanup();
  });
});
