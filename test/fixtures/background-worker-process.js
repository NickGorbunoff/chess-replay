import 'reflect-metadata';
import { once } from 'node:events';
import { NestFactory } from '@nestjs/core';
import { PythonAnalyzer } from '../../dist/analysis/python-analyzer.js';
import { BackgroundWorker } from '../../dist/background/background-worker.js';
import { ResultsRepository } from '../../dist/background/results.repository.js';
import { WorkerModule } from '../../dist/background/worker.module.js';

const context = await NestFactory.createApplicationContext(WorkerModule, {
  logger: false,
  abortOnError: false,
});
const worker = context.get(BackgroundWorker);
const analyzer = context.get(PythonAnalyzer);
const mode = process.argv[2];
analyzer.prepare = async () => ({ executable: '/stockfish', identity: 'test-worker-process' });
analyzer.run = async () => {
  process.send('running');
  if (mode === 'before-commit' || mode === 'drain') await once(process, 'message');
  return {
    positions: 1,
    engineVersion: 'Stockfish worker fixture',
    mistakes: [
      {
        ply: 1,
        moveNumber: 1,
        color: 'white',
        fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
        playedMove: 'a2a3',
        bestMove: 'e2e4',
        bestEvaluation: { kind: 'cp', value: 30, winning: null },
        playedEvaluation: { kind: 'cp', value: -200, winning: null },
        centipawnLoss: 230,
        principalVariation: ['e2e4'],
      },
    ],
  };
};
if (mode === 'after-commit') {
  const repository = context.get(ResultsRepository);
  const complete = repository.completeAnalysis.bind(repository);
  repository.completeAnalysis = async (...args) => {
    const saved = await complete(...args);
    process.send('committed');
    await once(process, 'message');
    return saved;
  };
}

process.once('SIGTERM', () => {
  const closing = worker.stop();
  process.send('stopping');
  closing
    .finally(() => context.close())
    .then(
      () => process.disconnect(),
      () => {
        process.exitCode = 1;
        process.disconnect();
      },
    );
});
worker.start();
process.send('ready');
