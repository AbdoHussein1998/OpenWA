import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { inspectWwebjsRuntime } from './wwebjs-runtime-compat';

describe('inspectWwebjsRuntime', () => {
  const roots: string[] = [];
  const fixture = (client: string, message: string): string => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wwjs-runtime-compat-'));
    roots.push(root);
    fs.mkdirSync(path.join(root, 'src', 'structures'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), '{"version":"1.34.8"}');
    fs.writeFileSync(path.join(root, 'src', 'Client.js'), client);
    fs.writeFileSync(path.join(root, 'src', 'structures', 'Message.js'), message);
    return root;
  };
  afterAll(() => roots.forEach(root => fs.rmSync(root, { recursive: true, force: true })));

  it('reports stock-style 1.34.8 with upstream ID normalization and no local eventsAttached patch', () => {
    const result = inspectWwebjsRuntime(fixture(
      'async attachEventListeners() { /* upstream */ }',
      'this.id = Base._normalizeId(data.id);',
    ));
    expect(result).toEqual({
      version: '1.34.8',
      messageIdNormalization: 'present',
      localEventsAttachedPatch: 'absent',
      attachEventListenersMethod: 'present',
    });
  });

  it('distinguishes missing bridge method from verified installation', () => {
    const result = inspectWwebjsRuntime(fixture('class Client {}', 'this.id = data.id;'));
    expect(result.attachEventListenersMethod).toBe('missing');
    expect(result.messageIdNormalization).toBe('missing');
  });

  it('reports unknown for unreadable installed sources', () => {
    expect(inspectWwebjsRuntime(path.join(os.tmpdir(), 'unknown-wwjs-src-abc'))).toEqual({
      version: 'unknown',
      messageIdNormalization: 'unknown',
      localEventsAttachedPatch: 'unknown',
      attachEventListenersMethod: 'unknown',
    });
  });

  it('accepts inline $1 normalization without requiring the exact upstream helper', () => {
    const result = inspectWwebjsRuntime(fixture('class Client {}', 'this.id = data.id._serialized || data.id.$1;'));
    expect(result.messageIdNormalization).toBe('present');
  });

  it('keeps message-ID status unknown when Message.js is inaccessible', () => {
    const root = fixture('class Client {}', 'this.id = data.id;');
    fs.rmSync(path.join(root, 'src', 'structures', 'Message.js'));
    expect(inspectWwebjsRuntime(root).messageIdNormalization).toBe('unknown');
  });

  it('reports a local bridge marker separately from upstream message-ID normalization', () => {
    const result = inspectWwebjsRuntime(fixture(
      'this.eventsAttached = false;\nasync attachEventListeners() {}',
      'this.id = Base._normalizeId(data.id);',
    ));
    expect(result.localEventsAttachedPatch).toBe('present');
    expect(result.messageIdNormalization).toBe('present');
    expect(result.attachEventListenersMethod).toBe('present');
  });

  it('can reach Message.js in a real installed package', () => {
    const installed = path.dirname(require.resolve('whatsapp-web.js/package.json'));
    expect(fs.existsSync(path.join(installed, 'src', 'structures', 'Message.js'))).toBe(true);
    expect(inspectWwebjsRuntime().messageIdNormalization).not.toBe('unknown');
  });

});
