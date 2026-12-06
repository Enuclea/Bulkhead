import assert from 'node:assert/strict';
import { test } from 'node:test';
import { afterEmit } from '../../src/engine-electron/after-emit.ts';

test("an answer to one of Electron's events waits until its listener has returned", async () => {
  let answered = false;
  afterEmit(() => {
    answered = true;
  });
  assert.equal(answered, false, 'answered inside the listener');

  // What runs as a listener returns to Electron, before Electron goes on: the tick queue, then
  // promise jobs. An answer given in either is still inside the event.
  await new Promise<void>((done) => process.nextTick(done));
  await Promise.resolve();
  assert.equal(answered, false, 'answered as the listener returned');

  await new Promise<void>((done) => setImmediate(done));
  assert.equal(answered, true, 'never answered');
});

test('answers are given in the order they were asked for', async () => {
  const order: number[] = [];
  afterEmit(() => order.push(1));
  afterEmit(() => order.push(2));
  await new Promise<void>((done) => setImmediate(done));
  assert.deepEqual(order, [1, 2]);
});
