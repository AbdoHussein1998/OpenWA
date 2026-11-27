import { useEffect, useRef, useState } from 'react';
import { getLogJson } from '../../../services/operationalLogs';

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'Logging request failed';
}

interface ReadResult<T> { key: string; data?: T; error?: string }
/** Do not cache privileged evidence in the shared dashboard query cache. */
export function useLogRead<T>(path: string | null, revision: number) {
  const key = path === null ? null : JSON.stringify([path, revision]);
  const [result, setResult] = useState<ReadResult<T>>();
  useEffect(() => {
    if (!path || key === null) return;
    const controller = new AbortController();
    void getLogJson<T>(path, controller.signal).then(data => {
      if (!controller.signal.aborted) setResult({ key, data });
    }, error => {
      if (!controller.signal.aborted) setResult({ key, error: message(error) });
    });
    return () => controller.abort();
  }, [path, key]);
  const current = result?.key === key ? result : undefined;
  return { data: current?.data, error: current?.error, loading: key !== null && !current };
}

/** Serialize user actions; cancellation is client-side, not a server rollback. */
export function useLogAction() {
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  useEffect(() => () => { active.current?.abort(); active.current = null; }, []);
  async function run(action: (signal: AbortSignal) => Promise<void>, success: string, onSuccess?: () => void) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true); setError(undefined); setNotice(undefined);
    try {
      await action(controller.signal);
      if (!controller.signal.aborted) { setNotice(success); onSuccess?.(); }
    } catch (error) {
      if (!controller.signal.aborted) setError(message(error));
    } finally {
      if (active.current === controller) { active.current = null; setBusy(false); }
    }
  }
  return { busy, error, notice, run };
}
