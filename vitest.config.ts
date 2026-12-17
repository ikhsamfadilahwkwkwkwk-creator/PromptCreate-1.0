import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 20_000,
    // node:sqlite prints an "experimental" notice per worker; keep test logs readable.
    execArgv: ['--disable-warning=ExperimentalWarning'],
  },
});
