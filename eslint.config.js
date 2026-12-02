import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import svelte from 'eslint-plugin-svelte';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'data/**',
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      '**/.svelte-kit/**',
      'coverage/**',
      'verifier/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...svelte.configs['flat/recommended'],
  {
    languageOptions: { globals: { ...globals.node } },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    // Setup-Labor, Rechenkern (KONZEPT-DAILY-BIAS §6.2): Bausteine sehen Daten nur über die
    // PointInTimeView – kein Datei-, Netz- oder DB-Zugriff, keine Uhr.
    files: ['packages/core/src/lab/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^node:(?!crypto$)',
              message: 'Labor-Kern ohne I/O: nur node:crypto erlaubt (Daten über PointInTimeView).',
            },
            {
              regex: '^(@orderflow/(db|importer|research)|postgres)$',
              message: 'Labor-Kern ohne Datenzugriff (Daten über PointInTimeView).',
            },
          ],
        },
      ],
      'no-restricted-properties': [
        'error',
        { object: 'Date', property: 'now', message: 'Labor-Kern ohne Uhr (asOf der Sicht).' },
        { object: 'performance', property: 'now', message: 'Labor-Kern ohne Uhr.' },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "NewExpression[callee.name='Date'][arguments.length=0]",
          message: 'Labor-Kern ohne Uhr (asOf der Sicht).',
        },
        {
          selector: "MemberExpression[object.name='Math'][property.name='random']",
          message: 'Labor-Kern: Zufall nur mit festem Startwert (rng.ts).',
        },
      ],
    },
  },
  {
    files: ['apps/web/**/*.{ts,svelte}'],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    // auch Svelte-Module mit Runen (*.svelte.ts): Svelte-Parser mit TypeScript darunter
    files: ['**/*.svelte', '**/*.svelte.ts'],
    languageOptions: { parserOptions: { parser: tseslint.parser } },
  },
  prettier,
  ...svelte.configs['flat/prettier'],
);
