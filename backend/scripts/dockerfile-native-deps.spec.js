const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dockerfile = fs.readFileSync(path.join(__dirname, '..', 'Dockerfile'), 'utf8');

test('Docker build and production image both include the binding verifier', () => {
  const references = dockerfile.match(/scripts\/check-native-deps\.js/g) || [];
  assert.ok(references.length >= 3, 'must COPY into builder and production, and execute in production');
});

test('production install explicitly rebuilds the better-sqlite3 native binding after ignoring lifecycle scripts', () => {
  const install = dockerfile.indexOf('npm ci --omit=dev --ignore-scripts');
  const rebuild = dockerfile.indexOf('npm rebuild better-sqlite3 --foreground-scripts --ignore-scripts=false');
  const check = dockerfile.indexOf('node scripts/check-native-deps.js');
  const patches = dockerfile.indexOf('node scripts/patch-wwebjs-newsletter-preview.js');
  assert.ok(install >= 0 && install < rebuild);
  assert.ok(rebuild < check && check < patches);
  assert.match(dockerfile, /apt-get install -y --no-install-recommends python3 make g\+\+/);
});

test('builder and production use only the active npm manifests for dependency installation', () => {
  const stages = dockerfile.split(/^FROM /m).slice(1);
  assert.equal(stages.length, 2);
  for (const stage of stages) {
    assert.equal((stage.match(/^COPY package\.json package-lock\.json \.\/\s*$/gm) || []).length, 1);
    assert.ok(stage.indexOf('COPY package.json package-lock.json ./') < stage.indexOf('npm ci'));
    assert.doesNotMatch(stage, /^COPY .*package\*\.json/m);
  }
});

function withIgnoreFixture(change, verify) {
  const os = require('node:os');
  const { spawnSync } = require('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'docker-context-'));
  try {
    fs.mkdirSync(path.join(root, 'scripts'));
    for (const name of ['.dockerignore', 'Dockerfile.dockerignore', 'scripts/check-dockerignore.mjs']) {
      fs.copyFileSync(path.join(__dirname, '..', name), path.join(root, name));
    }
    change(root);
    const result = spawnSync(process.execPath, [path.join(root, 'scripts/check-dockerignore.mjs')], { encoding: 'utf8' });
    assert.ifError(result.error);
    verify(result);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('both Docker ignore files admit required inputs and exclude local artifacts', () => {
  withIgnoreFixture(() => {}, result => {
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\(\.dockerignore:/);
    assert.match(result.stdout, /\(Dockerfile\.dockerignore:/);
  });
});

test('context guard detects artifact leakage independently in each ignore file', () => {
  for (const name of ['.dockerignore', 'Dockerfile.dockerignore']) {
    withIgnoreFixture(root => {
      fs.appendFileSync(path.join(root, name), '\n!package-lock.backup.json\n');
    }, result => {
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes(`${name} does not reject 'package-lock.backup.json'`), result.stderr);
    });
  }
});

test('context guard detects hidden active lockfile and missing Dockerfile-specific ignore file', () => {
  withIgnoreFixture(root => {
    fs.appendFileSync(path.join(root, 'Dockerfile.dockerignore'), '\npackage-lock.json\n');
  }, result => {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Dockerfile\.dockerignore rejects 'package-lock\.json'/);
  });
  withIgnoreFixture(root => {
    fs.unlinkSync(path.join(root, 'Dockerfile.dockerignore'));
  }, result => {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Dockerfile\.dockerignore is missing/);
  });
});
