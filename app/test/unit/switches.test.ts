import assert from 'node:assert/strict';
import { test } from 'node:test';
import { drivingSwitches } from '../../src/core/switches.ts';

test('a debugging port or pipe is found, however it is written', () => {
  assert.deepEqual(drivingSwitches(['--remote-debugging-port=9222']), ['remote-debugging-port']);
  assert.deepEqual(drivingSwitches(['--remote-debugging-port', '9222']), ['remote-debugging-port']);
  assert.deepEqual(drivingSwitches(['-remote-debugging-port=0']), ['remote-debugging-port']);
  assert.deepEqual(drivingSwitches(['--remote-debugging-pipe']), ['remote-debugging-pipe']);
  assert.deepEqual(drivingSwitches(['--user-data-dir=/tmp/x', '--remote-debugging-address=0.0.0.0', '--remote-allow-origins=*', '--remote-debugging-port=1']), ['remote-debugging-address', 'remote-allow-origins', 'remote-debugging-port']);
});

test('each is named once, as it was written', () => {
  assert.deepEqual(drivingSwitches(['--remote-debugging-port=1', '--remote-debugging-port=2']), ['remote-debugging-port']);
  assert.deepEqual(drivingSwitches(['--Remote-Debugging-Port=1']), ['Remote-Debugging-Port']);
});

test("Bulkhead's own arguments and other switches are left alone", () => {
  assert.deepEqual(drivingSwitches(['--user-data-dir=/tmp/x', '--config=/tmp/c.yaml', '--lang=en', 'https://example.com/?--remote-debugging-port=1']), []);
  // A value that only mentions the switch isn't the switch.
  assert.deepEqual(drivingSwitches(['--config=--remote-debugging-port=1']), []);
});

test('nothing after a bare "--" is a switch', () => {
  assert.deepEqual(drivingSwitches(['--', '--remote-debugging-port=1']), []);
});
