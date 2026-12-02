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
              // Node-Module auch ohne Präfix (Review S5)
              regex:
                '^(fs|path|zlib|child_process|net|http|http2|https|os|worker_threads|dgram|dns|tls|readline|stream|process|cluster|vm|module|url|v8|perf_hooks|inspector|timers)(/.*)?$',
              message: 'Labor-Kern ohne I/O (Daten über PointInTimeView).',
            },
            {
              regex: '^(@orderflow/(db|importer|research)|postgres)$',
              message: 'Labor-Kern ohne Datenzugriff (Daten über PointInTimeView).',
            },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        { name: 'process', message: 'Labor-Kern ohne Prozess-/Umgebungszugriff.' },
        { name: 'fetch', message: 'Labor-Kern ohne Netz.' },
        { name: 'XMLHttpRequest', message: 'Labor-Kern ohne Netz.' },
        { name: 'WebSocket', message: 'Labor-Kern ohne Netz.' },
        { name: 'require', message: 'Labor-Kern: keine dynamischen Importe.' },
      ],
      'no-restricted-properties': [
        'error',
        { object: 'Date', property: 'now', message: 'Labor-Kern ohne Uhr (asOf der Sicht).' },
        { object: 'performance', property: 'now', message: 'Labor-Kern ohne Uhr.' },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.name='Date']",
          message: 'Labor-Kern ohne Uhr (asOf der Sicht).',
        },
        {
          selector: 'ImportExpression',
          message: 'Labor-Kern: keine dynamischen Importe.',
        },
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
