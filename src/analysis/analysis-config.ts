import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));

export function readAnalysisConfig(env: NodeJS.ProcessEnv = process.env) {
  function text(name: string, fallback: string): string {
    const value = env[name] ?? fallback;
    if (!value.trim() || value.includes('\0'))
      throw new Error(`${name} must be a non-empty string`);
    return value;
  }

  function integer(name: string, fallback: number, max: number): number {
    const raw = env[name] ?? String(fallback);
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || value < 1 || value > max) {
      throw new Error(`${name} must be an integer from 1 to ${max}`);
    }
    return value;
  }

  const directory = resolve(projectRoot, text('ANALYZER_DIRECTORY', 'analysis'));
  return {
    directory,
    pythonExecutable: resolve(
      projectRoot,
      text('ANALYZER_PYTHON', resolve(directory, '.venv/bin/python')),
    ),
    stockfishExecutable: text('STOCKFISH_PATH', 'stockfish'),
    revision: text('ANALYZER_REVISION', '0.1.0'),
    timeoutMs: integer('ANALYZER_TIMEOUT_MS', 90_000, 900_000),
    concurrency: integer('ANALYZER_CONCURRENCY', 1, 16),
    stdoutBytes: integer('ANALYZER_STDOUT_BYTES', 1_048_576, 16_777_216),
    stderrBytes: integer('ANALYZER_STDERR_BYTES', 65_536, 1_048_576),
  };
}
