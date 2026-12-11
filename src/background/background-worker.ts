import { Injectable, Logger } from '@nestjs/common';
import { Queue, UnrecoverableError, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import { once, EventEmitter } from 'node:events';
import { clearTimeout, setTimeout } from 'node:timers';
import { setTimeout as delay } from 'node:timers/promises';
import { PythonAnalyzer } from '../analysis/python-analyzer.js';
import type { BackgroundOperation, OperationKind } from '../generated/prisma/client.js';
import { readBackgroundConfig } from './background-config.js';
import {
  canRetry,
  executionFailure,
  jobId,
  queueNames,
  readDelivery,
  retryDelayMs,
  type Delivery,
} from './job.js';
import { OperationExecutor } from './operation-executor.js';
import { OperationsRepository } from './operations.repository.js';

@Injectable()
export class BackgroundWorker {
  private readonly config = readBackgroundConfig();
  private readonly logger = new Logger(BackgroundWorker.name);
  private readonly stopDispatch = new AbortController();
  private readonly interrupt = new AbortController();
  private readonly slots = new EventEmitter().setMaxListeners(34);
  private readonly active = new Set<Promise<void>>();
  private running = 0;
  private redis?: { producer: Redis; consumer: Redis };
  private queues?: Record<OperationKind, Queue<Delivery>>;
  private workers: Worker<unknown, void>[] = [];
  private dispatcher?: Promise<{ cause: unknown } | void>;
  private closing?: Promise<void>;
  private nextMetricsAt = 0;

  constructor(
    private readonly operations: OperationsRepository,
    private readonly executor: OperationExecutor,
    private readonly analyzer: PythonAnalyzer,
  ) {}

  start() {
    if (this.redis) throw new Error('Background worker already started');
    const reconnect = (attempt: number) => Math.min(attempt * 250, 2_000);
    const producer = new Redis(this.config.redisUrl, {
      maxRetriesPerRequest: 0,
      connectTimeout: 2_000,
      commandTimeout: 2_000,
      enableOfflineQueue: false,
      retryStrategy: reconnect,
    });
    const consumer = new Redis(this.config.redisUrl, {
      maxRetriesPerRequest: null,
      connectTimeout: 2_000,
      retryStrategy: reconnect,
    });
    this.redis = { producer, consumer };
    for (const connection of [producer, consumer]) {
      connection.on('error', () => this.logger.warn({ event: 'redis_connection_error' }));
    }
    const queue = (kind: OperationKind) => {
      const result = new Queue<Delivery>(queueNames[kind], {
        connection: producer,
        prefix: this.config.prefix,
        skipMetasUpdate: true,
        defaultJobOptions: {
          attempts: 1,
          removeOnComplete: { age: 3600, count: 1000 },
          removeOnFail: { age: 86400, count: 1000 },
        },
      });
      result.on('error', () => this.logger.warn({ event: 'queue_error', queue: queueNames[kind] }));
      return result;
    };
    this.queues = { ANALYSIS: queue('ANALYSIS'), GENERATION: queue('GENERATION') };
    this.workers = (['ANALYSIS', 'GENERATION'] as const).map((kind) => {
      const worker = new Worker<unknown, void>(
        queueNames[kind],
        (job) => {
          const processing = this.process(kind, job).finally(() => this.active.delete(processing));
          this.active.add(processing);
          return processing;
        },
        {
          connection: consumer,
          prefix: this.config.prefix,
          concurrency:
            kind === 'ANALYSIS'
              ? this.config.analysisConcurrency
              : this.config.generationConcurrency,
          stalledInterval: 5_000,
          lockDuration: 15_000,
          maxStalledCount: 1,
        },
      );
      worker.on('error', () =>
        this.logger.warn({ event: 'worker_error', queue: queueNames[kind] }),
      );
      worker.on('stalled', (id) =>
        this.logger.warn({ event: 'stalled_job', jobId: id, queue: queueNames[kind] }),
      );
      worker.on('failed', (job, error) =>
        this.logger.warn({
          event: 'delivery_failed',
          queue: queueNames[kind],
          jobId: job?.id,
          errorType: error.name,
        }),
      );
      return worker;
    });
    // Observe rejection immediately. Shutdown still propagates failure after cleanup.
    this.dispatcher = this.reconcile().catch((cause: unknown) => ({ cause }));
  }

  stop() {
    this.closing ??= this.shutdown();
    return this.closing;
  }

  private async shutdown() {
    this.stopDispatch.abort();
    const cutoff = setTimeout(() => this.interrupt.abort(), this.config.shutdownMs);
    let dispatchFailure;
    try {
      const paused = await Promise.allSettled(this.workers.map((worker) => worker.pause(true)));
      if (paused.some((result) => result.status === 'rejected'))
        this.logger.warn({ event: 'worker_pause_failed' });
      await Promise.allSettled(this.active);
    } finally {
      clearTimeout(cutoff);
      dispatchFailure = await this.dispatcher;
      // Do not wait on a BullMQ acknowledgement when Redis is disconnected.
      if (this.redis?.consumer.status !== 'ready') this.redis?.consumer.disconnect();
      try {
        const closed = await Promise.allSettled([
          ...this.workers.map((worker) => worker.close(true)),
          ...Object.values(this.queues ?? {}).map((queue) => queue.close()),
        ]);
        if (closed.some((result) => result.status === 'rejected'))
          this.logger.warn({ event: 'queue_close_failed' });
      } finally {
        this.redis?.producer.disconnect();
        this.redis?.consumer.disconnect();
      }
    }
    if (dispatchFailure) throw dispatchFailure.cause;
  }

  private async acquire(signal: AbortSignal) {
    signal.throwIfAborted();
    while (this.running >= this.analyzer.config.concurrency) {
      await once(this.slots, 'available', { signal });
      signal.throwIfAborted();
    }
    this.running++;
    return () => {
      this.running--;
      this.slots.emit('available');
    };
  }

  private async process(kind: OperationKind, job: Job<unknown, void>) {
    const payload = readDelivery(job.data);
    if (!payload || job.id !== jobId(payload) || job.name !== 'execute') {
      this.logger.warn({ event: 'invalid_job_payload', queue: queueNames[kind] });
      throw new UnrecoverableError('invalid_job_payload');
    }
    const release = await this.acquire(this.interrupt.signal);
    try {
      if (this.stopDispatch.signal.aborted) return;
      const timeoutMs =
        kind === 'ANALYSIS' ? this.analyzer.config.timeoutMs : this.config.generationTimeoutMs;
      const row = await this.operations.claim(kind, payload, timeoutMs + 15_000);
      if (!row) return;

      const log = {
        queue: queueNames[kind],
        jobId: job.id,
        operationId: row.id,
        analysisId: row.analysisId,
        gameId: row.analysis.gameId,
        attempt: row.attempts,
      };
      const start = performance.now();
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = AbortSignal.any([timeout, this.interrupt.signal]);
      this.logger.log({ ...log, event: 'execution_started' });
      try {
        const saved = await (kind === 'ANALYSIS'
          ? this.executor.analyze(row, signal)
          : this.executor.generate(row, signal));
        this.logger.log({
          ...log,
          event: saved ? 'execution_completed' : 'ownership_lost',
          durationMs: Math.round(performance.now() - start),
        });
      } catch (error) {
        const code = this.interrupt.signal.aborted
          ? 'worker_interrupted'
          : timeout.aborted
            ? 'execution_timeout'
            : executionFailure(error);
        const retry = await this.fail(row, code);
        this.logger.warn({
          ...log,
          event: 'execution_failed',
          code,
          retry,
          durationMs: Math.round(performance.now() - start),
        });
      }
    } finally {
      release();
    }
  }

  private async fail(row: BackgroundOperation, code: string) {
    const retry = canRetry(code) && row.attempts < this.config.attempts;
    const retryAt = retry
      ? new Date(Date.now() + retryDelayMs(this.config.backoffMs, row.attempts))
      : undefined;
    await this.operations.fail(row, code, retryAt);
    return retry;
  }

  private async reconcile() {
    const signal = this.stopDispatch.signal;
    const isStopping = () => signal.aborted;
    while (!isStopping()) {
      try {
        for (const row of await this.operations.expired(new Date())) {
          if (isStopping()) return;
          const retry = await this.fail(row, 'worker_interrupted');
          this.logger.warn({
            event: 'lease_expired',
            operationId: row.id,
            analysisId: row.analysisId,
            queue: queueNames[row.kind],
            attempt: row.attempts,
            retry,
          });
        }
        if (this.redis?.producer.status === 'ready' && this.queues) {
          for (const row of await this.operations.ready(new Date())) {
            if (isStopping()) return;
            const queue = this.queues[row.kind];
            const payload = {
              version: 1,
              operationId: row.id,
              delivery: row.delivery,
            } satisfies Delivery;
            const id = jobId(payload);
            const existing = await queue.getJob(id);
            if (!existing) await queue.add('execute', payload, { jobId: id });
            else {
              const state = await existing.getState();
              if (state === 'completed' || state === 'failed') {
                const saved = readDelivery(existing.data);
                if (existing.name === 'execute' && saved && jobId(saved) === id) {
                  await existing.retry(state);
                } else {
                  // Recreate a corrupt delivery from PostgreSQL without retrying its payload.
                  await existing.remove();
                  await queue.add('execute', payload, { jobId: id });
                }
              }
            }
            await this.operations.deferDispatch(
              row,
              new Date(Date.now() + Math.max(10_000, this.config.reconcileMs)),
            );
          }
          if (Date.now() >= this.nextMetricsAt) {
            for (const [kind, queue] of Object.entries(this.queues)) {
              const counts = await queue.getJobCounts(
                'waiting',
                'active',
                'delayed',
                'completed',
                'failed',
              );
              this.logger.log({ event: 'queue_counts', queue: queue.name, kind, ...counts });
            }
            this.nextMetricsAt = Date.now() + 60_000;
          }
        }
      } catch (error) {
        this.logger.warn({
          event: 'reconciliation_failed',
          errorType: error instanceof Error ? error.name : 'unknown',
        });
      }
      try {
        await delay(this.config.reconcileMs, undefined, { signal });
      } catch (error) {
        if (!isStopping()) throw error;
      }
    }
  }
}
