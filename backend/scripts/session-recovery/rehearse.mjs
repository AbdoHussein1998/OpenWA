// Disposable Docker project. Never take a database URL, volume or project name from the caller.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const cwd = fileURLToPath(new URL('../../', import.meta.url));
const savedProfile = process.argv.length === 3 && process.argv[2] === '--saved-profile';
if ((!savedProfile && process.argv.length !== 2) || process.env.DOCKER_HOST || process.env.DOCKER_CONTEXT || process.env.COMPOSE_FILE)
  throw Error('Use the local Docker context and no overrides');
const env = { ...process.env, RECOVERY_TEST_PASSWORD: randomUUID(), COMPOSE_DISABLE_ENV_FILE: '1' };
const run = (cmd, args) =>
  execFileSync(cmd, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
const host = run('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
if (!/^(npipe|unix):/.test(host)) throw Error('Remote Docker is unsupported');
const project = 'recovery-test-' + randomUUID();
const compose = (...args) =>
  run('docker', ['compose', '-p', project, '-f', 'scripts/session-recovery/compose.test.yml', ...args]);
try {
  compose('up', '-d', '--wait', '--wait-timeout', '90');
  const address = compose('port', 'fixture', '5432').match(/^127[.]0[.]0[.]1:(\d+)$/);
  if (!address) throw Error('Expected an isolated loopback port');
  for (const key of Object.keys(env)) if (key.startsWith('DATABASE_') || key.startsWith('PG')) delete env[key];
  Object.assign(env, {
    DATABASE_TYPE: 'postgres',
    DATABASE_HOST: '127.0.0.1',
    DATABASE_PORT: address[1],
    DATABASE_USERNAME: 'postgres',
    DATABASE_NAME: 'recovery_fixture',
    DATABASE_PASSWORD: env.RECOVERY_TEST_PASSWORD,
    SESSION_RECOVERY_MODE: 'off',
    NODE_ENV: 'test',
  });
  console.log(
    run(process.execPath, [
      'node_modules/jest/bin/jest.js',
      '--runInBand',
      '--silent',
      'session-runtime-attempt.integration',
      '-t',
      savedProfile ? 'exact external|controlled restart|same-node|missing-profile|pre-launch reservation' :
      'independent workers|exact external|delayed restore|expired foreign|tracks repeated|retirement after|worker death|same-node|missing-profile|pre-launch reservation',
    ]),
  );
} finally {
  compose('down', '-v');
}
