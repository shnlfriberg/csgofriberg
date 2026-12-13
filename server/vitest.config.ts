import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    dir: '..',
    include: ['server/{src,test}/**/*.{test,spec}.ts', 'games/*/tests/server/**/*.{test,spec}.ts'],
  },
});
