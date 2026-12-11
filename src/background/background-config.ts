export function readBackgroundConfig(env = process.env) {
  function integer(name: string, fallback: number, max: number) {
    const raw = env[name] ?? String(fallback);
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || value < 1 || value > max) {
      throw new Error(`${name} must be an integer from 1 to ${max}`);
    }
    return value;
  }

  const url = URL.parse(env.REDIS_URL ?? 'redis://127.0.0.1:6379');
  if (!url || !url.hostname || !['redis:', 'rediss:'].includes(url.protocol)) {
    throw new Error('REDIS_URL must be a Redis URL with a host');
  }
  const prefix = env.QUEUE_PREFIX ?? 'chessreplay';
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(prefix))
    throw new Error('QUEUE_PREFIX must contain letters, numbers, underscores, or hyphens');

  return {
    redisUrl: url.href,
    prefix,
    analysisConcurrency: integer('ANALYSIS_WORKER_CONCURRENCY', 1, 16),
    generationConcurrency: integer('GENERATION_WORKER_CONCURRENCY', 1, 16),
    attempts: integer('JOB_MAX_ATTEMPTS', 3, 10),
    backoffMs: integer('JOB_BACKOFF_MS', 2_000, 60_000),
    reconcileMs: integer('JOB_RECONCILE_MS', 1_000, 30_000),
    shutdownMs: integer('WORKER_SHUTDOWN_MS', 15_000, 300_000),
    generationTimeoutMs: integer('GENERATION_TIMEOUT_MS', 60_000, 900_000),
  };
}
