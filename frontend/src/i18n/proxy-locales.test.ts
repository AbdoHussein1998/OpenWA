import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
const dir = new URL('./locales/', import.meta.url);
const keys=(obj:Record<string,unknown>,prefix=''):string[]=>Object.entries(obj).flatMap(([k,v])=>v&&typeof v==='object'?keys(v as Record<string,unknown>,`${prefix}${k}.`):[`${prefix}${k}`]).sort();
const read=(file:string)=>JSON.parse(readFileSync(new URL(file,dir),'utf8'));
test('all 13 locales include the complete proxy key set and navigation label',()=>{
  const files=readdirSync(dir).filter(f=>f.endsWith('.json'));
  assert.equal(files.length,13);const en=read('en.json');
  for(const file of files){const locale=read(file);assert.deepEqual(keys(locale.proxies),keys(en.proxies),file);assert.ok(locale.nav.proxies,file);for(const key of ['assigned','direct','unknown'])assert.ok(locale.proxies.badge[key],`${file}: ${key}`);}
});
