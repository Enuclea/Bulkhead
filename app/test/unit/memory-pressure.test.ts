import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PressureWatcher, parsePressureLevel, type PressureLevel } from '../../src/main/memory-pressure.ts';

test("macOS's memory pressure level is read from the kernel's own number", () => {
  assert.equal(parsePressureLevel('1\n'), 'normal');
  assert.equal(parsePressureLevel('2\n'), 'warning');
  assert.equal(parsePressureLevel('4'), 'critical');
  for (const odd of ['', '0', '3', 'sysctl: unknown oid', '1 2']) assert.equal(parsePressureLevel(odd), null, odd);
});

test('pressure comes on at the first warning and goes off only after a run of normal readings', async () => {
  const readings: (PressureLevel | 'failed')[] = ['normal', 'warning', 'normal', 'critical', 'failed', 'normal', 'normal', 'normal', 'normal', 'normal'];
  const seen: string[] = [];
  const next = async (): Promise<PressureLevel | null> => {
    const r = readings.shift() ?? 'normal';
    return r === 'failed' ? null : r;
  };
  const w = new PressureWatcher({ read: next, onChange: (on, level) => seen.push(`${on ? 'on' : 'off'}:${level}`), calmReadings: 3 });
  const step = async (n: number) => {
    for (let i = 0; i < n; i++) await w.check();
  };
  await step(1);
  assert.deepEqual(seen, [], 'normal to begin with: nothing to say');
  await step(1);
  assert.deepEqual(seen, ['on:warning']);
  await step(2);
  assert.deepEqual(seen, ['on:warning'], 'one normal reading, then critical again: still on, and not announced twice');
  await step(1);
  assert.deepEqual(seen, ['on:warning'], "a reading that failed doesn't count either way");
  await step(2);
  assert.deepEqual(seen, ['on:warning'], 'two calm readings are not yet three');
  await step(1);
  assert.deepEqual(seen, ['on:warning', 'off:normal']);
  await step(2);
  assert.deepEqual(seen, ['on:warning', 'off:normal']);
});
