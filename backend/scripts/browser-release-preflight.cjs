#!/usr/bin/env node
'use strict';
// Read-only preflight. Run from the backend with the real frontend path.
// This script deliberately never certifies native execution or changes deployed state.
const fs = require('node:fs');
const path = require('node:path');
const backend = path.resolve(process.argv[2] || '.');
const frontend = process.argv[3] && path.resolve(process.argv[3]);
const checks = [];
function add(name, ok, detail) { checks.push({ name, status: ok ? 'pass' : 'blocked', detail }); }
function required(root, relative) {
  const file = path.join(root, relative);
  add(`${path.basename(root)}: ${relative}`, fs.existsSync(file), fs.existsSync(file) ? 'present' : 'missing');
}
for (const item of ['src', 'package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.build.json', 'nest-cli.json', 'scripts/postinstall.js', 'test/jest-e2e.json', 'node_modules/@nestjs/cli/package.json', 'node_modules/jest/package.json']) required(backend, item);
for (const item of ['@whiskeysockets/baileys.ts', 'archiver.ts', 'https-proxy-agent.ts', 'socks-proxy-agent.ts']) required(backend, `test/__mocks__/${item}`);
const removed = [
  'src/engine/browser/adapters/legacy-browser-runtime-provider.ts',
  'src/engine/browser/adapters/legacy-browser-runtime-provider.spec.ts',
  'src/engine/browser/package-install/browser-install-preview.ts',
  'src/engine/browser/package-install/browser-install-preview.spec.ts',
  'src/engine/adapters/chromium-profile-hygiene.ts',
  'src/engine/brave/brave-browser-teardown.ts',
  'src/engine/brave/brave-lifecycle-diagnostics.spec.ts',
  'src/engine/brave/brave-lifecycle-diagnostics.ts',
  'src/engine/brave/brave-lifecycle-observability.spec.ts',
  'src/engine/brave/brave-orphan-recovery.spec.ts',
  'src/engine/brave/brave-phase6-acceptance.spec.ts',
  'src/engine/brave/brave-process-supervisor.spec.ts',
  'src/engine/brave/brave-process-supervisor.ts',
  'src/engine/brave/brave-profile-lease.spec.ts',
  'src/engine/brave/brave-profile.manager.ts',
];
for (const item of removed) add(`retired: ${item}`, !fs.existsSync(path.join(backend,item)), 'must be absent after deletion patches');
if (fs.existsSync(path.join(backend,'.nvmrc'))) {
  const expected = fs.readFileSync(path.join(backend,'.nvmrc'),'utf8').trim().replace(/^v/,'');
  add('backend Node version matches .nvmrc', process.versions.node === expected, `actual ${process.versions.node}; pinned ${expected}`);
}
let ts;
try { ts = require(path.join(backend,'node_modules','typescript')); add('backend local TypeScript', true, ts.version); }
catch { add('backend local TypeScript', false, 'install real locked project dependencies; no stub compiler used'); }
if (ts) {
  function walk(dir) { return fs.readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(dir,e.name)):[path.join(dir,e.name)]); }
  function audit(root, options) {
    const src = path.join(root,'src');
    if (!fs.existsSync(src)) return;
    const syntax = [], missing = []; let count = 0;
    const cache = ts.createModuleResolutionCache(root,x=>ts.sys.useCaseSensitiveFileNames?x:x.toLowerCase(),options);
    for (const file of walk(src).filter(f=>/\.tsx?$/.test(f))) {
      count++;
      const content = fs.readFileSync(file,'utf8');
      const sf = ts.createSourceFile(file,content,ts.ScriptTarget.Latest,true);
      for (const d of sf.parseDiagnostics) syntax.push(`${path.relative(root,file)}: ${ts.flattenDiagnosticMessageText(d.messageText,' ')}`);
      for (const {fileName:id} of ts.preProcessFile(content,true,true).importedFiles) {
        if (!id.startsWith('.')) continue;
        const target = path.resolve(path.dirname(file),id);
        if (fs.existsSync(target) && fs.statSync(target).isFile()) continue;
        if (!ts.resolveModuleName(id,file,options,ts.sys,cache).resolvedModule) missing.push(`${path.relative(root,file)} -> ${id}`);
      }
    }
    add(`${path.basename(root)} syntax`, !syntax.length, { files: count, errors: syntax });
    add(`${path.basename(root)} relative imports`, !missing.length, missing);
  }
  const configPath=path.join(backend,'tsconfig.build.json');
  if (fs.existsSync(configPath)) {
    const config=ts.readConfigFile(configPath,ts.sys.readFile);
    const parsed=config.error?null:ts.parseJsonConfigFileContent(config.config,ts.sys,backend,{},configPath);
    const errors=config.error?[config.error]:(parsed?.errors||[]);
    add('backend build config parse', !errors.length, errors.map(d=>ts.flattenDiagnosticMessageText(d.messageText,' ')));
    if (parsed) audit(backend,parsed.options);
  }
  if (frontend) audit(frontend,{module:ts.ModuleKind.ESNext,moduleResolution:ts.ModuleResolutionKind.Bundler,allowImportingTsExtensions:true,resolveJsonModule:true,jsx:ts.JsxEmit.ReactJSX});
}
if (frontend) {
  for (const item of ['src','package.json','node_modules/vite/package.json','node_modules/react/package.json']) required(frontend,item);
  add('frontend Vite configuration', ['vite.config.ts','vite.config.mts','vite.config.js','vite.config.mjs','vite.config.cjs','vite.config.cts'].some(f=>fs.existsSync(path.join(frontend,f))), 'expected for this application; confirm if using implicit configuration');
  add('frontend lockfile', ['package-lock.json','pnpm-lock.yaml','yarn.lock','bun.lock','bun.lockb'].some(f=>fs.existsSync(path.join(frontend,f))), 'one lockfile required');
} else add('frontend path supplied',false,'pass frontend root as second path');
console.log(JSON.stringify({ scope:'static preflight only', checks, releaseAuthorized:false, manualAcceptanceRequired:true },null,2));
// A green exit means the preflight passed, not release approval.
process.exitCode=checks.some(c=>c.status==='blocked')?1:0;
