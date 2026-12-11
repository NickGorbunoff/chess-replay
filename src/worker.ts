import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { BackgroundWorker } from './background/background-worker.js';
import { WorkerModule } from './background/worker.module.js';

async function main() {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  const worker = app.get(BackgroundWorker);
  try {
    worker.start();
  } catch (error) {
    await worker.stop();
    await app.close();
    throw error;
  }

  let closing = false;
  function shutdown() {
    if (closing) return;
    closing = true;
    worker
      .stop()
      .finally(() => app.close())
      .catch(() => {
        Logger.error('Background worker shutdown failed');
        process.exitCode = 1;
      });
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((error: unknown) => {
  Logger.error({
    event: 'worker_start_failed',
    errorType: error instanceof Error ? error.name : 'unknown',
  });
  process.exitCode = 1;
});
