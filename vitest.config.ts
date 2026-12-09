const config: import('vitest/config', {
  with: { 'resolution-mode': 'import' },
}).ViteUserConfig = {
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30000,
    hookTimeout: 30000,
  },
};

module.exports = config;
