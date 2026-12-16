import eslint from '@eslint/js';
import { defineConfig } from 'eslint/config';
import prettierConfig from 'eslint-config-prettier/flat';
import { importX } from 'eslint-plugin-import-x';
import tseslint from 'typescript-eslint';

const NO_INTERNAL_BARREL_IMPORT = {
  regex: '^\\..*/index\\.ts$',
  message:
    'Import internal modules directly by file path instead of through barrel index.ts files.',
};

export default defineConfig(
  { ignores: ['**/dist/', 'coverage/', '**/.untrod/'] },
  eslint.configs.recommended,
  tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    plugins: { 'import-x': importX },
    rules: {
      'no-void': 'error',
      '@typescript-eslint/no-floating-promises': [
        'error',
        { ignoreVoid: false },
      ],
      'import-x/no-default-export': 'error',
      'import-x/order': [
        'error',
        {
          groups: [
            'builtin',
            'external',
            ['internal', 'parent', 'sibling'],
            'index',
          ],
          'newlines-between': 'always',
          alphabetize: { order: 'asc' },
        },
      ],
    },
  },
  {
    files: ['src/core/**/*.ts'],
    ignores: ['src/core/**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            NO_INTERNAL_BARREL_IMPORT,
            {
              regex: '^(\\.\\./)+(bundler|runtime|collector)(/|$)',
              message:
                'src/core/ must not depend on bundler, runtime, or collector modules.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/bundler/**/*.ts'],
    ignores: ['src/bundler/**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            NO_INTERNAL_BARREL_IMPORT,
            {
              regex: '^(\\.\\./)+(runtime|collector)(/|$)',
              message:
                'src/bundler/ must not depend on runtime or collector modules.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/runtime/**/*.ts'],
    ignores: ['src/runtime/**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            NO_INTERNAL_BARREL_IMPORT,
            {
              regex: '^[^.]',
              message:
                'src/runtime/ must stay zero-dependency and browser-safe; only relative imports are allowed.',
            },
            {
              regex: '^(\\.\\./)+(bundler|collector)(/|$)',
              message:
                'src/runtime/ must not depend on bundler or collector modules.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/collector/**/*.ts'],
    ignores: ['src/collector/**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            NO_INTERNAL_BARREL_IMPORT,
            {
              regex: '^(\\.\\./)+(bundler|runtime)(/|$)',
              message:
                'src/collector/ must not depend on bundler or runtime modules.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/cli/**/*.ts', 'e2e/harness.ts'],
    ignores: ['src/cli/**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [NO_INTERNAL_BARREL_IMPORT] },
      ],
    },
  },
  {
    files: ['e2e/**/*.ts'],
    rules: {
      'no-restricted-globals': [
        'error',
        {
          name: 'setTimeout',
          message:
            'Wait for explicit Playwright or Promise signals instead of arbitrary sleeps in E2E tests.',
        },
      ],
    },
  },
  {
    files: ['**/*.test.ts', '**/*.e2e.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'MemberExpression[object.property.name="mock"][property.name="calls"]',
          message:
            'Prefer declarative Vitest matchers (toHaveBeenCalledWith, expect.objectContaining) over indexing .mock.calls.',
        },
      ],
    },
  },
  {
    files: ['tsdown.config.ts', 'vitest.e2e.config.ts'],
    rules: {
      // Tooling configs are loaded through a default export.
      'import-x/no-default-export': 'off',
    },
  },
  {
    files: ['src/collector/viewer/client.ts'],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: './tsconfig.viewer.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ['playground/vite.config.ts'],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: './playground/tsconfig.node.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Vite loads its config through a default export.
      'import-x/no-default-export': 'off',
    },
  },
  {
    files: ['**/*.js'],
    extends: [tseslint.configs.disableTypeChecked],
    rules: {
      // ESLint loads its config through a default export.
      'import-x/no-default-export': 'off',
    },
  },
  prettierConfig,
  {
    // eslint-config-prettier disables `curly`; the "all" option is safe to restore.
    rules: { curly: ['error', 'all'] },
  },
);
