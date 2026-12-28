import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, basename } from 'node:path';

const invalid = () => new Error('BROWSER_PROFILE_IDENTITY_UNVERIFIED');
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

async function readSmallFile(file: string) {
  const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw invalid();
  return fs.readFile(file, 'utf8');
}

// Publish complete files exclusively. Two different sessions may initialize
// the storage id simultaneously. Neither may replace the winner's identity.
async function publish(file: string, data: string) {
  const tmp = file + '.' + randomUUID();
  await fs.writeFile(tmp, data, {flag:'wx', mode:0o600});
  try {
    await fs.link(tmp, file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
  } finally {
    await fs.unlink(tmp);
  }
}

/** Inspection is read-only. Only the exclusive lease holder may enroll a profile.
 * This is an accidental misrouting guard, never evidence that a browser exited. */
export async function profileIdentity(root: string, directory: string, sessionId: string, enroll = false) {
  if (!uuid.test(sessionId)) throw invalid();
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw invalid();
  const nodeId = process.env.NODE_ID?.trim() || hostname().toLowerCase();
  const volume = join(root, '.openwa-storage-id');
  const file = join(directory, '.openwa-profile.json');
  let storageId = await readSmallFile(volume);
  let marker = await readSmallFile(file);
  if (storageId !== undefined && !uuid.test(storageId)) throw invalid();
  if (!storageId && marker !== undefined) throw invalid();
  if (marker === undefined && !enroll) return 'legacy' as const;
  if (!storageId && enroll) {
    await publish(volume, randomUUID());
    storageId = await readSmallFile(volume);
  }
  if (!storageId || !uuid.test(storageId)) throw invalid();
  const expected = {sessionId, sessionName:basename(directory), storageId, nodeId, engine:'whatsapp-web.js'};
  if (marker === undefined && enroll) {
    await publish(file, JSON.stringify(expected));
    marker = await readSmallFile(file);
  }
  if (!marker) throw invalid();
  let actual;
  try { actual = JSON.parse(marker); } catch { throw invalid(); }
  if (Object.entries(expected).some(([key,value]) => actual?.[key] !== value)) throw invalid();
  return 'verified' as const;
}
