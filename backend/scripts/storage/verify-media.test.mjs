import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { inventory, compare, verifyAws } from './verify-media.mjs';

const key = 'chat-media/session-a/clip.ogg';
const remote = { Key: 'media/' + key, Size: 3 };

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'openwa-inventory-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'media');
  await mkdir(join(root, 'chat-media', 'session-a'), { recursive: true });
  await writeFile(join(root, key), 'abc');
  const path = join(dir, 'snapshot.sqlite');
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE messages(mediaPath TEXT); CREATE TABLE status_updates(mediaPath TEXT)');
  db.prepare('INSERT INTO messages VALUES (?)').run(key);
  db.close();
  return { root, path };
}

test('exact path and bytes pass, regardless of download chunk boundaries', async t => {
  const { root, path } = await fixture(t);
  const { entries, issues } = await inventory(root, path);
  assert.deepEqual(issues, []);
  assert.deepEqual(
    await compare(entries, [remote], async name => {
      assert.equal(name, remote.Key);
      return Readable.from([Buffer.from('ab'), Buffer.from('c')]);
    }),
    [],
  );
});

test('detects a missing or double-prefixed remote key, same-size corruption and extra objects', async t => {
  const { root, path } = await fixture(t);
  const { entries } = await inventory(root, path);
  const get = async () => Readable.from([Buffer.from('xyz')]);
  assert.deepEqual(await compare(entries, [], get), [['missingRemote', key]]);
  assert.deepEqual(await compare(entries, [remote], get), [['wrongContent', key]]);
  assert.deepEqual(await compare(entries, [{ ...remote, Size: 4 }], get), [['wrongSize', key]]);
  const wrong = 'media/' + remote.Key;
  assert.deepEqual(await compare(entries, [{ Key: wrong }], get), [
    ['unexpectedRemote', wrong],
    ['missingRemote', key],
  ]);
});

test('refuses an unreferenced file, missing status and unrelated files', async t => {
  const { root, path } = await fixture(t);
  const db = new DatabaseSync(path);
  db.exec("DELETE FROM messages; INSERT INTO status_updates VALUES ('statuses/session-a/story.jpg')");
  db.close();
  await writeFile(join(root, 'anything.txt'), 'private');
  const { issues } = await inventory(root, path);
  assert.deepEqual(issues.map(([name]) => name).sort(), ['missingLocal', 'unexpectedPathOrLink', 'unreferenced']);
});

test('a failed direct read cannot pass as a verified object', async t => {
  const { root, path } = await fixture(t);
  const { entries } = await inventory(root, path);
  await assert.rejects(
    compare(entries, [remote], async () => {
      throw new Error('AccessDenied');
    }),
    /AccessDenied/,
  );
});

async function sessionFixture(t) {
  const { root, path } = await fixture(t);
  const db = new DatabaseSync(path);
  db.exec(`
    ALTER TABLE messages ADD COLUMN sessionId TEXT;
    ALTER TABLE status_updates ADD COLUMN sessionId TEXT;
    UPDATE messages SET sessionId = 'session-a';
    CREATE TABLE sessions(id TEXT PRIMARY KEY);
    CREATE TABLE session_tombstones(sessionId TEXT PRIMARY KEY);
    INSERT INTO session_tombstones VALUES ('session-a');
  `);
  db.close();
  return { root, path };
}

test('session plan preserves file names and prioritizes live ownership over a stale tombstone', async t => {
  const { root, path } = await sessionFixture(t);
  const deleted = await inventory(root, path, true);
  assert.deepEqual(deleted.issues, []);
  assert.deepEqual(deleted.destinations.get(key), {
    destination: 'tombstone',
    objectKey: 'whatssapp/sessions/session-a/data/chat-media/clip.ogg',
  });
  const db = new DatabaseSync(path);
  db.exec(
    "INSERT INTO sessions VALUES ('session-a'); INSERT INTO status_updates VALUES ('statuses/session-a/photo.jpg','session-a')",
  );
  db.close();
  await mkdir(join(root, 'statuses', 'session-a'), { recursive: true });
  await writeFile(join(root, 'statuses', 'session-a', 'photo.jpg'), 'photo');
  const live = await inventory(root, path, true);
  assert.deepEqual(live.issues, []);
  assert.equal(live.destinations.get(key).destination, 'active');
  assert.deepEqual(live.destinations.get('statuses/session-a/photo.jpg'), {
    destination: 'active',
    objectKey: 'whatssapp/sessions/session-a/data/statuses/photo.jpg',
  });
});

test('session plan flags cross-session paths, unknown owners and status data of deleted sessions', async t => {
  const { root, path } = await sessionFixture(t);
  const db = new DatabaseSync(path);
  db.exec(`
    UPDATE messages SET sessionId='session-b';
    INSERT INTO messages VALUES ('chat-media/lost/x.pdf','lost');
    INSERT INTO status_updates VALUES ('statuses/session-a/x.jpg','session-a');
  `);
  db.close();
  const { destinations, issues } = await inventory(root, path, true);
  assert.equal(destinations.size, 0);
  for (const reason of ['ownerMismatch', 'unknownSession', 'deletedSessionStatus']) {
    assert.ok(issues.some(([name]) => name === reason));
  }
});

test('AWS mode scopes every page and read to the expected bucket owner without contacting AWS', async t => {
  const { S3Client, ListObjectsV2Command, GetObjectCommand } = await import('@aws-sdk/client-s3');
  const { root, path } = await fixture(t);
  const { entries } = await inventory(root, path);
  const target = ['test-bucket', 'eu-west-1', '123456789012', 'test-profile'];
  const calls = [];
  t.mock.method(S3Client.prototype, 'send', async function (command) {
    assert.equal(command.input.Bucket, target[0]);
    assert.equal(command.input.ExpectedBucketOwner, target[2]);
    assert.equal(await this.config.region(), target[1]);
    if (command instanceof ListObjectsV2Command) {
      assert.equal(command.input.Prefix, 'media/');
      calls.push('list');
      if (!command.input.ContinuationToken) return { Contents: [], NextContinuationToken: 'second' };
      assert.equal(command.input.ContinuationToken, 'second');
      return { Contents: [remote] };
    }
    assert.ok(command instanceof GetObjectCommand);
    assert.equal(command.input.Key, remote.Key);
    calls.push('get');
    return { Body: Readable.from([Buffer.from('abc')]) };
  });
  assert.deepEqual(await verifyAws(entries, target), []);
  assert.deepEqual(calls, ['list', 'list', 'get']);
});

test('CLI hides paths by default and stops before a remote check when local evidence is incomplete', async t => {
  const { root, path } = await fixture(t);
  const script = fileURLToPath(new URL('./verify-media.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  const good = run('inventory', root, path);
  assert.equal(good.status, 0);
  assert.equal(JSON.parse(good.stdout).remoteChecked, false);
  assert.equal(good.stdout.includes(key), false);
  const db = new DatabaseSync(path);
  db.prepare('INSERT INTO messages VALUES (?)').run(key);
  db.close();
  await writeFile(join(root, key), '');
  const bad = run('verify', root, path, 'bad', 'bad', 'bad', 'bad', '--details');
  assert.equal(bad.status, 1);
  const result = JSON.parse(bad.stdout);
  assert.equal(result.remoteChecked, false);
  assert.equal(result.passed, false);
  assert.equal(result.manifest[0].key, key);
  assert.deepEqual(result.issues, { sharedReference: 1, empty: 1 });
  assert.equal(run('inventory').status, 2);
});
