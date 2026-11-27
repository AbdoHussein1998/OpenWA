'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('node:child_process');

const {
  applyReadySyncPatch,
  PATCH_ERROR_CODES,
  FLAG_INIT_FIND,
  FLAG_INIT_REPLACE,
  MODERN_SYNC_SIGNATURES,
} = require('./patch-wwebjs-ready-sync');

/**
 * Same contract as the sibling patcher specs: this patcher rewrites dependency-owned code, so it
 * must apply only to the exact source shape it knows, be idempotent, reject partial/unknown trees,
 * and never write a half-patched Client.js.
 */

function fakeWwjs(clientSource) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwjs-ready-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'Client.js'), clientSource);
  return { dir, clientFile: path.join(dir, 'src', 'Client.js') };
}

// Historical source shapes are regression fixtures, not supported patch targets.
const LEGACY_ATTACH = `                    await this.attachEventListeners();
                }`;
const LEGACY_SYNC = `            window
                .require('WAWebSocketModel')
                .Socket.on('change:hasSynced', () => {
                    window.onAppStateHasSyncedEvent();
                });`;
const LEGACY_PRISTINE = [FLAG_INIT_FIND, LEGACY_ATTACH, LEGACY_SYNC].join('\n');
const LEGACY_PATCHED = LEGACY_PRISTINE
  .replace(FLAG_INIT_FIND, FLAG_INIT_REPLACE)
  .replace('await this.attachEventListeners();', 'this.eventsAttached = false;\nawait this.attachEventListeners();\nthis.eventsAttached = true;')
  + "\nif (window.require('WAWebSocketModel').Socket.hasSynced) { window.onAppStateHasSyncedEvent(); }";

for (const [name, source] of [['pristine', LEGACY_PRISTINE], ['patched', LEGACY_PATCHED]]) {
  test(`rejects retired 1.34.7 ${name} source without writing`, () => {
    const { dir, clientFile } = fakeWwjs(source);
    assert.throws(() => applyReadySyncPatch(dir), error =>
      error.code === PATCH_ERROR_CODES.UNSUPPORTED_SHAPE && /native 1\.34\.8/.test(error.message));
    assert.equal(fs.readFileSync(clientFile, 'utf8'), source);
  });
}

test('reports a completely absent whatsapp-web.js package distinctly', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wwjs-ready-package-missing-'));
  const absentPackage = path.join(root, 'whatsapp-web.js');

  assert.throws(
    () => applyReadySyncPatch(absentPackage),
    error =>
      error instanceof Error &&
      error.code === PATCH_ERROR_CODES.PACKAGE_MISSING &&
      /package not found/.test(error.message),
  );
});

test('an installed package missing src/Client.js is fatal, not treated as package absence', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwjs-ready-target-missing-'));

  assert.throws(
    () => applyReadySyncPatch(dir),
    error =>
      error instanceof Error &&
      error.code === PATCH_ERROR_CODES.TARGET_MISSING &&
      /is installed but Client\.js was not found/.test(error.message),
  );
});

function installCliFixture(clientSource) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wwjs-ready-cli-'));
  fs.mkdirSync(path.join(root, 'scripts'));
  const script = path.join(root, 'scripts', 'patch-wwebjs-ready-sync.js');
  fs.copyFileSync(path.join(__dirname, 'patch-wwebjs-ready-sync.js'), script);

  if (clientSource !== undefined) {
    const clientDir = path.join(root, 'node_modules', 'whatsapp-web.js', 'src');
    fs.mkdirSync(clientDir, { recursive: true });
    fs.writeFileSync(path.join(clientDir, 'Client.js'), clientSource);
  }

  return { root, script };
}

test('CLI: unsupported installed Client.js exits 1 both bare and under --best-effort', () => {
  const { script } = installCliFixture('class Client {}\n');

  const bare = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(bare.status, 1, 'production install must fail on an unsupported installed tree');
  assert.match(bare.stderr, /unsupported Client\.js shape/);

  const bestEffort = spawnSync(process.execPath, [script, '--best-effort'], { encoding: 'utf8' });
  assert.equal(
    bestEffort.status,
    1,
    '--best-effort must not hide an unsupported installed whatsapp-web.js tree',
  );
  assert.match(bestEffort.stderr, /unsupported Client\.js shape/);
});

test('CLI: installed package missing Client.js exits 1 even under --best-effort', () => {
  const { root, script } = installCliFixture(undefined);
  fs.mkdirSync(path.join(root, 'node_modules', 'whatsapp-web.js'), { recursive: true });

  const bestEffort = spawnSync(process.execPath, [script, '--best-effort'], { encoding: 'utf8' });

  assert.equal(bestEffort.status, 1);
  assert.match(bestEffort.stderr, /is installed but Client\.js was not found/);
});

test('CLI: a completely absent whatsapp-web.js package is fatal bare but skippable under --best-effort', () => {
  const { script } = installCliFixture(undefined);

  const bare = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(bare.status, 1);
  assert.match(bare.stderr, /package not found/);

  const bestEffort = spawnSync(process.execPath, [script, '--best-effort'], { encoding: 'utf8' });
  assert.equal(bestEffort.status, 0);
  assert.match(bestEffort.stderr, /skipped/);
  assert.match(bestEffort.stderr, /package not found/);
});

const MODERN_ATTACH_MARK_FIND = `                        this.interface = new InterfaceController(this);
                        await this.attachEventListeners();
                    }`;
const MODERN_ATTACH_MARK_REPLACE = `                        this.interface = new InterfaceController(this);
                        // OpenWA: a bridge is usable only when all its listeners have attached.
                        this.eventsAttached = false;
                        await this.attachEventListeners();
                        this.eventsAttached = true;
                    }`;

// Upstream 1.34.8 uses the listener registry and hasSynced level-check itself.
const MODERN_PRISTINE = [
  `class Client {`,
  `    constructor() {`,
  FLAG_INIT_FIND,
  `    }`,
  `    async inject() {`,
  MODERN_ATTACH_MARK_FIND,
  ...MODERN_SYNC_SIGNATURES,
  `                    window.onAppStateHasSyncedEvent();`,
  `    }`,
  `}`,
].join('\n');

test('1.34.8: adds only bridge readiness markers, retaining native hasSynced guard', () => {
  const { dir, clientFile } = fakeWwjs(MODERN_PRISTINE);
  const result = applyReadySyncPatch(dir);
  const content = fs.readFileSync(clientFile, 'utf8');
  assert.equal(result.skipped, false);
  assert.match(result.note, /1\.34\.8/);
  assert.ok(content.includes(FLAG_INIT_REPLACE));
  assert.ok(content.includes(MODERN_ATTACH_MARK_REPLACE));
  for (const signature of MODERN_SYNC_SIGNATURES) {
    assert.equal(content.split(signature).length - 1, 1);
  }
  assert.equal(content.split('window.onAppStateHasSyncedEvent();').length - 1, 1, 'no second readiness replay');
  assert.doesNotMatch(content, /if \(window\.require\('WAWebSocketModel'\)\.Socket\.hasSynced\)/);
  const reset = content.indexOf('this.eventsAttached = false;', content.indexOf('this.interface ='));
  const attach = content.indexOf('await this.attachEventListeners();');
  const ready = content.indexOf('this.eventsAttached = true;');
  assert.ok(reset >= 0 && reset < attach && attach < ready);
});

test('1.34.8: second run is idempotent', () => {
  const { dir, clientFile } = fakeWwjs(MODERN_PRISTINE);
  applyReadySyncPatch(dir);
  const once = fs.readFileSync(clientFile, 'utf8');
  const twice = applyReadySyncPatch(dir);
  assert.equal(twice.skipped, true);
  assert.equal(fs.readFileSync(clientFile, 'utf8'), once);
});

test('1.34.8: changed native warm-session guard is rejected without writing', () => {
  const missingGuard = MODERN_PRISTINE.replace(MODERN_SYNC_SIGNATURES.at(-1), 'if (false) {');
  const { dir, clientFile } = fakeWwjs(missingGuard);
  assert.throws(
    () => applyReadySyncPatch(dir),
    error => error.code === PATCH_ERROR_CODES.UNSUPPORTED_SHAPE,
  );
  assert.equal(fs.readFileSync(clientFile, 'utf8'), missingGuard);
});

test('1.34.8: partly patched Client.js is rejected without writing', () => {
  const partial = MODERN_PRISTINE.replace(FLAG_INIT_FIND, FLAG_INIT_REPLACE);
  const { dir, clientFile } = fakeWwjs(partial);
  assert.throws(() => applyReadySyncPatch(dir), error => error.code === PATCH_ERROR_CODES.UNSUPPORTED_SHAPE);
  assert.equal(fs.readFileSync(clientFile, 'utf8'), partial);
});

// Regression: the real installation failed on 1.34.8 because the old match expected an
// exact three-line chunk, including indentation and the immediately following closing brace.
// The upstream readiness and bridge invariants must survive harmless layout differences.
test('1.34.8: accepts varied indentation and a comment between interface setup and attachment', () => {
  const variant = MODERN_PRISTINE.replace(
    MODERN_ATTACH_MARK_FIND,
    `                  this.interface = new InterfaceController(this);
                  // Upstream annotation or added documentation is not executable code.
                  await this.attachEventListeners();
              }`,
  );
  const { dir, clientFile } = fakeWwjs(variant);
  const result = applyReadySyncPatch(dir);
  const patched = fs.readFileSync(clientFile, 'utf8');
  assert.equal(result.skipped, false);
  assert.match(patched, /this\.eventsAttached = false;\n +await this\.attachEventListeners\(\);\n +this\.eventsAttached = true;/);
  assert.match(patched, /Upstream annotation/);
  assert.equal(applyReadySyncPatch(dir).skipped, true);
  assert.equal(fs.readFileSync(clientFile, 'utf8'), patched);
});

test('1.34.8: supports CRLF without converting the installed dependency file to LF', () => {
  const variant = MODERN_PRISTINE.replace(/\n/g, '\r\n');
  const { dir, clientFile } = fakeWwjs(variant);
  assert.equal(applyReadySyncPatch(dir).skipped, false);
  const content = fs.readFileSync(clientFile, 'utf8');
  assert.ok(content.includes('this.eventsAttached = false;\r\n'));
  assert.equal(/(^|[^\r])\n/.test(content), false, 'all lines should remain CRLF');
  assert.equal(applyReadySyncPatch(dir).skipped, true);
  assert.equal(fs.readFileSync(clientFile, 'utf8'), content);
});

test('1.34.8: refuses extra executable statements between interface and attachment', () => {
  const variant = MODERN_PRISTINE.replace(
    '                        await this.attachEventListeners();',
    '                        this.unsafeReconfiguration();\n                        await this.attachEventListeners();',
  );
  const { dir, clientFile } = fakeWwjs(variant);
  assert.throws(() => applyReadySyncPatch(dir), error => error.code === PATCH_ERROR_CODES.UNSUPPORTED_SHAPE);
  assert.equal(fs.readFileSync(clientFile, 'utf8'), variant);
});

test('1.34.8: refuses missing or repeated attachment calls and leaves input unchanged', () => {
  for (const variant of [
    MODERN_PRISTINE.replace('await this.attachEventListeners();', 'await somethingElse();'),
    MODERN_PRISTINE.replace('await this.attachEventListeners();', 'await this.attachEventListeners();\n                        await this.attachEventListeners();'),
  ]) {
    const { dir, clientFile } = fakeWwjs(variant);
    assert.throws(() => applyReadySyncPatch(dir), error => error.code === PATCH_ERROR_CODES.UNSUPPORTED_SHAPE);
    assert.equal(fs.readFileSync(clientFile, 'utf8'), variant);
  }
});

test('1.34.8: refuses a partial bridge marker even when other source anchors match', () => {
  const variant = MODERN_PRISTINE.replace(
    '                        await this.attachEventListeners();',
    '                        this.eventsAttached = false;\n                        await this.attachEventListeners();',
  );
  const { dir, clientFile } = fakeWwjs(variant);
  assert.throws(() => applyReadySyncPatch(dir), error => error.code === PATCH_ERROR_CODES.UNSUPPORTED_SHAPE);
  assert.equal(fs.readFileSync(clientFile, 'utf8'), variant);
});

test('1.34.8: refuses ambiguous mixed line endings without rewriting source', () => {
  const variant = MODERN_PRISTINE.replace(/\n/g, '\r\n').replace('class Client {\r\n', 'class Client {\n');
  const { dir, clientFile } = fakeWwjs(variant);
  assert.throws(() => applyReadySyncPatch(dir), error => error.code === PATCH_ERROR_CODES.UNSUPPORTED_SHAPE);
  assert.equal(fs.readFileSync(clientFile, 'utf8'), variant);
});

test('CLI: 1.34.8 with modified formatting installs under --best-effort and is idempotent', () => {
  const variant = MODERN_PRISTINE.replace(
    MODERN_ATTACH_MARK_FIND,
    '          this.interface = new InterfaceController(this);\n' +
      '          // harmless layout comment\n' +
      '          await this.attachEventListeners();\n' +
      '      }',
  );
  const { script, root } = installCliFixture(variant);
  const clientPath = path.join(root, 'node_modules', 'whatsapp-web.js', 'src', 'Client.js');
  const first = spawnSync(process.execPath, [script, '--best-effort'], { encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /bridge readiness marker applied/);
  const patched = fs.readFileSync(clientPath, 'utf8');
  const second = spawnSync(process.execPath, [script, '--best-effort'], { encoding: 'utf8' });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /skipped/);
  assert.equal(fs.readFileSync(clientPath, 'utf8'), patched);
});


test('1.34.8: rejects duplicate constructor anchors and mixed pristine/patched markers', () => {
  for (const replacement of [FLAG_INIT_FIND + '\n' + FLAG_INIT_FIND,
    FLAG_INIT_REPLACE + '\n' + FLAG_INIT_FIND]) {
    const variant = MODERN_PRISTINE.replace(FLAG_INIT_FIND, replacement);
    const { dir, clientFile } = fakeWwjs(variant);
    assert.throws(() => applyReadySyncPatch(dir), error => error.code === PATCH_ERROR_CODES.UNSUPPORTED_SHAPE);
    assert.equal(fs.readFileSync(clientFile, 'utf8'), variant);
  }
});

test('1.34.8: rejects duplicated native readiness signatures without rewriting', () => {
  const variant = MODERN_PRISTINE + '\n' + MODERN_SYNC_SIGNATURES.at(-1);
  const { dir, clientFile } = fakeWwjs(variant);
  assert.throws(() => applyReadySyncPatch(dir), error => error.code === PATCH_ERROR_CODES.UNSUPPORTED_SHAPE);
  assert.equal(fs.readFileSync(clientFile, 'utf8'), variant);
});
