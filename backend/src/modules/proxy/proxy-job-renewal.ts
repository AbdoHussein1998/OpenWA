import { recordProxyMetric } from '../../common/metrics/proxy-metrics';
/** Keep the exact claim alive while retiring a runtime. A lost lease never authorizes
 * publication; an already-started close is allowed to settle (not interrupted/restarted).
 * A hanging database renewal cannot make the claim safe; caller still needs bounded DB I/O. */
export async function withProxyJobRenewal<T>(renew: () => Promise<void>, retire: () => Promise<T>, intervalMs = 15_000): Promise<T> {
  const renewObserved = async (): Promise<void> => {
    try { await renew(); } catch (error) { recordProxyMetric('lease_renewal_failed'); throw error; }
  };
  await renewObserved(); // No runtime I/O under a lost claim.
  let pending: Promise<void> | undefined;
  let lost = false;
  const timer = setInterval(() => {
    if (pending || lost) return;
    pending = Promise.resolve().then(renewObserved).catch(() => { lost = true; }).finally(() => { pending = undefined; });
  }, intervalMs);
  timer.unref?.();
  let result: T;
  try { result = await retire(); }
  finally { clearInterval(timer); await pending; }
  if (lost) throw new Error('PROXY_JOB_LEASE_LOST');
  await renewObserved(); // Terminal store still performs its own lease/generation CAS.
  return result;
}
