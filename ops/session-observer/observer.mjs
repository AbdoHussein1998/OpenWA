// Run independently on a qualified Docker host while the API is still alive.
// Never stop, signal or remove the observed container.
import { execFileSync } from 'node:child_process';
import { writeFileSync, renameSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
const [container, dir] = process.argv.slice(2);
if (!/^[a-f0-9]{64}$/.test(container) || !dir || !isAbsolute(dir))
  throw Error('Expected full Docker ID and absolute evidence directory');
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 5000 }).trim();
const inspect = () => JSON.parse(docker('inspect', '--type', 'container', container))[0];
const host = () => docker('info', '--format', '{{.ID}}');
const daemon = host();
const initial = inspect();
if (
  !daemon ||
  initial.Id !== container ||
  initial.State.Status !== 'running' ||
  initial.HostConfig.Privileged ||
  initial.HostConfig.PidMode ||
  initial.Mounts.some((m) => (m.Destination === '/tmp' && m.Type !== 'tmpfs') || m.Destination === '/') ||
  !initial.Mounts.some((m) => m.Destination === '/run/openwa-exits' && !m.RW)
)
  throw Error('Unsupported execution boundary');
const started = Date.parse(initial.State.StartedAt);
const markers = docker(
  'exec',
  container,
  'node',
  '-e',
  'console.log(JSON.stringify(require("fs").readdirSync("/tmp").filter(n=>n.startsWith("openwa-incarnation-"))))',
);
const names = JSON.parse(markers);
if (names.length !== 1) throw Error('Missing or ambiguous incarnation marker');
const incarnation = names[0].slice('openwa-incarnation-'.length);
if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(incarnation)) throw Error('Invalid incarnation');
for (;;) {
  const current = inspect();
  if (
    current.Id !== container ||
    current.State.StartedAt !== initial.State.StartedAt ||
    current.RestartCount !== initial.RestartCount
  )
    throw Error('Execution changed before verification');
  if (
    current.State.Status === 'exited' &&
    !current.State.Running &&
    !current.State.Restarting &&
    current.State.Pid === 0
  ) {
    const finished = Date.parse(current.State.FinishedAt);
    const observed = Date.now();
    if (!(started < finished && finished <= observed) || host() !== daemon) throw Error('Invalid exit evidence');
    const file = join(dir, incarnation + '.json');
    writeFileSync(file + '.tmp', JSON.stringify({ daemon, container, incarnation, started, finished, observed }), {
      flag: 'wx',
      mode: 0o640,
    });
    renameSync(file + '.tmp', file);
    break;
  }
  if (current.State.Status !== 'running') throw Error('Execution state unknown');
  await wait(1000);
}
