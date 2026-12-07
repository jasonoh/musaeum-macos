import { resolve } from 'path'
import { defineConfig } from 'vitest/config'

// Tests run through Electron-as-Node (see the `test` script) because
// better-sqlite3 is rebuilt for Electron's ABI. The `electron` alias keeps
// main-process modules importable without a running Electron app.
export default defineConfig({
  resolve: {
    alias: {
      // Mirrors the renderer's aliases in `electron.vite.config.ts`. Without
      // `@`, a test that imports anything under `src/` which in turn imports
      // through `@/…` fails to load at all — so the test config has to agree
      // with the build about what a path means, not just about `electron`.
      '@': resolve(__dirname, 'src'),
      '@shared': resolve(__dirname, 'src/types'),
      '@ask': resolve(__dirname, 'shared/ask'),
      electron: resolve(__dirname, 'test/mocks/electron.ts')
    }
  },
  test: {
    // Node by default. A renderer test that renders opts into a DOM on its own
    // first line (`// @vitest-environment jsdom`) and is named `*.test.tsx`, so
    // the 130-odd suites that need no DOM do not pay for one.
    environment: 'node',
    pool: 'forks',
    include: [
      'src/**/*.test.ts',
      'src/**/*.test.tsx',
      'electron/**/*.test.ts',
      'shared/**/*.test.ts',
      'test/**/*.test.ts'
    ],
    // `npm run test:coverage` — CI hands lcov.info to SonarQube Cloud
    // (sonar-project.properties). Plain `npm test` does not collect.
    coverage: {
      provider: 'v8',
      reporter: ['lcov', 'text-summary'],
      reportsDirectory: 'coverage',
      include: [
        'electron/**/*.ts',
        'src/**/*.{ts,tsx}',
        'shared/**/*.ts',
        'scripts/*-gate.ts',
        'scripts/changelog-release.ts'
      ],
      exclude: ['**/*.test.ts', '**/*.test.tsx']
    }
  }
})
