// Read-only cutover check for OpenWA's SQLite + local media layout.
// No server bootstrap, dotenv load, writes, uploads or deletes. See docs/storage/migration.md.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

async function digest(stream) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    hash.update(chunk);
  }
  return { bytes, sha256: hash.digest('hex') };
}

function references(database, planSessions) {
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=3000');
    if (planSessions) {
      return db
        .prepare(
          `
        WITH paths(prefix, key, owner) AS (
          SELECT 'chat-media/', mediaPath, sessionId FROM messages WHERE mediaPath IS NOT NULL
          UNION ALL SELECT 'statuses/', mediaPath, sessionId FROM status_updates WHERE mediaPath IS NOT NULL
        )
        SELECT prefix, key, owner, CASE WHEN s.id IS NOT NULL THEN 'active'
          WHEN t.sessionId IS NOT NULL THEN 'tombstone' ELSE 'unknown' END AS destination
        FROM paths LEFT JOIN sessions s ON s.id = paths.owner
        LEFT JOIN session_tombstones t ON t.sessionId = paths.owner
      `,
        )
        .all();
    }
    return db
      .prepare(
        "SELECT 'chat-media/' AS prefix, mediaPath AS key FROM messages WHERE mediaPath IS NOT NULL " +
          "UNION ALL SELECT 'statuses/', mediaPath FROM status_updates WHERE mediaPath IS NOT NULL",
      )
      .all();
  } finally {
    db.close();
  }
}

// Only the standard generated layout is automatically eligible. Flag other layouts for review.
export async function inventory(root, database, planSessions = false) {
  const issues = [];
  const rows = references(database, planSessions);
  const refs = new Set();
  const destinations = new Map();
  for (const { prefix, key, owner, destination } of rows) {
    if (typeof key !== 'string' || !key.startsWith(prefix)) issues.push(['unexpectedReference', key]);
    if (refs.has(key)) issues.push(['sharedReference', key]);
    refs.add(key);
    if (!planSessions) continue;
    if (
      typeof owner !== 'string' ||
      !/^[\w-]+$/.test(owner) ||
      typeof key !== 'string' ||
      !key.startsWith(prefix + owner + '/')
    ) {
      issues.push(['ownerMismatch', key]);
    } else if (destination === 'unknown') {
      issues.push(['unknownSession', key]);
    } else if (destination === 'tombstone' && prefix === 'statuses/') {
      issues.push(['deletedSessionStatus', key]);
    } else {
      // Preview only. Buckets are logical labels and the runtime still uses media/.
      destinations.set(key, {
        destination,
        objectKey: 'whatssapp/sessions/' + owner + '/data/' + prefix + key.split('/').at(-1),
      });
    }
  }
  const entries = new Map();
  if (!(await lstat(root)).isDirectory()) throw new Error('Expected a media directory');
  async function walk(dir, prefix) {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const key = prefix + item.name;
      const path = join(dir, item.name);
      if (item.isDirectory() && prefix.split('/').length <= 2 && /^[\w-]+$/.test(item.name)) {
        await walk(path, key + '/');
      } else if (item.isFile() && /^(chat-media|statuses)\/[\w-]+\/[\w-]+\.[a-zA-Z0-9]+$/.test(key)) {
        const data = await digest(createReadStream(path));
        if (data.bytes === 0) issues.push(['empty', key]);
        if (!refs.has(key)) issues.push(['unreferenced', key]);
        entries.set(key, data);
      } else {
        issues.push(['unexpectedPathOrLink', key]);
      }
    }
  }
  await walk(root, '');
  for (const key of refs) if (!entries.has(key)) issues.push(['missingLocal', key]);
  if (!entries.size) issues.push(['emptySource']);
  return { entries, issues, references: rows.length, destinations };
}

export async function compare(entries, list, get) {
  const issues = [];
  const seen = new Set();
  for await (const { Key, Size } of list) {
    const key = Key?.startsWith('media/') ? Key.slice(6) : undefined;
    const expected = entries.get(key);
    if (!expected || seen.has(key)) {
      issues.push(['unexpectedRemote', Key]);
      continue;
    }
    seen.add(key);
    if (Size !== expected.bytes) {
      issues.push(['wrongSize', key]);
      continue;
    }
    const data = await digest(await get(Key));
    if (data.bytes !== expected.bytes || data.sha256 !== expected.sha256) issues.push(['wrongContent', key]);
  }
  for (const key of entries.keys()) if (!seen.has(key)) issues.push(['missingRemote', key]);
  return issues;
}

export async function verifyAws(entries, [Bucket, region, ExpectedBucketOwner, profile]) {
  if (
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(Bucket) ||
    !/^[a-z0-9-]+$/.test(region) ||
    !/^\d{12}$/.test(ExpectedBucketOwner) ||
    !profile
  )
    throw new Error('Invalid target');
  const { S3Client, paginateListObjectsV2, GetObjectCommand } = await import('@aws-sdk/client-s3');
  const client = new S3Client({ region, profile, ignoreConfiguredEndpointUrls: true });
  const scope = { Bucket, ExpectedBucketOwner };
  async function* list() {
    for await (const page of paginateListObjectsV2({ client }, { ...scope, Prefix: 'media/' })) {
      yield* page.Contents ?? [];
    }
  }
  try {
    return await compare(
      entries,
      list(),
      async Key => (await client.send(new GetObjectCommand({ ...scope, Key }))).Body,
    );
  } finally {
    client.destroy();
  }
}

async function main(args) {
  const details = args.at(-1) === '--details';
  if (details) args.pop();
  const [mode, root, database, ...target] = args;
  const planSessions = mode === 'plan-sessions';
  if (
    !root ||
    !database ||
    !(((mode === 'inventory' || planSessions) && !target.length) || (mode === 'verify' && target.length === 4))
  ) {
    console.error(
      'inventory ROOT SQLITE [--details] | plan-sessions ROOT SQLITE [--details] | verify ROOT SQLITE BUCKET REGION OWNER_ACCOUNT_ID PROFILE [--details]',
    );
    process.exitCode = 2;
    return;
  }
  const { entries, issues, references, destinations } = await inventory(root, database, planSessions);
  const manifest = [...entries.keys()].sort().map(key => ({ key, ...entries.get(key), ...destinations.get(key) }));
  const planned = { active: 0, tombstone: 0 };
  if (planSessions) for (const entry of manifest) if (entry.destination) planned[entry.destination]++;
  const localIssues = issues.length;
  if (!localIssues && mode === 'verify') issues.push(...(await verifyAws(entries, target)));
  const counts = {};
  for (const [reason] of issues) counts[reason] = (counts[reason] ?? 0) + 1;
  console.log(
    JSON.stringify(
      {
        mode,
        ...(planSessions ? { planned } : {}),
        references,
        files: entries.size,
        bytes: manifest.reduce((sum, row) => sum + row.bytes, 0),
        manifestSHA256: createHash('sha256').update(JSON.stringify(manifest)).digest('hex'),
        remoteChecked: mode === 'verify' && !localIssues,
        issues: counts,
        passed: !issues.length,
        ...(details ? { manifest, exceptions: issues } : {}),
      },
      null,
      2,
    ),
  );
  if (issues.length) process.exitCode = 1;
}

if (process.argv[1] === '-' || (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(
      'Verification incomplete. Check inputs, access and connectivity.',
      error.name,
      error.code ?? '',
      error.$metadata?.httpStatusCode ?? '',
    );
    process.exitCode = 2;
  });
}
