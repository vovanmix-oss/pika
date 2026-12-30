import { defineConfig } from 'vitest/config';
import { join } from 'path';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    globals: true,
    environment: 'node',
  },
  resolve: {
    alias: {
      '@': join(import.meta.dirname, 'src'),
    },
  },
});
