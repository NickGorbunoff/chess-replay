import { useEffect, useEffectEvent, useState } from 'react';
import { describeError } from './client';
import type { OperationStatus } from './contracts';

const configured = Number(import.meta.env.VITE_JOB_POLL_MS);
const interval =
  Number.isFinite(configured) && configured >= 250 && configured <= 30_000 ? configured : 1_000;

export function pending(status: OperationStatus | undefined) {
  return status === 'QUEUED' || status === 'RUNNING' || status === 'RETRYING';
}

export function useOperationPolling<T extends { status: OperationStatus }>(
  id: string | undefined,
  status: OperationStatus | undefined,
  read: (id: string, signal: AbortSignal) => Promise<T>,
  update: (result: T) => void,
) {
  const [problem, setProblem] = useState<{ id: string; message: string }>();
  const load = useEffectEvent(read);
  const onUpdate = useEffectEvent(update);
  const enabled = pending(status);
  useEffect(() => {
    if (!id || !enabled) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let backoff = interval;

    async function poll(operationId: string) {
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
        const result = await load(operationId, signal);
        if (controller.signal.aborted) return;
        setProblem(undefined);
        onUpdate(result);
        if (!pending(result.status)) return;
        backoff = interval;
      } catch (error) {
        if (controller.signal.aborted) return;
        setProblem({ id: operationId, message: describeError(error) });
        backoff = Math.min(30_000, backoff * 2);
      }
      timer = setTimeout(() => void poll(operationId), backoff);
    }

    timer = setTimeout(() => void poll(id), interval);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [id, enabled]);
  return enabled && id === problem?.id ? problem?.message : undefined;
}
