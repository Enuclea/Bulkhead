// The activity log's file: private to its owner, appended to, and bounded.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Activity } from '../../src/core/activity.ts';
import { activityFile } from '../../src/main/activity-file.ts';

const entry = (n: number, detail = `did ${n}`): Activity => ({ at: 1_700_000_000_000 + n, agent: 'ag-claude', agentName: 'Claude', space: 'sp-a', spaceName: 'Contoso', item: `tab-${n}`, url: 'https://portal.contoso.test/', what: 'command', detail });

test('the activity log is kept in a file only its owner can read, and comes back as it was written', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-activity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'agent-activity.jsonl');
  const log = activityFile(file);
  assert.deepEqual(log.read(), []);
  log.append(entry(1));
  log.append(entry(2));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(log.read(), [entry(1), entry(2)]);
  // Another session carries on in the same file.
  const next = activityFile(file);
  next.append(entry(3));
  assert.deepEqual(next.read().map((e) => e.item), ['tab-1', 'tab-2', 'tab-3']);
  // A file that was made readable to others is narrowed the next time it is written.
  fs.chmodSync(file, 0o644);
  activityFile(file).append(entry(4));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // A line cut short by a crash is skipped, not a reason to lose the rest.
  fs.appendFileSync(file, '{"at": 1, "agent": "ag-cl');
  assert.equal(activityFile(file).read().length, 4);
});

test('the activity log does not grow for ever: at a size it becomes the one older file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bh-activity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'agent-activity.jsonl');
  const one = Buffer.byteLength(`${JSON.stringify(entry(100))}\n`);
  const log = activityFile(file, { maxBytes: one * 3 });
  for (let n = 100; n < 110; n++) log.append(entry(n));
  // Three lines fit a file. Ten were written: the last file has one, the older one the three
  // before it, and what was before those is gone.
  assert.deepEqual(fs.readdirSync(dir).sort(), ['agent-activity.jsonl', 'agent-activity.jsonl.1']);
  assert.deepEqual(log.read().map((e) => e.item), ['tab-106', 'tab-107', 'tab-108', 'tab-109']);
  assert.ok(fs.statSync(file).size <= one * 3);
  assert.equal(fs.statSync(`${file}.1`).mode & 0o777, 0o600);
  // One line larger than the whole limit is still written, by itself.
  log.append(entry(200, 'x'.repeat(250)));
  assert.equal(log.read().at(-1)?.item, 'tab-200');
});
