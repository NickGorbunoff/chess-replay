import 'reflect-metadata';

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseAnalyzerOutput, readSettings } from '../dist/analysis/analysis-contract.js';
import { PythonAnalyzer } from '../dist/analysis/python-analyzer.js';

const settings = readSettings({ depth: 8, max_positions: 3 });
const signal = new AbortController().signal;
const target = { executable: '/stockfish', identity: 'test' };
const fixture = fileURLToPath(new URL('./fixtures/analyzer-process.cjs', import.meta.url));
const pgn = '[Result "1-0"]\n\n1. e4 e5 1-0\n';
const exec = promisify(execFile);

test('rejects oversized legacy PGN before launching Python', async () => {
  const analyzer = new PythonAnalyzer();
  await assert.rejects(analyzer.run(target, 'é'.repeat(131_073), 'both', settings, signal), {
    code: 'analyzer_input_limit',
  });
});

async function makeAnalyzer(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'chessreplay-process-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = join(directory, 'fake-python');
  const quote = (arg) => "'" + arg.replaceAll("'", "'\"'\"'") + "'";
  await writeFile(
    executable,
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`,
    { mode: 0o700 },
  );
  const analyzer = new PythonAnalyzer();
  Object.assign(analyzer.config, {
    directory,
    pythonExecutable: executable,
    timeoutMs: 2_000,
    stdoutBytes: 1024,
    stderrBytes: 1024,
    ...overrides,
  });
  t.after(() => analyzer.onModuleDestroy());
  return { analyzer, directory };
}

test('resolves default and custom analyzer paths from the project outside its working directory', async (t) => {
  const { directory } = await makeAnalyzer(t);
  const configModule = new URL('../dist/analysis/analysis-config.js', import.meta.url).href;
  const project = fileURLToPath(new URL('../', import.meta.url));
  const { stdout } = await exec(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { readAnalysisConfig } from '${configModule}';
    console.log(JSON.stringify([
      readAnalysisConfig({}),
      readAnalysisConfig({ ANALYZER_DIRECTORY: 'custom-analysis' }),
      readAnalysisConfig({ ANALYZER_PYTHON: 'custom-python' }),
    ]));
  `,
    ],
    { cwd: directory },
  );
  const [defaults, customDirectory, customPython] = JSON.parse(stdout);
  assert.equal(defaults.directory, join(project, 'analysis'));
  assert.equal(defaults.pythonExecutable, join(project, 'analysis/.venv/bin/python'));
  assert.equal(customDirectory.pythonExecutable, join(project, 'custom-analysis/.venv/bin/python'));
  assert.equal(customPython.pythonExecutable, join(project, 'custom-python'));
});

test('spawns a child, sends the exact PGN and settings over stdin, and parses stdout', async (t) => {
  const { analyzer } = await makeAnalyzer(t);
  process.env.TEST_ANALYZER_SECRET = 'fixture';
  t.after(() => {
    delete process.env.TEST_ANALYZER_SECRET;
  });
  assert.deepEqual(await analyzer.run(target, pgn, 'black', settings, signal), {
    engineVersion: 'Stockfish fixture',
    positions: 1,
    mistakes: [],
  });
});

for (const [mode, code] of [
  ['invalid', 'invalid_analyzer_output'],
  ['wrong-version', 'invalid_analyzer_output'],
  ['exit|3', 'analyzer_failed'],
  ['exit|2', 'invalid_pgn'],
  ['exit|4', 'analyzer_timeout'],
  ['signal', 'analyzer_failed'],
  ['stdout', 'analyzer_output_limit'],
  ['stderr', 'analyzer_output_limit'],
]) {
  test(`maps child process outcome ${mode}`, async (t) => {
    const { analyzer } = await makeAnalyzer(t);
    await assert.rejects(analyzer.run(target, mode, 'both', settings, signal), { code });
  });
}

test('maps missing Python and engine executables without leaking paths', async (t) => {
  const { analyzer, directory } = await makeAnalyzer(t);
  analyzer.config.pythonExecutable = join(directory, 'does-not-exist');
  await assert.rejects(analyzer.run(target, pgn, 'both', settings, signal), {
    code: 'analyzer_unavailable',
    message: 'analyzer_unavailable',
  });
  await assert.rejects(analyzer.run({ identity: 'unavailable' }, pgn, 'both', settings, signal), {
    code: 'analyzer_unavailable',
  });
});

test('identifies identical engine binaries equally across paths and detects replacement', async (t) => {
  const { analyzer, directory } = await makeAnalyzer(t);
  const firstPath = join(directory, 'stockfish-a');
  const secondPath = join(directory, 'stockfish-b');
  await writeFile(firstPath, 'engine v1', { mode: 0o700 });
  await writeFile(secondPath, 'engine v1', { mode: 0o700 });
  analyzer.config.stockfishExecutable = firstPath;
  const first = await analyzer.prepare();
  analyzer.config.stockfishExecutable = secondPath;
  assert.equal((await analyzer.prepare()).identity, first.identity);
  await writeFile(secondPath, 'engine v2 build');
  assert.notEqual((await analyzer.prepare()).identity, first.identity);
});

test('skips missing engine paths and propagates an unexpected search error', async (t) => {
  const { analyzer, directory } = await makeAnalyzer(t);
  const engine = join(directory, 'stockfish-loop');
  analyzer.config.stockfishExecutable = engine;
  assert.deepEqual(await analyzer.prepare(), { identity: 'unavailable' });
  await symlink('stockfish-loop', engine);
  await assert.rejects(analyzer.prepare(), { code: 'ELOOP' });
});

async function waitForPids(path) {
  const until = performance.now() + 1_500;
  while (performance.now() < until) {
    try {
      return JSON.parse(await readFile(path, 'utf8'));
    } catch {
      await delay(10);
    }
  }
  assert.fail('Child fixture did not report its process IDs');
}

async function assertStopped(pid) {
  const until = performance.now() + 1_500;
  while (performance.now() < until) {
    let output;
    try {
      output = await exec('ps', ['-o', 'stat=', '-p', String(pid)]);
    } catch (error) {
      if (error.code === 1) return;
      throw error;
    }
    // A killed orphan can briefly be a zombie until the OS reaps it.
    if (output.stdout.trim().startsWith('Z')) return;
    await delay(10);
  }
  assert.fail(`Process ${pid} is still running`);
}

for (const termination of ['timeout', 'cancel']) {
  test(`stops both the analyzer and its descendant on ${termination}`, async (t) => {
    const { analyzer, directory } = await makeAnalyzer(t);
    const file = join(directory, 'pids.json');
    const controller = new AbortController();
    const pending = analyzer.run(target, `hang|${file}`, 'both', settings, controller.signal);
    const expected = assert.rejects(pending, {
      code: termination === 'cancel' ? 'analysis_cancelled' : 'analyzer_timeout',
    });
    try {
      const pids = await waitForPids(file);
      const kill = process.kill;
      let signals = 0;
      t.mock.method(process, 'kill', (pid, code) => {
        if (pid === -pids.python && code === 'SIGKILL') signals++;
        return kill(pid, code);
      });
      if (termination === 'cancel') controller.abort();
      await expected;
      assert.equal(signals, 1);
      await assertStopped(pids.python);
      await assertStopped(pids.descendant);
    } finally {
      controller.abort();
      await expected;
    }
  });
}

test('reports an unexpected signal error with its cause', async (t) => {
  const { analyzer, directory } = await makeAnalyzer(t);
  const file = join(directory, 'pids.json');
  const controller = new AbortController();
  const operation = analyzer.run(target, `hang|${file}`, 'both', settings, controller.signal);
  const denied = Object.assign(new Error('Permission denied'), { code: 'EPERM' });
  const expected = assert.rejects(
    operation,
    (error) => error.code === 'analyzer_failed' && error.cause === denied,
  );
  const kill = process.kill;
  const { python, descendant } = await waitForPids(file);
  t.mock.method(process, 'kill', (pid, code) => {
    if (pid === -python && code === 'SIGKILL') throw denied;
    return kill(pid, code);
  });
  try {
    controller.abort();
    await expected;
  } finally {
    kill(-python, 'SIGKILL');
    await assertStopped(descendant);
  }
});

test('validates candidate fields, move syntax, settings, and mate score representation', () => {
  const mistake = {
    ply: 6,
    move_number: 3,
    color: 'black',
    fen: 'r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 3 3',
    played_move: 'g8f6',
    best_move: 'g7g6',
    best_evaluation: { kind: 'cp', value: 30, winning: null },
    played_evaluation: { kind: 'mate', value: -1, winning: false },
    centipawn_loss: null,
    principal_variation: ['g7g6', 'h5f3'],
    settings,
    training: { lines: [], accepted_moves: [] },
  };
  const output = {
    version: 2,
    engine_version: 'Stockfish fixture',
    analyzed_positions: 3,
    settings,
    mistakes: [mistake],
  };
  const parse = (input) => parseAnalyzerOutput(JSON.stringify(input), 'black', settings);
  assert.deepEqual(parse(output).mistakes[0].playedEvaluation, {
    kind: 'mate',
    value: -1,
    winning: false,
  });
  for (const patch of [
    { played_move: 'Nf6' },
    { principal_variation: ['g8f6'] },
    { color: 'white' },
    { fen: 'garbage' },
    { ply: 0 },
    { settings: {} },
    { centipawn_loss: 500 },
    { played_evaluation: { kind: 'mate', value: -1, winning: true } },
    { training: undefined },
    { training: { lines: [], accepted_moves: ['g7g6'] } },
  ]) {
    assert.throws(() => parse({ ...output, mistakes: [{ ...mistake, ...patch }] }), {
      code: 'invalid_analyzer_output',
    });
  }
  for (const patch of [
    { engine_version: undefined },
    { analyzed_positions: 4 },
    { mistakes: [mistake, mistake] },
  ]) {
    assert.throws(() => parse({ ...output, ...patch }), { code: 'invalid_analyzer_output' });
  }
});

test('requests cooperative cancellation and waits for Python to stop its descendant', async (t) => {
  const { analyzer, directory } = await makeAnalyzer(t);
  const controller = new AbortController();
  const file = join(directory, 'cooperative-pids.json');
  const pending = analyzer.run(target, `cooperate|${file}`, 'both', settings, controller.signal);
  const expected = assert.rejects(pending, { code: 'analysis_cancelled' });
  try {
    const { python, descendant } = await waitForPids(file);
    const kill = process.kill;
    let forced = false;
    t.mock.method(process, 'kill', (pid, code) => {
      if (pid === -python && code === 'SIGKILL') forced = true;
      return kill(pid, code);
    });
    controller.abort();
    await expected;
    await assertStopped(descendant);
    await assertStopped(python);
    assert.equal(forced, false);
  } finally {
    controller.abort();
    await expected;
  }
});
