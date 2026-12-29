import { createPlugin } from './src/plugin';
import { setupV2 } from './src/v2';

// One default export serves both plugin APIs: OpenCode v2 reads `id` +
// `setup`, v1 calls `server()`.
export default {
  id: 'opencode-multi-model-fallback',
  server: async (ctx: any) => createPlugin(ctx),
  setup: async (ctx: any) => setupV2(ctx),
};

// Re-export createPlugin for testing
export { createPlugin };

// Re-export types
export type { RateLimitFallbackConfig, FallbackModel, FallbackModelObject } from './src/config';
