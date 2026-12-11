import js from '@eslint/js';
import ts from 'typescript-eslint';
import hooks from 'eslint-plugin-react-hooks';

export default ts.config(
  { ignores: ['dist', 'playwright-report', 'test-results', 'eslint.config.js'] },
  js.configs.recommended,
  ...ts.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    plugins: { 'react-hooks': hooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
      'no-useless-catch': 'error',
      'no-restricted-syntax': [
        'error',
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
      ],
    },
  },
);
