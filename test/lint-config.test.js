import assert from 'node:assert/strict';
import test from 'node:test';
import { ESLint } from 'eslint';

test('backend lint config detects prohibited patterns', async () => {
  const eslint = new ESLint();
  const examples = [
    ['export const bad: any = null;', '@typescript-eslint/no-explicit-any'],
    ['export const bad = JSON.parse("{}");', '@typescript-eslint/no-unsafe-assignment'],
    ['export const bad = process.env.KEY!;', '@typescript-eslint/no-non-null-assertion'],
    ['try { JSON.parse("{"); } catch {}', 'no-restricted-syntax'],
    ['try { JSON.parse("{"); } catch { /* ignore */ }', 'no-restricted-syntax'],
    ['Promise.resolve().catch(() => { /* ignore */ });', 'no-restricted-syntax'],
    ['Promise.resolve().then(() => undefined, () => {});', 'no-restricted-syntax'],
    ['Promise.resolve();', '@typescript-eslint/no-floating-promises'],
    ['void Promise.resolve();', '@typescript-eslint/no-floating-promises'],
    ['const unused = 1;', '@typescript-eslint/no-unused-vars'],
  ];
  for (const [source, rule] of examples) {
    const [result] = await eslint.lintText(source, { filePath: 'src/main.ts' });
    assert.ok(
      result.messages.some(({ ruleId }) => ruleId === rule),
      `${rule}: ${source}`,
    );
  }
});
