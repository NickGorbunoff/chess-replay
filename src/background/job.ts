import { AnalyzerError } from '../analysis/analysis-contract.js';
import type { OperationKind } from '../generated/prisma/client.js';

export const queueNames: Record<OperationKind, string> = {
  ANALYSIS: 'game-analysis',
  GENERATION: 'puzzle-generation',
};

export interface Delivery {
  version: 1;
  operationId: string;
  delivery: number;
}

export function readDelivery(data: unknown): Delivery | undefined {
  if (
    typeof data !== 'object' ||
    data === null ||
    !('version' in data) ||
    data.version !== 1 ||
    !('operationId' in data) ||
    typeof data.operationId !== 'string' ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(data.operationId) ||
    !('delivery' in data) ||
    typeof data.delivery !== 'number' ||
    !Number.isSafeInteger(data.delivery) ||
    data.delivery < 0 ||
    data.delivery > 2_147_483_647
  )
    return;
  return { version: 1, operationId: data.operationId, delivery: data.delivery };
}

export function jobId({ operationId, delivery }: Delivery) {
  return `${operationId}-${delivery}`;
}

export class ExecutionError extends Error {
  constructor(
    readonly code: 'invalid_configuration' | 'worker_interrupted' | 'execution_timeout',
    options?: ErrorOptions,
  ) {
    super(code, options);
  }
}

const retryable = new Set([
  'database_error',
  'analyzer_unavailable',
  'analyzer_failed',
  'analyzer_timeout',
  'analysis_cancelled',
  'worker_interrupted',
  'execution_timeout',
]);

export function canRetry(code: string | null) {
  return code !== null && retryable.has(code);
}

export function executionFailure(error: unknown) {
  if (error instanceof AnalyzerError || error instanceof ExecutionError) return error.code;
  return 'database_error';
}

export function retryDelayMs(base: number, attempts: number, random = Math.random()) {
  return Math.round(Math.min(300_000, base * 2 ** (attempts - 1)) * (0.8 + random * 0.2));
}
