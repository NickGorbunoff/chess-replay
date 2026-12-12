import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { delimiter, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import {
  AnalyzerError,
  type AnalyzerResult,
  type AnalysisScope,
  type AnalysisSettings,
  contractVersion,
  parseAnalyzerOutput,
} from './analysis-contract.js';
import { readAnalysisConfig } from './analysis-config.js';
import { maxAnalyzerInputBytes, maxPgnBytes } from '../games/game-limits.js';

const cancellationGraceMs = 1_000;
const cancelledExitCode = 5;

interface EngineTarget {
  executable?: string;
  identity: string;
}

function hasErrorCode(error: unknown, ...codes: string[]): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    codes.includes(error.code)
  );
}

async function hashExecutable(path: string): Promise<string> {
  const hash = createHash('sha256');
  const contents: AsyncIterable<unknown> = createReadStream(path);
  for await (const chunk of contents) {
    if (!Buffer.isBuffer(chunk)) throw new Error('Unexpected executable stream encoding');
    hash.update(chunk);
  }
  return hash.digest('hex');
}

@Injectable()
export class PythonAnalyzer implements OnModuleDestroy {
  readonly config = readAnalysisConfig();
  private readonly shutdown = new AbortController();
  private cachedEngine: { stamp: string; identity: Promise<string> } | undefined;

  onModuleDestroy() {
    this.shutdown.abort();
  }

  async prepare(): Promise<EngineTarget> {
    const name = this.config.stockfishExecutable;
    const locations = name.includes('/')
      ? [resolve(name)]
      : (process.env.PATH ?? '')
          .split(delimiter)
          .filter(Boolean)
          .map((directory) => resolve(directory, name));

    for (const location of locations) {
      try {
        const executable = await realpath(location);
        await access(executable, constants.X_OK);
        const info = await stat(executable, { bigint: true });
        if (info.isFile()) {
          const stamp = [
            executable,
            info.dev,
            info.ino,
            info.size,
            info.mtimeNs,
            info.ctimeNs,
          ].join(':');
          if (this.cachedEngine?.stamp !== stamp) {
            this.cachedEngine = { stamp, identity: hashExecutable(executable) };
          }
          const engine = this.cachedEngine;
          try {
            return { executable, identity: await engine.identity };
          } catch (error) {
            if (this.cachedEngine === engine) this.cachedEngine = undefined;
            throw error;
          }
        }
      } catch (error) {
        if (!hasErrorCode(error, 'ENOENT', 'ENOTDIR', 'EACCES')) throw error;
        // This PATH entry has no accessible executable. Continue looking.
      }
    }
    return { identity: 'unavailable' };
  }

  async run(
    target: EngineTarget,
    pgn: string,
    scope: AnalysisScope,
    settings: AnalysisSettings,
    cancellation: AbortSignal,
  ): Promise<AnalyzerResult> {
    if (!target.executable || process.platform === 'win32')
      throw new AnalyzerError('analyzer_unavailable');
    const signal = AbortSignal.any([cancellation, this.shutdown.signal]);
    if (signal.aborted) throw new AnalyzerError('analysis_cancelled');

    if (Buffer.byteLength(pgn, 'utf8') > maxPgnBytes)
      throw new AnalyzerError('analyzer_input_limit');
    const input = JSON.stringify({
      version: contractVersion,
      pgn,
      side: scope === 'both' ? undefined : scope,
      settings,
    });
    const output = await this.execute('--json-input', target.executable, input, signal);
    return parseAnalyzerOutput(output, scope, settings);
  }

  async puzzle(
    request: object,
    cancellation: AbortSignal,
    target?: EngineTarget,
  ): Promise<unknown> {
    if (process.platform === 'win32' || (target && !target.executable)) {
      throw new AnalyzerError('analyzer_unavailable');
    }
    const signal = AbortSignal.any([cancellation, this.shutdown.signal]);
    if (signal.aborted) throw new AnalyzerError('analysis_cancelled');
    const output = await this.execute(
      '--puzzle-json',
      target?.executable,
      JSON.stringify(request),
      signal,
    );
    try {
      const payload: unknown = JSON.parse(output);
      return payload;
    } catch (error) {
      throw new AnalyzerError('invalid_analyzer_output', { cause: error });
    }
  }

  private execute(
    mode: string,
    executable: string | undefined,
    input: string,
    signal: AbortSignal,
  ): Promise<string> {
    if (Buffer.byteLength(input, 'utf8') > maxAnalyzerInputBytes)
      throw new AnalyzerError('analyzer_input_limit');
    return new Promise((accept, reject) => {
      const child = spawn(
        this.config.pythonExecutable,
        [
          '-I',
          '-X',
          'utf8',
          '-m',
          'chessreplay_analysis.cli',
          mode,
          '--control-fd',
          '3',
          ...(executable ? ['--stockfish', executable] : []),
        ],
        {
          cwd: this.config.directory,
          detached: true,
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
          env: { PATH: process.env.PATH },
        },
      );
      const control = child.stdio[3];
      const stdout: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let failure: AnalyzerError | undefined;
      let inputFailed = false;
      let fallback: NodeJS.Timeout | undefined;
      let groupSignaled = false;

      const killGroup = (): AnalyzerError | undefined => {
        if (child.pid === undefined || groupSignaled) return;
        try {
          process.kill(-child.pid, 'SIGKILL');
          groupSignaled = true;
        } catch (error) {
          if (!hasErrorCode(error, 'ESRCH'))
            return new AnalyzerError('analyzer_failed', { cause: error });
        }
        return undefined;
      };

      const forceStop = () => {
        clearTimeout(fallback);
        fallback = undefined;
        const cleanupError = killGroup();
        if (cleanupError) {
          failure = cleanupError;
          child.stdin.destroy();
          // A failed signal must not leave the HTTP request waiting for the child to exit.
          cleanup();
          child.stdout.destroy();
          child.stderr.destroy();
          child.unref();
          reject(cleanupError);
        }
      };
      const stop = (error: AnalyzerError) => {
        if (failure) return;
        failure = error;
        if (!(control instanceof Writable) || control.destroyed) {
          forceStop();
          return;
        }
        fallback = setTimeout(forceStop, cancellationGraceMs);
        control.end('cancel\n');
      };
      const abort = () => stop(new AnalyzerError('analysis_cancelled'));
      const timer = setTimeout(
        () => stop(new AnalyzerError('analyzer_timeout')),
        this.config.timeoutMs,
      );
      const cleanup = () => {
        clearTimeout(timer);
        clearTimeout(fallback);
        control?.destroy();
        signal.removeEventListener('abort', abort);
      };

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > this.config.stdoutBytes) stop(new AnalyzerError('analyzer_output_limit'));
        if (!failure) stdout.push(chunk);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        // Drain diagnostics without saving or exposing raw subprocess text.
        stderrBytes += chunk.length;
        if (stderrBytes > this.config.stderrBytes) stop(new AnalyzerError('analyzer_output_limit'));
      });
      const brokenStream = () => stop(new AnalyzerError('analyzer_failed'));
      control?.on('error', () => {
        if (failure && fallback) forceStop();
      });
      child.stdin.on('error', () => {
        inputFailed = true;
      });
      child.stdout.on('error', brokenStream);
      child.stderr.on('error', brokenStream);
      child.once('error', () => stop(new AnalyzerError('analyzer_unavailable')));
      child.once('close', (code) => {
        cleanup();
        if (failure && code === cancelledExitCode) {
          reject(failure);
          return;
        }
        if (failure || code !== 0 || inputFailed) {
          const cleanupError = killGroup();
          const reason =
            code === 2 ? 'invalid_pgn' : code === 4 ? 'analyzer_timeout' : 'analyzer_failed';
          reject(cleanupError ?? failure ?? new AnalyzerError(reason));
          return;
        }
        try {
          accept(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(stdout)));
        } catch (error) {
          reject(new AnalyzerError('invalid_analyzer_output', { cause: error }));
        }
      });

      signal.addEventListener('abort', abort, { once: true });
      child.stdin.end(input, 'utf8');
      if (signal.aborted) abort();
    });
  }
}
