import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { NativeSupervisorControl } from './native-supervisor-control';

/** Development-only exercise. Fixture output must never release a real profile
 * lease or authorize an uploaded browser. The caller retains recovery ownership. */
export async function exerciseNativeSupervisorFixture(child: ChildProcessWithoutNullStreams,
  timeoutMs = 15_000): Promise<Readonly<{ diagnosticPid: number }>> {
  const control = new NativeSupervisorControl(child, timeoutMs);
  await control.ready();
  const identity = await control.status();
  await control.stopAndVerify();
  return identity;
}
