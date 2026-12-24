// The gate's lint rules: only rules that find real mistakes. No style or formatting rules belong here.
// It sits in this folder, not at the root, so that `next build` does not pick it up and start linting.
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const parser = require('@typescript-eslint/parser')
const ts = require('@typescript-eslint/eslint-plugin')
const hooks = require('eslint-plugin-react-hooks')
const here = path.dirname(fileURLToPath(import.meta.url))

const TESTS = ['**/test/**']
const plugins = { '@typescript-eslint': ts, 'react-hooks': hooks }

export default [
  { ignores: ['**/node_modules/**', '**/.next*/**', '**/dist*/**', '**/public/**', '**/local-plugins/**', '**/*.d.ts', '!packages/types/src/**', '**/generated/**'] },
  {
    files: ['**/*.{ts,tsx,js,jsx,mjs,cjs}'],
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    languageOptions: { parser, parserOptions: { ecmaVersion: 'latest', sourceType: 'module', ecmaFeatures: { jsx: true } } },
    plugins,
    rules: {
      'no-empty': ['error', { allowEmptyCatch: false }],   // a comment inside the block, saying why, is enough
      'no-unreachable': 'error',
      'no-dupe-keys': 'error',
      'no-self-compare': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { args: 'after-used', argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none', destructuredArrayIgnorePattern: '^_', ignoreRestSiblings: true }],
      '@typescript-eslint/ban-ts-comment': ['error', { 'ts-ignore': 'allow-with-description', 'ts-expect-error': 'allow-with-description', 'ts-nocheck': true }],
    },
  },
  {
    // These two need the types, so they run on product code only: type-checking the tests as well would double the time.
    files: ['apps/{api,frontend}/**/*.{ts,tsx}', 'packages/types/**/*.ts'],
    ignores: [...TESTS, 'apps/*/scripts/**'],
    languageOptions: { parserOptions: { project: ['./tsconfig.api.json', './tsconfig.frontend.json'], tsconfigRootDir: here } },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { attributes: false } }],
    },
  },
  {
    files: ['apps/**/*.{ts,tsx}', 'packages/**/*.ts'],
    ignores: TESTS,
    rules: { '@typescript-eslint/no-explicit-any': 'error' },
  },
  {
    files: ['apps/frontend/**/*.tsx', 'apps/frontend/**/*.ts'],
    ignores: TESTS,
    rules: { 'react-hooks/rules-of-hooks': 'error', 'react-hooks/exhaustive-deps': 'error' },
  },
]
