/**
 * Preserve the OpenWA event-bridge readiness marker on whatsapp-web.js 1.34.8.
 * Upstream owns the atomic Socket.hasSynced check. Do not replay the handler locally.
 * A CONNECTED page is not necessarily READY: attachEventListeners must resolve first.
 * Initialise/reset eventsAttached to false and set it true only after attachment completes.
 * Unsupported and partially patched installed sources fail closed, even under --best-effort.
 * Only an absent package may be skipped; all edits are validated before writing.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_WWJS = path.join(
  __dirname,
  '..',
  'node_modules',
  'whatsapp-web.js',
);

const CLIENT_PATH = path.join('src', 'Client.js');

const PATCH_ERROR_CODES = Object.freeze({
  PACKAGE_MISSING: 'READY_SYNC_PACKAGE_MISSING',
  TARGET_MISSING: 'READY_SYNC_TARGET_MISSING',
  UNSUPPORTED_SHAPE: 'READY_SYNC_UNSUPPORTED_SHAPE',
});

const FLAG_INIT_FIND = `        this.currentIndexHtml = null;
        this.lastLoggedOut = false;`;

const FLAG_INIT_REPLACE = `        this.currentIndexHtml = null;
        this.lastLoggedOut = false;
        // False means the current page->Node event bridge has not been proven attached yet.
        this.eventsAttached = false;`;

// Native readiness contract from the reviewed 1.34.8 source.
const MODERN_SYNC_SIGNATURES = [
  `                const listeners = [`,
  `                        'change:hasSynced',`,
  `                window._wwjsListeners = listeners;`,
  `                const storeInjected = typeof window.WWebJS !== 'undefined';`,
  `                if (Socket.hasSynced === true && !storeInjected) {`,
];

/** Fail closed on unfamiliar or partly changed upstream listener plumbing. */
function hasModernSyncContract(source) {
  return MODERN_SYNC_SIGNATURES.every(signature => occurrences(source, signature) === 1);
}

function occurrences(source, needle) {
  return source.split(needle).length - 1;
}

function createPatchError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/** Count the constructor marker without counting its embedded pristine fragment twice. */
function inspectConstructor(source) {
  const patched = occurrences(source, FLAG_INIT_REPLACE);
  const pristine = occurrences(source.split(FLAG_INIT_REPLACE).join(''), FLAG_INIT_FIND);
  if (patched === 1 && pristine === 0) return 'patched';
  if (patched === 0 && pristine === 1) return 'pristine';
  return 'unsupported';
}

/**
 * Inspect the modern bridge attachment without relying on its indentation or closing brace.
 * npm-distributed Client.js can differ slightly in layout from the documented upstream source,
 * and Windows checkouts can have CRLF line endings. Neither variation changes the code contract.
 *
 * Still fail closed: there must be exactly one InterfaceController assignment and one awaited
 * listener attach; only whitespace/comments may occur between them in the pristine version.
 * For the patched version, the exact OpenWA marker must surround that call.
 */
function inspectModernAttach(source) {
  const interfaceMatches = [
    ...source.matchAll(/^[ \t]*this\.interface = new InterfaceController\(this\);[ \t]*$/gm),
  ];
  const attachMatches = [
    ...source.matchAll(/^([ \t]*)await this\.attachEventListeners\(\);[ \t]*$/gm),
  ];

  if (interfaceMatches.length !== 1 || attachMatches.length !== 1) {
    return { kind: 'unsupported', detail: `interface=${interfaceMatches.length}, attach=${attachMatches.length}` };
  }

  const anchor = interfaceMatches[0];
  const call = attachMatches[0];
  const gap = source.slice(anchor.index + anchor[0].length, call.index);

  // A small, unbroken sequence of comments/whitespace after InterfaceController is safe.
  // A new statement/branch between these lines changes the lifecycle; reject it.
  const lines = gap.split('\n').map(line => line.trim()).filter(Boolean);
  const pristine = call.index > anchor.index && gap.length < 1600 &&
    lines.every(line => line.startsWith('//'));

  const patchedBefore = lines.length >= 2 &&
    lines.at(-2) === '// OpenWA: a bridge is usable only when all its listeners have attached.' &&
    lines.at(-1) === 'this.eventsAttached = false;' &&
    lines.slice(0, -2).every(line => line.startsWith('//'));
  const patchedAfter = /^\n[ \t]*this\.eventsAttached = true;[ \t]*(?:\n|$)/.test(
    source.slice(call.index + call[0].length),
  );

  if (call.index <= anchor.index || gap.length >= 1600) {
    return { kind: 'unsupported', detail: 'bridge anchor is outside the expected callback' };
  }

  if (pristine && !patchedAfter) {
    return { kind: 'pristine', call, detail: 'single unmodified attachment call' };
  }
  if (patchedBefore && patchedAfter) {
    return { kind: 'patched', call, detail: 'existing OpenWA bridge marker' };
  }
  return { kind: 'unsupported', detail: 'unexpected statements or partial bridge marker' };
}

function patchModernClient(original) {
  // Do not silently rewrite a mixed-line-ending dependency file.
  const hasCrLf = original.includes('\r\n');
  if (hasCrLf && /(^|[^\r])\n/.test(original)) {
    throw createPatchError(PATCH_ERROR_CODES.UNSUPPORTED_SHAPE, 'mixed Client.js line endings');
  }
  const source = original.replace(/\r\n/g, '\n');
  if (!hasModernSyncContract(source)) {
    throw createPatchError(
      PATCH_ERROR_CODES.UNSUPPORTED_SHAPE,
      'unsupported Client.js shape: native 1.34.8 hasSynced contract missing or ambiguous; ' +
        're-evaluate the readiness patch against the installed whatsapp-web.js',
    );
  }
  const constructor = inspectConstructor(source);
  const bridge = inspectModernAttach(source);
  const flags = `constructor: ${constructor}, ` +
    `bridge: ${bridge.kind} (${bridge.detail})`;

  if (constructor === 'patched' && bridge.kind === 'patched') {
    return { skipped: true, reason: 'installed whatsapp-web.js already carries the ready-sync repair' };
  }
  if (constructor !== 'pristine' || bridge.kind !== 'pristine') {
    throw createPatchError(
      PATCH_ERROR_CODES.UNSUPPORTED_SHAPE,
      `unsupported Client.js shape (variant: 1.34.8, ${flags}); ` +
        're-evaluate the ready-sync repair against the installed whatsapp-web.js',
    );
  }

  const call = bridge.call;
  const indent = call[1];
  const replacement = [
    `${indent}// OpenWA: a bridge is usable only when all its listeners have attached.`,
    `${indent}this.eventsAttached = false;`,
    `${indent}await this.attachEventListeners();`,
    `${indent}this.eventsAttached = true;`,
  ].join('\n');

  // Work entirely in memory and revalidate both edits before any filesystem write.
  let patched = source.replace(FLAG_INIT_FIND, FLAG_INIT_REPLACE);
  // Re-inspect after constructor insertion, as it shifts the attach position.
  const attach = inspectModernAttach(patched);
  if (attach.kind !== 'pristine') {
    throw createPatchError(PATCH_ERROR_CODES.UNSUPPORTED_SHAPE, 'bridge changed during ready-sync transform');
  }
  patched = patched.slice(0, attach.call.index) + replacement +
    patched.slice(attach.call.index + attach.call[0].length);

  if (inspectConstructor(patched) !== 'patched' ||
      inspectModernAttach(patched).kind !== 'patched' || !hasModernSyncContract(patched)) {
    throw createPatchError(
      PATCH_ERROR_CODES.UNSUPPORTED_SHAPE,
      'ready-sync transform did not produce the expected 1.34.8 bridge contract',
    );
  }

  return {
    skipped: false,
    content: hasCrLf ? patched.replace(/\n/g, '\r\n') : patched,
    note: '1.34.8: bridge readiness marker applied; native atomic hasSynced check retained',
  };
}

function applyReadySyncPatch(wwjsDir = DEFAULT_WWJS) {
  if (!fs.existsSync(wwjsDir)) {
    throw createPatchError(
      PATCH_ERROR_CODES.PACKAGE_MISSING,
      `whatsapp-web.js package not found at ${wwjsDir}`,
    );
  }

  const clientFile = path.join(wwjsDir, CLIENT_PATH);

  if (!fs.existsSync(clientFile)) {
    throw createPatchError(
      PATCH_ERROR_CODES.TARGET_MISSING,
      `whatsapp-web.js is installed but Client.js was not found at ${clientFile}`,
    );
  }

  const original = fs.readFileSync(clientFile, 'utf8');
  const result = patchModernClient(original);
  if (!result.skipped) fs.writeFileSync(clientFile, result.content, 'utf8');
  return { skipped: result.skipped, reason: result.reason, note: result.note };
}

/**
 * CLI entry point.
 *
 * `--best-effort` means only that it is acceptable for whatsapp-web.js itself not to be installed.
 * It never permits an installed-but-unsafe dependency tree.
 */
function run(argv = process.argv) {
  const bestEffort = argv.includes('--best-effort');

  try {
    const result = applyReadySyncPatch();

    console.log(
      `patch-wwebjs-ready-sync: ${
        result.skipped ? `skipped — ${result.reason}` : result.note
      }`,
    );

    return 0;
  } catch (error) {
    const message = errorMessage(error);
    const code = error && typeof error === 'object' ? error.code : undefined;

    if (bestEffort && code === PATCH_ERROR_CODES.PACKAGE_MISSING) {
      console.warn(`patch-wwebjs-ready-sync: skipped — ${message}`);
      return 0;
    }

    console.error(`patch-wwebjs-ready-sync: ${message}`);
    return 1;
  }
}

if (require.main === module) {
  process.exitCode = run();
}

module.exports = {
  applyReadySyncPatch,
  run,
  PATCH_ERROR_CODES,
  FLAG_INIT_FIND,
  FLAG_INIT_REPLACE,
  MODERN_SYNC_SIGNATURES,
  hasModernSyncContract,
  patchModernClient,
};


