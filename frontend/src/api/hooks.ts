import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { describeError } from './client';

type Load<T> =
  { status: 'loading' } | { status: 'ready'; data: T } | { status: 'error'; message: string };

export function useLoad<T>(key: string, load: (signal: AbortSignal) => Promise<T>) {
  const [revision, setRevision] = useState(0);
  const [record, setRecord] = useState<{ key: string; revision: number; result: Load<T> }>();
  const loadCurrent = useEffectEvent(load);
  useEffect(() => {
    const controller = new AbortController();
    const save = (result: Load<T>) => {
      if (!controller.signal.aborted) setRecord({ key, revision, result });
    };
    // Strict Mode cleans up its rehearsal effect before the request can start.
    queueMicrotask(() => {
      if (controller.signal.aborted) return;
      void loadCurrent(controller.signal).then(
        (data) => save({ status: 'ready', data }),
        (error: unknown) => save({ status: 'error', message: describeError(error) }),
      );
    });
    return () => controller.abort();
  }, [key, revision]);

  const result: Load<T> =
    record?.key === key && record.revision === revision ? record.result : { status: 'loading' };
  return { result, reload: () => setRevision((value) => value + 1) };
}

export function useAction() {
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(
    () => () => {
      request.current?.abort();
      request.current = null;
    },
    [],
  );

  function run<T>(
    action: (signal: AbortSignal) => Promise<T>,
    result: (value: T) => void,
    failure: (error: unknown) => void,
  ) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    void action(controller.signal)
      .then(
        (value) => {
          if (!controller.signal.aborted) result(value);
        },
        (error: unknown) => {
          if (!controller.signal.aborted) failure(error);
        },
      )
      .finally(() => {
        if (request.current === controller) {
          request.current = null;
          setBusy(false);
        }
      })
      .catch((error: unknown) => {
        console.error('ChessReplay action callback failed', {
          errorType: error instanceof Error ? error.name : 'unknown',
        });
      });
  }
  return { busy, run };
}
