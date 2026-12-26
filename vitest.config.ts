import { defineConfig } from 'vitest/config';

export default defineConfig({
  esbuild: { target: 'es2022', tsconfigRaw: { compilerOptions: { target: 'ES2022' } } },
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./tests/setup-env.ts'],
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
    },
  },
});
