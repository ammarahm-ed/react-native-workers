import { fileURLToPath } from 'node:url';
import { defineConfig, mergeConfig } from 'vitest/config';
import desktopPreset from '@react-native-gpui/testing/vitest-preset-e2e';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
process.env.RN_GPUI_TEST_PROJECT = projectRoot;

export default mergeConfig(
  defineConfig(desktopPreset),
  defineConfig({
    root: projectRoot,
    test: {
      // teardown.e2e.ts is run by hand against its own bundle (see the file).
      include: ['desktop/e2e/**/*.e2e.ts'],
      exclude: ['desktop/e2e/teardown.e2e.ts', '**/node_modules/**'],
      fileParallelism: false,
    },
  })
);
