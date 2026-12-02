import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';

export default tseslint.config(
  { ignores: ['dist/', 'node_modules/', 'dsh/', '.dsh-home/', 'public/vendor/'] },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      // 'error', not 'warn': `lint` runs with --max-warnings 0, so a warning
      // would silently stop the gate from gating.
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      'no-console': ['error', { allow: ['warn', 'error', 'log'] }],
      eqeqeq: ['error', 'smart'],
    },
  },
  {
    files: ['src/**/*.ts', 'tests/**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ['tests/*.test.ts'],
          // Every `tests/*.test.ts` belongs to a named project, but
          // typescript-eslint still seeds the default project with the whole
          // glob and refuses to run past this cap. The suite passed 50 files
          // once dsh-team.test.ts landed, and hitting the ceiling fails the
          // whole lint gate on an arbitrary file — so the cap tracks the suite
          // with headroom instead of drifting back onto the boundary.
          // 67 files at the tools-layer commit (tool-registry / tool-web-search /
          // tool-loop / tool-capabilities / tool-pipeline + theme-boot): 96
          // keeps ~30 files of slack before the next arbitrary failure.
          maximumDefaultProjectFileMatchCount_THIS_WILL_SLOW_DOWN_LINTING: 96,
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      'no-console': ['error', { allow: ['warn', 'error', 'log'] }],
      eqeqeq: ['error', 'smart'],
    },
  },
  {
    files: ['tests/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
  {
    // Frontend: browser globals + script-tag libraries (marked / hljs / DOMPurify).
    files: ['public/**/*.js'],
    languageOptions: {
      parserOptions: {
        projectService: false,
      },
      globals: {
        ...globals.browser,
        marked: 'readonly',
        hljs: 'readonly',
        DOMPurify: 'readonly',
        t: 'readonly', // i18n convenience alias (public/js/i18n.js)
        HLabsI18N: 'writable', // shared translation dictionary
        HLabsUtils: 'writable',
        HLabsStorage: 'writable',
      },
    },
    rules: {
      'no-console': ['error', { allow: ['warn', 'error'] }],
      // The base rule only, and only to stop it double-reporting alongside
      // `@typescript-eslint/no-unused-vars` (enabled for these files by
      // tseslint.configs.recommended above). The TS rule is what actually
      // catches dead code here — `public/` is not exempt from it.
      'no-unused-vars': 'off',
    },
  }
);
