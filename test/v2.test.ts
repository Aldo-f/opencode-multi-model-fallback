import { describe, expect, test, mock } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.RATE_LIMIT_FALLBACK_LOCK_DIR = mkdtempSync(join(tmpdir(), 'fallback-locks-'));
import { setupV2 } from '../src/v2';
import { DEFAULT_PATTERNS, type RateLimitFallbackConfig } from '../src/config';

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

// Minimal v2 ctx: an event queue the test can push into, plus session mocks.
function mockCtx() {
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
    Promise.resolve([
      { type: 'user', text: 'first question' },
      { type: 'assistant', text: 'answer' },
      { type: 'user', parts: [{ type: 'text', text: 'hello fallback' }] },
    ] as any)
  );
  const prompt = mock(() => Promise.resolve({} as any));

  return {
    ctx: { event: { subscribe }, session: { switchModel, context, prompt } } as any,
    push(event: any) {
      queue.push(event);
      wake?.();
    },
    switchModel,
    context,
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

describe('setupV2', () => {
  test('free-limit execution failure switches model and replays last user message', async () => {
    const m = mockCtx();
    const cleanup = await setupV2(m.ctx, testConfig());

    m.push(failed('sess-v2-1', 'Free usage limit reached'));
    await tick();

    expect(m.switchModel).toHaveBeenCalledWith({
      sessionID: 'sess-v2-1',
      model: { providerID: 'opencode', id: 'hy4-flash-free' },
    });
    expect(m.prompt).toHaveBeenCalledWith({ sessionID: 'sess-v2-1', text: 'hello fallback' });
    cleanup();
  });

  test('unrelated execution failure does not trigger fallback', async () => {
    const m = mockCtx();
    const cleanup = await setupV2(m.ctx, testConfig());

    m.push(failed('sess-v2-2', 'invalid tool call'));
    await tick();

    expect(m.switchModel).not.toHaveBeenCalled();
    expect(m.prompt).not.toHaveBeenCalled();
    cleanup();
  });

  test('repeated failures walk the chain, success resets it', async () => {
    const m = mockCtx();
    const cleanup = await setupV2(m.ctx, testConfig());

    m.push(failed('sess-v2-3', 'Free usage limit reached'));
    await tick();
    m.push(failed('sess-v2-3', 'Free usage limit reached'));
    await tick();
    expect(m.switchModel.mock.calls[1][0].model).toEqual({
      providerID: 'openrouter',
      id: 'free',
    });

    m.push({ type: 'session.execution.succeeded', data: { sessionID: 'sess-v2-3' } });
    await tick();
    m.push(failed('sess-v2-3', 'Free usage limit reached'));
    await tick();
    expect(m.switchModel.mock.calls[2][0].model).toEqual({
      providerID: 'opencode',
      id: 'hy4-flash-free',
    });
    cleanup();
  });

  test('fallbackOnAllErrors triggers on any execution failure', async () => {
    const m = mockCtx();
    const cleanup = await setupV2(m.ctx, testConfig({ fallbackOnAllErrors: true }));

    m.push(failed('sess-v2-4', 'something else entirely'));
    await tick();

    expect(m.switchModel).toHaveBeenCalledTimes(1);
    cleanup();
  });
});

describe('setupV2 duplicate instances', () => {
  test('two instances react only once to the same failure', async () => {
    const a = mockCtx();
    const b = mockCtx();
    const cleanupA = await setupV2(a.ctx, testConfig());
    const cleanupB = await setupV2(b.ctx, testConfig());

    a.push(failed('sess-v2-dup', 'Free usage limit reached'));
    b.push(failed('sess-v2-dup', 'Free usage limit reached'));
    await tick();

    const switches = a.switchModel.mock.calls.length + b.switchModel.mock.calls.length;
    const prompts = a.prompt.mock.calls.length + b.prompt.mock.calls.length;
    expect(switches).toBe(1);
    expect(prompts).toBe(1);
    cleanupA();
    cleanupB();
  });
});
