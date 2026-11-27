'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const installed = path.join(root, 'node_modules', 'whatsapp-web.js');
const read = relative => fs.readFileSync(path.join(installed, relative), 'utf8');

// These are read-only source regression checks for the reviewed upstream implementation.
// They do not prove WhatsApp server-side behavior; live block/unblock and messaging tests remain required.
// On an upstream upgrade, review the implementation before changing these assertions.
test('installed whatsapp-web.js matches the active lockfile', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  const version = JSON.parse(read('package.json')).version;
  assert.equal(version, lock.packages['node_modules/whatsapp-web.js'].version);
});

test('upstream normalizes message IDs without a local backport', () => {
  assert.match(read('src/structures/Base.js'), /static\s+_normalizeId\s*\(/);
  assert.match(read('src/structures/Message.js'), /this\.id\s*=\s*Base\._normalizeId\(data\.id\)/);
});

test('upstream block and unblock use LID resolution and direct block actions', () => {
  const source = read('src/structures/Contact.js');
  const block = source.match(/async block\(\)\s*\{([\s\S]*?)\n    \}/)?.[1];
  const unblock = source.match(/async unblock\(\)\s*\{([\s\S]*?)\n    \}/)?.[1];
  assert.ok(block, 'block() implementation missing');
  assert.ok(unblock, 'unblock() implementation missing');
  for (const body of [block, unblock]) {
    assert.doesNotMatch(body, /getContactToBlockOnlyUseIfNoAssociatedChat/);
    assert.match(body, /\.isLid\(\)/);
    assert.match(body, /getAlternateUserWid\(contact\.id\)/);
    assert.match(body, /WAWebBlockContactAction/);
  }
  assert.match(block, /\.blockContact\s*\(/);
  assert.match(block, /blockEntryPoint:\s*['"]ChatListBlock['"]/);
  assert.match(unblock, /\.unblockContact\s*\(/);
});


test('installed Client.js retains native readiness and the local bridge marker', () => {
  const { patchModernClient } = require('./patch-wwebjs-ready-sync');
  const original = read('src/Client.js');
  const result = patchModernClient(original);
  assert.equal(result.skipped, true, 'postinstall must have applied the bridge marker');
});
