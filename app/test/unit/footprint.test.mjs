// Ported from spike S1 (spikes/s1-1password/test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTopMem } from '../../src/main/footprint.ts';

test('parseTopMem reads the MEM column of macOS top and ignores the header block', () => {
  const sample = [
    'Processes: 612 total, 3 running, 609 sleeping, 3211 threads',
    '2026/12/02 00:48:42',
    'Load Avg: 2.10, 2.31, 2.40',
    'PhysMem: 31G used (4096M wired, 1024M compressor), 512M unused.',
    'Networks: packets: 12345/45M in, 6789/12M out.',
    '',
    'PID    MEM',
    '25947  412M',
    '25948  1536K',
    '25949  1.2G+',
    '25950  98M-',
  ].join('\n');
  const mem = parseTopMem(sample);
  assert.deepEqual(Object.keys(mem).sort(), ['25947', '25948', '25949', '25950']);
  assert.equal(mem['25947'], 412);
  assert.equal(mem['25948'], 1.5);
  assert.ok(Math.abs(mem['25949'] - 1228.8) < 0.01);
  assert.equal(mem['25950'], 98);
});
