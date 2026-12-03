import { bindings, defineConfig, triggers } from 'cf/config';

export default defineConfig({
  accountId: '6347d293a37734d7acd6fabc1a432da4',
  worker: {
    name: 'whip-models',
    compatibilityDate: '2026-12-02',
    entrypoint: './worker.mjs',
    assets: { runWorkerFirst: true },
    env: { ASSETS: bindings.assets() },
    triggers: [triggers.fetch({ pattern: 'whip.kosumi.dev/models/*', zone: 'kosumi.dev' })],
    observability: { enabled: true, headSamplingRate: 0.1 },
  },
});
