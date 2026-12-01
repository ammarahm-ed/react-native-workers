import { fileURLToPath } from 'node:url';
import { defineConfig, mergeConfig } from 'vitest/config';
import desktopPreset from '@react-native-gpui/testing/vitest-preset-e2e';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
process.env.RN_GPUI_TEST_PROJECT = projectRoot;
// The app this run builds and launches is teardown.js, not index.js.
process.env.RN_GPUI_TEST_ENTRY_FILE = 'teardown.js';

export default mergeConfig(
  defineConfig(desktopPreset),
  defineConfig({
    root: projectRoot,
    test: {
      include: ['desktop/e2e/teardown.e2e.ts'],
      exclude: ['**/node_modules/**'],
      // 200 create/terminate cycles, twice, and the sampling waits in between.
      testTimeout: 300000,
      fileParallelism: false,
    },
  })
);
