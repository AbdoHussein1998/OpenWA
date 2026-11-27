import { BrowserSwitchGate } from './browser-switch-gate';

describe('BrowserSwitchGate admission and drain serialization', () => {
  it('allows concurrent allocation reservations but fences maintenance until both release', () => {
    const gate = new BrowserSwitchGate();
    const a = gate.reserveProxyAllocation(); const b = gate.reserveProxyAllocation();
    try {
      expect(() => gate.reserveMaintenance()).toThrow();
      expect(() => gate.begin('switch')).toThrow();
      a(); a();
      expect(() => gate.reserveMaintenance()).toThrow();
    } finally { a(); b(); }
    const maintenance = gate.reserveMaintenance();
    try { expect(() => gate.reserveProxyAllocation()).toThrow(); }
    finally { maintenance(); }
    const release = gate.reserveProxyAllocation(); release();
  });
  it('fences in-flight starts before draining, then refuses launches and releases by generation', () => {
    const gate = new BrowserSwitchGate();
    const done = gate.reserveStart();
    expect(() => gate.begin('activation-a')).toThrow(/in flight/);
    done();
    done(); // idempotent release
    gate.begin('activation-a');
    expect(() => gate.reserveStart()).toThrow(/paused/);
    gate.end('wrong-generation');
    expect(gate.draining).toBe(true);
    gate.end('activation-a');
    expect(gate.draining).toBe(false);
    expect(() => gate.reserveStart()).not.toThrow();
  });
});
