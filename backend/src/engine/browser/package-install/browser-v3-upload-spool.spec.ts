import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { runSpoolRecovery } from './browser-v3-upload-spool-recovery';
import { BrowserV3UploadSpool, BrowserV3UploadStorage } from './browser-v3-upload-spool';

describe('V3 cross-worker upload spool', () => {
  it('never exceeds configured concurrent slots across two independent instances', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-spool-test-'));
    try {
      fs.chmodSync(root, 0o700);
      const a = new BrowserV3UploadSpool({ root, slots: 1, maxUploadBytes: 1024 });
      const b = new BrowserV3UploadSpool({ root, slots: 1, maxUploadBytes: 1024 });
      const claimed = a.claim();
      assert.throws(() => b.claim(), (err: any) => err.code === 'UPLOAD_SPOOL_FULL');
      assert.throws(() => b.release(claimed.location, claimed.slot, '00000000-0000-4000-8000-000000000001'),
        (err: any) => err.code === 'UPLOAD_SPOOL_INVALID_RECEIPT');
      assert.throws(() => b.release(path.join(root, '00000000-0000-4000-8000-000000000001.zip'), claimed.slot, '00000000-0000-4000-8000-000000000001'),
        (err: any) => err.code === 'UPLOAD_SPOOL_SLOT_CHANGED');
      a.release(claimed.location, claimed.slot, claimed.token);
      const again = b.claim();
      b.release(again.location, again.slot, again.token);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('spools a stream and releases the exact capability after successful intake', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-spool-test-'));
    try {
      fs.chmodSync(root, 0o700);
      const storage = new BrowserV3UploadStorage(new BrowserV3UploadSpool({ root, slots: 1, maxUploadBytes: 1024 }));
      const receipt = await new Promise<{ path: string; spoolSlot: string; spoolToken: string; size: number }>((resolve, reject) => {
        storage._handleFile({}, { stream: Readable.from([Buffer.from('a'.repeat(16)), Buffer.from('b'.repeat(8))]) },
          (error, value) => error ? reject(error) : resolve(value!));
      });
      assert.equal(receipt.size, 24);
      assert.equal(fs.readFileSync(receipt.path, 'utf8'), 'a'.repeat(16) + 'b'.repeat(8));
      storage.spool.release(receipt.path, receipt.spoolSlot, receipt.spoolToken);
      assert.equal(fs.existsSync(receipt.path), false);
      assert.equal(fs.existsSync(receipt.spoolSlot), false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('releases its slot only after a failed upload closes the writer', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-spool-failure-'));
    try {
      fs.chmodSync(root, 0o700);
      const storage = new BrowserV3UploadStorage(new BrowserV3UploadSpool({ root, slots: 1, maxUploadBytes: 1024 }));
      const source = new Readable({ read() {} });
      const failed = new Promise<void>((resolve, reject) => {
        storage._handleFile({}, { stream: source }, (error, receipt) => {
          if (!error || receipt) reject(new Error('UPLOAD_ERROR_EXPECTED'));
          else resolve();
        });
      });
      source.push(Buffer.from('partial'));
      source.destroy(new Error('client aborted'));
      await failed;
      const files = fs.readdirSync(root);
      assert.deepEqual(files, []);
      const next = storage.spool.claim();
      storage.spool.release(next.location, next.slot, next.token);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('enforces a smaller descriptor-only upload limit and cleans rejected bytes', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-spool-limit-'));
    try {
      const storage = new BrowserV3UploadStorage(new BrowserV3UploadSpool({ root, slots: 1, maxUploadBytes: 1024 }));
      await new Promise<void>((resolve, reject) => {
        storage._handleFile({}, { stream: Readable.from([Buffer.alloc(1025)]) }, (error, receipt) => {
          if ((error as any)?.code !== 'UPLOAD_SIZE_EXCEEDED' || receipt) reject(error ?? new Error('expected rejection'));
          else resolve();
        });
      });
      assert.deepEqual(fs.readdirSync(root), []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('rejects world-readable shared spool roots', () => {
    if (process.platform === 'win32') return;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-spool-test-'));
    try {
      fs.chmodSync(root, 0o755);
      const spool = new BrowserV3UploadSpool({ root });
      assert.throws(() => spool.claim(), (err: any) => err.code === 'UPLOAD_SPOOL_UNSAFE');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('cleans a disconnected HTTP request even when the file stream never ends', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-spool-abort-'));
    try {
      const storage = new BrowserV3UploadStorage(new BrowserV3UploadSpool({ root, slots: 1, maxUploadBytes: 1024 }));
      const req = Object.assign(new EventEmitter(), { complete: false, res: new EventEmitter() });
      const source = new Readable({ read() {} });
      const done = new Promise<void>((resolve, reject) => storage._handleFile(req, { stream: source }, (error, receipt) => {
        if ((error as any)?.code !== 'UPLOAD_ABORTED' || receipt) reject(new Error('expected HTTP abort'));
        else resolve();
      }));
      source.push(Buffer.from('partial'));
      req.emit('aborted');
      await done;
      assert.deepEqual(fs.readdirSync(root), []);
      source.destroy();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('cleans a finished file if the multipart request fails before controller ownership', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-spool-orphan-'));
    try {
      const storage = new BrowserV3UploadStorage(new BrowserV3UploadSpool({ root, slots: 1, maxUploadBytes: 1024 }));
      const req = Object.assign(new EventEmitter(), { complete: false, res: new EventEmitter() });
      const receipt = await new Promise<any>((resolve, reject) => storage._handleFile(req, { stream: Readable.from([Buffer.alloc(24)]) },
        (error, value) => error ? reject(error) : resolve(value)));
      req.res.emit('close');
      assert.deepEqual(fs.readdirSync(root), []);
      assert.throws(() => storage.takeOwnership(req, receipt));
      await new Promise<void>((resolve, reject) => storage._removeFile(req, receipt, error => error ? reject(error) : resolve()));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('never removes a controller-owned file on client disconnect or duplicate Multer cleanup', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-spool-owner-'));
    try {
      const storage = new BrowserV3UploadStorage(new BrowserV3UploadSpool({ root, slots: 1, maxUploadBytes: 1024 }));
      const req = Object.assign(new EventEmitter(), { complete: true, res: new EventEmitter() });
      const receipt = await new Promise<any>((resolve, reject) => storage._handleFile(req, { stream: Readable.from([Buffer.alloc(24)]) },
        (error, value) => error ? reject(error) : resolve(value)));
      assert.throws(() => storage.takeOwnership({}, receipt));
      req.emit('close'); // normal IncomingMessage completion is not an abort
      const owned = storage.takeOwnership(req, receipt);
      req.res.emit('close');
      await new Promise<void>((resolve, reject) => storage._removeFile(req, receipt, error => error ? reject(error) : resolve()));
      assert.equal(fs.existsSync(owned.path), true);
      assert.throws(() => storage.takeOwnership(req, receipt));
      storage.spool.release(owned.path, owned.spoolSlot, owned.spoolToken);
      assert.deepEqual(fs.readdirSync(root), []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('requires explicit offline confirmation and rejects unsafe recovery entries', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-spool-recovery-'));
    try {
      const spool = new BrowserV3UploadSpool({ root, slots: 1, maxUploadBytes: 1024 });
      const claimed = spool.claim();
      fs.writeFileSync(claimed.location, 'partial', { mode: 0o600 });
      assert.equal(runSpoolRecovery([], spool).length, 2);
      assert.throws(() => runSpoolRecovery(['--apply'], spool));
      assert.equal(fs.existsSync(claimed.location), true);
      const unsafe = path.join(root, 'unknown');
      fs.symlinkSync(claimed.location, unsafe);
      assert.throws(() => runSpoolRecovery(['--apply', '--confirm-all-workers-stopped'], spool));
      assert.equal(fs.existsSync(claimed.location), true);
      fs.unlinkSync(unsafe);
      assert.equal(runSpoolRecovery(['--apply', '--confirm-all-workers-stopped'], spool).length, 2);
      assert.deepEqual(fs.readdirSync(root), []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('does not delete UUID-shaped ZIP files in a directory without spool locks', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-spool-wrong-root-'));
    try {
      const file = path.join(root, '00000000-0000-4000-8000-000000000001.zip');
      fs.writeFileSync(file, 'durable job', { mode: 0o600 });
      const spool = new BrowserV3UploadSpool({ root, slots: 1, maxUploadBytes: 1024 });
      assert.throws(() => runSpoolRecovery(['--apply', '--confirm-all-workers-stopped'], spool));
      assert.equal(fs.readFileSync(file, 'utf8'), 'durable job');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('preserves unrelated or legacy ZIPs even when a valid lock exists', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openwa-spool-unbound-'));
    try {
      const spool = new BrowserV3UploadSpool({ root, slots: 1, maxUploadBytes: 1024 });
      const claimed = spool.claim();
      const unrelated = path.join(root, '00000000-0000-4000-8000-000000000001.zip');
      fs.writeFileSync(unrelated, 'unknown owner', { mode: 0o600 });
      assert.throws(() => runSpoolRecovery(['--apply', '--confirm-all-workers-stopped'], spool));
      assert.equal(fs.readFileSync(unrelated, 'utf8'), 'unknown owner');
      assert.equal(fs.existsSync(claimed.slot), true);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

});
