import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const emptyHandlers = [
  {
    selector: 'CatchClause > BlockStatement[body.length=0]',
    message: 'Handle or propagate the caught error.',
  },
  {
    selector:
      'CallExpression[callee.property.name="catch"] > :function.arguments > BlockStatement[body.length=0], ' +
      'CallExpression[callee.property.name="then"] > :function.arguments:nth-child(2) > BlockStatement[body.length=0]',
    message: 'Handle or propagate the Promise rejection.',
  },
];

export default defineConfig(
  globalIgnores([
    'src/generated/',
    '**/dist/',
    '**/coverage/',
    'frontend/',
    'analysis/',
    'prisma/migrations/',
  ]),
  {
    files: ['src/**/*.ts', 'prisma.config.ts', 'test/**/*.{js,cjs}', 'eslint.config.js'],
    extends: [js.configs.recommended],
    languageOptions: { globals: globals.node },
    rules: {
      'no-async-promise-executor': 'error',
      'no-duplicate-imports': ['error', { allowSeparateTypeImports: true }],
      'no-empty': 'error',
      'no-unused-expressions': 'error',
      'no-useless-catch': 'error',
      'no-restricted-syntax': ['error', ...emptyHandlers],
    },
  },
  {
    files: ['src/**/*.ts', 'prisma.config.ts'],
    extends: [tseslint.configs.recommended],
    languageOptions: {
      parserOptions: {
        projectService: { allowDefaultProject: ['prisma.config.ts'] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      '@typescript-eslint/no-floating-promises': ['error', { ignoreVoid: false }],
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
      '@typescript-eslint/no-unnecessary-condition': 'error',
      '@typescript-eslint/no-unnecessary-type-assertion': 'error',
      '@typescript-eslint/no-unsafe-argument': 'error',
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-call': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-return': 'error',
      '@typescript-eslint/no-unsafe-type-assertion': 'error',
      '@typescript-eslint/require-await': 'error',
    },
  },
);
