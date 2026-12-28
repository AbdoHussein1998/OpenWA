import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { workerConnectionOptions } from '../modules/queue/redis-connection';

describe('loadEnvironment', () => {
  let envBackup: NodeJS.ProcessEnv;
  const tempDirs: string[] = [];

  // Create an isolated working directory, write the given files into it (paths relative to the dir),
  // and point process.cwd() at it. The loader reads `.env` / `data/.env.generated` from process.cwd(),
  // so this drives it without touching the real project tree.
  const makeTempCwd = (files: Record<string, string>): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-hakim-loadenv-'));
    tempDirs.push(dir);
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    jest.spyOn(process, 'cwd').mockReturnValue(dir);
    return dir;
  };

  // The loader runs as a side effect on import; resetModules forces a fresh evaluation each call so a
  // test's mocked cwd/env is in effect when it runs (the spec never imports it statically, so it never
  // runs against the real project tree).
  // require() (not dynamic import()) so the relative specifier doesn't trip TS2835 under
  // moduleResolution:nodenext; jest.resetModules() above still forces a fresh module evaluation.
  const runLoader = (): void => {
    jest.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./load-env');
  };

  beforeEach(() => {
    envBackup = { ...process.env };
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in envBackup)) delete process.env[key];
    }
    Object.assign(process.env, envBackup);
    jest.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates production settings in the data volume without a project env file', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.NODE_URL;
    delete process.env.BROWSER_PACKAGE_CLUSTER_MODE;
    process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED = '';
    process.env.SESSION_RECOVERY_MODE = '';
    const dir = makeTempCwd({});
    runLoader();
    const file = path.join(dir, 'data/.env.generated');
    const generated = fs.readFileSync(file, 'utf8');
    expect(generated).toContain('NODE_ENV=production');
    expect(generated).toContain('DATABASE_SYNCHRONIZE=false');
    expect(generated).toContain('MAIN_DATABASE_SYNCHRONIZE=false');
    expect(process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED).toBe('true');
    expect(process.env.SESSION_RECOVERY_MODE).toBe('local-single-node');
    process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED = 'false';
    runLoader();
    expect(process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED).toBe('false');
    expect(fs.readFileSync(file, 'utf8')).toBe(generated);
  });

  it('keeps SESSION_RECOVERY_MODE=off when runtime tracking is explicitly disabled on first run', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.NODE_URL;
    delete process.env.BROWSER_PACKAGE_CLUSTER_MODE;
    process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED = 'false';
    process.env.SESSION_RECOVERY_MODE = '';
    const dir = makeTempCwd({});
    runLoader();
    const generated = fs.readFileSync(path.join(dir, 'data/.env.generated'), 'utf8');
    expect(generated).toContain('SESSION_RECOVERY_MODE=off');
    expect(process.env.SESSION_RECOVERY_MODE).toBe('off');
  });

  it('preserves a saved production configuration and explicit host settings', () => {
    process.env.NODE_ENV = 'production';
    process.env.SESSION_RECOVERY_MODE = 'off';
    process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED = '';
    const saved = 'SESSION_RECOVERY_MODE=observe\nPROXY_RUNTIME_ATTEMPTS_ENABLED=false\n';
    const dir = makeTempCwd({ 'data/.env.generated': saved });
    runLoader();
    expect(process.env.SESSION_RECOVERY_MODE).toBe('off');
    expect(process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED).toBe('false');
    expect(fs.readFileSync(path.join(dir, 'data/.env.generated'), 'utf8')).toBe(saved);
  });

  it.each([false, true])('handles older production volumes with cluster mode %s', cluster => {
    process.env.NODE_ENV = 'production';
    delete process.env.NODE_URL;
    process.env.BROWSER_PACKAGE_CLUSTER_MODE = String(cluster);
    delete process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED;
    delete process.env.SESSION_RECOVERY_MODE;
    const saved = 'DATABASE_TYPE=postgres\n';
    const dir = makeTempCwd({ 'data/.env.generated': saved });
    runLoader();
    expect(process.env.PROXY_RUNTIME_ATTEMPTS_ENABLED).toBe(cluster ? undefined : 'true');
    expect(process.env.SESSION_RECOVERY_MODE).toBe(cluster ? 'off' : 'local-single-node');
    expect(fs.readFileSync(path.join(dir, 'data/.env.generated'), 'utf8')).toBe(saved);
  });

  it('loads REDIS_HOST from a .env file so it reaches the webhook worker connection', () => {
    delete process.env.REDIS_HOST;
    makeTempCwd({ '.env': 'REDIS_HOST=redis.internal\n', 'data/.env.generated': '' });

    runLoader();

    expect(process.env.REDIS_HOST).toBe('redis.internal');
    expect(workerConnectionOptions().host).toBe('redis.internal');
  });

  it('lets a real process env value win over the .env file (precedence preserved)', () => {
    process.env.REDIS_HOST = 'host-from-process-env';
    makeTempCwd({
      '.env': 'REDIS_HOST=host-from-dotenv\n',
      'data/.env.generated': 'REDIS_HOST=host-from-generated\n',
    });

    runLoader();

    expect(process.env.REDIS_HOST).toBe('host-from-process-env');
    expect(workerConnectionOptions().host).toBe('host-from-process-env');
  });
});

describe('main.ts bootstrap order', () => {
  // The webhook Worker's @Processor connection/concurrency are read at module-import time. main.ts must
  // import the env loader FIRST so .env / .env.generated are populated before the module graph (which
  // includes that decorator) is evaluated — otherwise the worker freezes a pre-dotenv localhost Redis.
  // ES imports are hoisted, so this is an ordering invariant that a future reorder could silently break.
  it('imports ./config/load-env as its very first import', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../main.ts'), 'utf8');
    const firstImport = source.split('\n').find(line => /^\s*import\b/.test(line));

    expect(firstImport).toContain('./config/load-env');
  });
});
