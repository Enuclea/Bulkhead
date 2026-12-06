import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileSize, freeName } from '../../src/core/files.ts';

test('a name that is free is kept', () => {
  assert.equal(freeName('report.pdf', () => false), 'report.pdf');
});

test('a taken name gets the first free number, before its ending', () => {
  const taken = new Set(['report.pdf', 'report (1).pdf']);
  assert.equal(freeName('report.pdf', (n) => taken.has(n)), 'report (2).pdf');
  assert.equal(freeName('logs.tar.gz', (n) => n === 'logs.tar.gz'), 'logs (1).tar.gz');
  assert.equal(freeName('README', (n) => n === 'README'), 'README (1)');
  assert.equal(freeName('.env', (n) => n === '.env'), '.env (1)');
});

test('sizes read as Finder shows them', () => {
  assert.equal(fileSize(0), '0 bytes');
  assert.equal(fileSize(812), '812 bytes');
  assert.equal(fileSize(812_000), '812 KB');
  assert.equal(fileSize(1_400_000), '1.4 MB');
  assert.equal(fileSize(999_900_000), '1.0 GB');
  assert.equal(fileSize(2_500_000_000), '2.5 GB');
});
