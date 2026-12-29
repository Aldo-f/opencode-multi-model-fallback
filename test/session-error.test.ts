import { describe, expect, test, mock } from 'bun:test';
import { createPlugin } from '../src/plugin';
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

function mockClient() {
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

function mockContext(client: any) {
  return {
    client,
    project: {} as any,
    directory: '/tmp',
    worktree: '/tmp',
    serverUrl: new URL('http://localhost:4096'),
    $: {} as any,
  };
}

type Hooks = Awaited<ReturnType<typeof createPlugin>>;

function fireSessionError(hooks: Hooks, sessionID: string, message: string): Promise<void> {
  return hooks.event!({
    event: {
      type: 'session.error',
      properties: { sessionID, error: { message } },
    } as any,
  });
}

describe('session.error pattern matching', () => {
  test('default patterns cover free-limit messages', () => {
    expect(DEFAULT_PATTERNS).toContain('free usage limit');
    expect(DEFAULT_PATTERNS).toContain('used today\'s free messages');
    expect(DEFAULT_PATTERNS).toContain('free limit reached');
    expect(DEFAULT_PATTERNS).toContain('capacity exceeded');
  });

  test('session.error "Free usage limit reached" triggers fallback without fallbackOnAllErrors', async () => {
    const client = mockClient();
    const hooks = await createPlugin(mockContext(client), testConfig());

    await fireSessionError(
      hooks,
      'sess-free-limit',
      'AI.Error: Free usage limit reached. You\'ve used today\'s free messages. They reset at 17:46.'
    );

    expect(client.session.abort).toHaveBeenCalledWith({ path: { id: 'sess-free-limit' } });
    expect(client.session.prompt).toHaveBeenCalledTimes(1);
    expect(client.session.prompt.mock.calls[0][0].body.model).toEqual({
      providerID: 'opencode',
      modelID: 'hy4-flash-free',
    });
  });

  test('session.error with nested data.message matching a pattern triggers fallback', async () => {
    const client = mockClient();
    const hooks = await createPlugin(mockContext(client), testConfig());

    await hooks.event!({
      event: {
        type: 'session.error',
        properties: {
          sessionID: 'sess-nested',
          error: { name: 'APIError', data: { message: 'Free usage limit reached' } },
        },
      } as any,
    });

    expect(client.session.prompt).toHaveBeenCalledTimes(1);
  });

  test('unrelated session.error does not trigger fallback by default', async () => {
    const client = mockClient();
    const hooks = await createPlugin(mockContext(client), testConfig());

    await fireSessionError(hooks, 'sess-unrelated', 'unexpected error: invalid tool call');

    expect(client.session.abort).not.toHaveBeenCalled();
    expect(client.session.prompt).not.toHaveBeenCalled();
  });

  test('unrelated session.error still triggers fallback when fallbackOnAllErrors is true', async () => {
    const client = mockClient();
    const hooks = await createPlugin(
      mockContext(client),
      testConfig({ fallbackOnAllErrors: true })
    );

    await fireSessionError(hooks, 'sess-all-errors', 'unexpected error: invalid tool call');

    expect(client.session.abort).toHaveBeenCalledWith({ path: { id: 'sess-all-errors' } });
    expect(client.session.prompt).toHaveBeenCalledTimes(1);
  });

  test('retry-status matching still works', async () => {
    const client = mockClient();
    const hooks = await createPlugin(mockContext(client), testConfig());

    await hooks.event!({
      event: {
        type: 'session.status',
        properties: {
          sessionID: 'sess-retry',
          status: { type: 'retry', message: 'rate limit exceeded' },
        },
      } as any,
    });

    expect(client.session.prompt).toHaveBeenCalledTimes(1);
  });

  test('repeated free-limit session.errors walk the chain', async () => {
    const client = mockClient();
    const hooks = await createPlugin(mockContext(client), testConfig());

    await fireSessionError(hooks, 'sess-chain', 'Free usage limit reached');
    await fireSessionError(hooks, 'sess-chain', 'Free usage limit reached');

    expect(client.session.prompt).toHaveBeenCalledTimes(2);
    expect(client.session.prompt.mock.calls[1][0].body.model).toEqual({
      providerID: 'openrouter',
      modelID: 'free',
    });
  });
});
