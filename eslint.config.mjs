import js from '@eslint/js'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  // `.claude/` holds agent worktrees (`.claude/worktrees/<name>/`), each with
  // its own tsconfig.json — leaving them visible makes the type-aware parser
  // report "multiple candidate TSConfigRootDirs" and refuse to parse every file
  // in the main tree, so a live worktree would silently break `npm run lint`.
  // `.obsidian/` is the vault the docs are browsed in — its plugin bundles are
  // minified third-party JS, and linting them turned the gate red for 635 errors
  // that had nothing to do with this repo's code. `.delta/` is the same class as
  // `.claude/` and reached the gate the same way: it holds scratch copies of this
  // repo (`.delta/worktrees/`, `.delta/clones/`) with their own tsconfigs, it is
  // hidden from git by `.git/info/exclude` — which ESLint's flat config does not
  // read — and by 2026-10-13 six stale copies had made `npm run lint` report
  // 1,567 parsing errors, every one of them in a file this repo does not own.
  // `helpers/.espeak-build/` is where `scripts/build-espeak.sh` unpacks the espeak-ng
  // source — gitignored, vendored, and 133 errors the moment the script has run.
  {
    ignores: [
      'out/',
      'dist/',
      'node_modules/',
      'sidecar/',
      'vendor/**',
      '.claude/',
      '.obsidian/',
      '.delta/',
      'helpers/.espeak-build/'
    ]
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: reactHooks.configs.recommended.rules
  },
  {
    files: ['*.config.js'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: { module: 'writable', require: 'readonly' }
    }
  },
  {
    // Plain-JS build scripts run in Node, outside the TS configs' lib
    files: ['scripts/**/*.mjs'],
    languageOptions: { globals: { console: 'readonly', process: 'readonly' } }
  },
  {
    // A promise nobody awaits, catches or marks with `void` is a rejection that
    // lands as an unhandled one, far from the line that dropped it. The rule needs
    // types, so it is the one type-aware rule here, scoped to TypeScript: the
    // project service reads the two tsconfigs, and the three files neither
    // includes (two probe scripts and the vitest config) get the default project
    // rather than a parse error. Measured at 0 findings in the tree when enabled
    // (2026-12-06), apart from the probe script's own, fixed with it.
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: [
            'scripts/device-cover-probe.ts',
            'scripts/theme-resolver-probe.ts',
            'vitest.config.ts'
          ]
        },
        tsconfigRootDir: import.meta.dirname
      }
    },
    rules: { '@typescript-eslint/no-floating-promises': 'error' }
  },
  {
    rules: {
      // Matches the project convention: no `any` — define real interfaces
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }]
    }
  }
)
