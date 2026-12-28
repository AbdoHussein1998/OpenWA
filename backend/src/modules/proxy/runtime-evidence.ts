import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { EntityManager } from 'typeorm';
import { Session } from '../session/entities/session.entity';
import { RuntimeBinding } from './entities/runtime-binding.entity';
import { SessionRuntimeAttempt } from './entities/session-runtime-attempt.entity';
import { isSupportedRetirementAttemptId } from './domain/proxy-retirement-policy';

export interface ExitEvidence {
  incarnation: string;
  container: string;
  daemon: string;
  started: number;
  finished: number;
  observed: number;
}
export function validEvidence(e: ExitEvidence, incarnation: string, now = Date.now()) {
  return (
    !!e &&
    e.incarnation === incarnation &&
    typeof e.container === 'string' &&
    /^[0-9a-f]{64}$/.test(e.container) &&
    typeof e.daemon === 'string' &&
    !!e.daemon &&
    e.daemon.length <= 128 &&
    [e.started, e.finished, e.observed].every(Number.isSafeInteger) &&
    e.started > 0 &&
    e.started < e.finished &&
    e.finished <= e.observed &&
    e.observed <= now &&
    now - e.observed <= 86400000
  );
}
// The host owns this read-only mount. Never accept a path or evidence in an HTTP request.
export function readOnlyEvidenceMount(info: string) {
  const mounts = info
    .split('\n')
    .map(line => line.split(' '))
    .filter(fields => fields[4] === '/run/openwa-exits');
  return mounts.length === 1 && mounts[0][5]?.split(',').includes('ro') === true;
}
export async function readExit(owner: string | null): Promise<ExitEvidence | undefined> {
  if (
    !owner ||
    !/^runtime:[0-9a-f-]{36}$/.test(owner) ||
    !['observe', 'verified'].includes(process.env.SESSION_RECOVERY_MODE ?? '')
  )
    return;
  const incarnation = owner.slice(8);
  try {
    if (!readOnlyEvidenceMount(await readFile('/proc/self/mountinfo', 'utf8'))) return;
    const {
      container,
      daemon,
      started,
      finished,
      observed,
      incarnation: observedId,
    } = JSON.parse(await readFile('/run/openwa-exits/' + incarnation + '.json', 'utf8'));
    if (observedId !== incarnation) return;
    const evidence = { incarnation, container, daemon, started, finished, observed };
    if (validEvidence(evidence, incarnation)) return evidence;
  } catch {
    /* Missing or invalid evidence never permits takeover. */
  }
}

export function revision(data: unknown) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}
export async function externalCandidate(
  manager: EntityManager,
  row: Session,
  history: SessionRuntimeAttempt[],
  e?: ExitEvidence,
) {
  if (
    !e ||
    row.lifecycleIntent !== 'RUN' ||
    row.everStarted !== true ||
    row.nodeId !== 'runtime:' + e.incarnation ||
    !validEvidence(e, e.incarnation) ||
    !row.claimedAt ||
    row.claimedAt.getTime() < e.started
  )
    return;
  const open = history.filter(a => !a.retiredAt);
  const a = open[0];
  if (
    open.length !== 1 ||
    a.runtimeKind !== 'chromium-direct' ||
    a.ownerId !== row.nodeId ||
    a.incarnation !== e.incarnation ||
    a.lifecycleGeneration !== row.lifecycleGeneration ||
    a.proxyConfigVersion !== row.proxyConfigVersion ||
    !['ACTIVE', 'RESERVED', 'RETIRING'].includes(a.state) ||
    !(a.reservedAt instanceof Date) ||
    a.reservedAt < row.claimedAt
  )
    return;
  const bindings = await manager
    .getRepository(RuntimeBinding)
    .find({ where: { attemptId: a.id }, order: { boundAt: 'DESC', browserId: 'DESC' } });
  if (
    !bindings.length ||
    bindings.some(
      b =>
        b.sessionId !== row.id ||
        b.incarnation !== a.incarnation ||
        b.fingerprint !== a.providerFingerprint ||
        !Number.isSafeInteger(Number(b.boundAt)) ||
        Number(b.boundAt) < a.reservedAt.getTime() ||
        Number(b.boundAt) > e.finished ||
        !isSupportedRetirementAttemptId('chromium-direct:' + b.browserId),
    )
  )
    return;
  const reference = 'chromium-direct:' + bindings[0].browserId;
  if (a.state === 'RETIRING' ? a.retirementReference !== reference : a.retirementReference !== null) return;
  return { attempt: a, reference, bindings };
}
