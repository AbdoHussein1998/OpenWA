// Development artifacts only; not a package installer or admission attestor.
// Usage: node build-fixtures.cjs <new-output-directory>
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const output = process.argv[2];
if (!output || process.argv.length !== 3) throw Error('Specify a new output directory');
const root = path.resolve(output);
fs.mkdirSync(root, { mode: 0o700 }); // refuse existing output, never overwrite
const artifacts = [];
for (const os of ['linux', 'windows']) for (const arch of ['amd64', 'arm64']) {
  const name = `scope-fixture-${os}-${arch}${os === 'windows' ? '.exe' : ''}`;
  const destination = path.join(root, name);
  const result = spawnSync('go', ['build', '-trimpath', '-buildvcs=false', '-o', destination, './cmd/scope-fixture'], {
    cwd: __dirname, env: { ...process.env, GOOS: os, GOARCH: arch, CGO_ENABLED: '0', GOWORK: 'off', GOFLAGS: '', GOTOOLCHAIN: 'local', GOPROXY: 'off' }, stdio: 'inherit', shell: false,
  });
  if (result.error || result.status !== 0) throw Error(`Fixture build failed for ${os}/${arch}; output is incomplete`);
  artifacts.push({ name, os, arch, sha256: createHash('sha256').update(fs.readFileSync(destination)).digest('hex') });
}
fs.writeFileSync(path.join(root, 'fixture-checksums.json'), JSON.stringify({ developmentOnly: true, artifacts }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
