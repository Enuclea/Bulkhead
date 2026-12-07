#!/usr/bin/env node
'use strict';
// Fake native host for tests. It logs what it receives (JSON lines to $ECHO_LOG) and echoes it
// back. It also plays the 1Password app's part in the shared lock: every connection is told the
// lock state held in one file ($BULKHEAD_FAKE_LOCK), at once and whenever it changes, so one
// "unlock" reaches every space's extension.
const fs = require('node:fs');

const LOG = process.env.ECHO_LOG;
const LOCK = process.env.BULKHEAD_FAKE_LOCK;
const origin = process.argv[2];
const write = (o) => {
  if (LOG) fs.appendFileSync(LOG, `${JSON.stringify({ pid: process.pid, origin, ...o })}\n`);
};
const send = (o) => {
  const out = Buffer.from(JSON.stringify(o));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(out.length);
  process.stdout.write(Buffer.concat([header, out]));
};

let buf = Buffer.alloc(0);
let lock = null;
let watching = false;
write({ event: 'start', cwd: process.cwd() });
const pushLock = () => {
  let now = null;
  try {
    now = fs.readFileSync(LOCK, 'utf8').trim();
  } catch {}
  if (now && now !== lock) {
    lock = now;
    send({ lock });
  }
};
process.stdout.on('error', () => process.exit(0));
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length >= 4) {
    const len = buf.readUInt32LE(0);
    if (buf.length < 4 + len) break;
    const msg = JSON.parse(buf.subarray(4, 4 + len).toString('utf8'));
    buf = buf.subarray(4 + len);
    write({ event: 'message', msg });
    if (msg && msg.exitNow) process.exit(3);
    send({ echo: msg, origin });
    // Only the long-lived connection (the one that says hello) follows the lock.
    if (msg && msg.hello && LOCK && !watching) {
      watching = true;
      pushLock();
      setInterval(pushLock, 50);
    }
  }
});
process.stdin.on('end', () => {
  write({ event: 'stdin-closed' });
  process.exit(0);
});
