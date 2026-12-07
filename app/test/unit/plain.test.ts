import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPlainText, plainText } from '../../src/core/plain.ts';

// A character by its number, so this file holds none of the characters it tests for.
const ch = (codePoint: number): string => String.fromCodePoint(codePoint);
const hex = (codePoint: number): string => `U+${codePoint.toString(16).toUpperCase()}`;

test('plain text is one line: breaks and tabs become a space, and the ends are trimmed', () => {
  assert.equal(plainText('  MFA reset\n\tfor 2 of 5   users \r\n', 80), 'MFA reset for 2 of 5 users');
  assert.equal(plainText('', 80), '');
  assert.equal(plainText(42, 80), '');
  assert.equal(plainText(null, 80), '');
  assert.equal(plainText({ toString: () => 'x' }, 80), '');
});

test('nothing that hides, reorders or stands in for text survives', () => {
  // Right-to-left override: "evil" + override + "gnp.exe" would draw as "evilexe.png".
  assert.equal(plainText(`evil${ch(0x202e)}gnp.exe`, 80), 'evilgnp.exe');
  // Every direction mark, embedding, override and isolate.
  for (const c of [0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069]) assert.equal(plainText(`a${ch(c)}b`, 80), 'ab', hex(c));
  // Characters that take no room, the byte order mark, the soft hyphen, and the tag characters.
  for (const c of [0x200b, 0x200c, 0x200d, 0x2060, 0x2061, 0x2064, 0xfeff, 0x00ad, 0x180e, 0xfff9, 0xfffb, 0xe0001, 0xe0041, 0xe007f]) assert.equal(plainText(`a${ch(c)}b`, 80), 'ab', hex(c));
  // Controls: C0, DEL and C1.
  for (const c of [0x00, 0x07, 0x1b, 0x7f, 0x90, 0x9b]) assert.equal(plainText(`a${ch(c)}b`, 80), 'ab', hex(c));
  // What reads as a break becomes a space: the line and paragraph separators, and NEL.
  assert.equal(plainText(`a${ch(0x2028)}b${ch(0x2029)}c${ch(0x85)}d`, 80), 'a b c d');
  // Markup is only characters here: it comes out as written, to be drawn as text.
  assert.equal(plainText('<b onclick="x()">hi</b> [link](https://x.test)', 80), '<b onclick="x()">hi</b> [link](https://x.test)');
});

test('the limit counts characters as people do, and never cuts one in half', () => {
  assert.equal(plainText('x'.repeat(200), 80).length, 80);
  // A flag is two code points and one character.
  const flag = ch(0x1f1e8) + ch(0x1f1e6);
  assert.equal(plainText(flag.repeat(100), 5), flag.repeat(5));
  // So is a letter with an accent that comes after it.
  const accented = `e${ch(0x0301)}`;
  assert.equal(plainText(accented.repeat(100), 3), accented.repeat(3));
  // The joiners inside a family emoji go with the other characters that take no room, so it
  // comes out as its people side by side: still whole characters, counted one by one.
  const family = [0x1f468, 0x1f469, 0x1f467].map(ch).join(ch(0x200d));
  assert.equal(Array.from(plainText(family.repeat(3), 80)).length, 9);
  assert.equal(plainText('abc', 0), '');
  // A very long text is cut before it is looked at, not after.
  assert.equal(plainText('a'.repeat(5_000_000), 80).length, 80);
});

test('a name in the config must already be plain', () => {
  assert.equal(isPlainText('Claude', 40), true);
  assert.equal(isPlainText('Billing-Agent', 40), true);
  assert.equal(isPlainText('', 40), false);
  assert.equal(isPlainText(' Claude', 40), false);
  assert.equal(isPlainText(`Cl${ch(0x202e)}aude`, 40), false);
  assert.equal(isPlainText('two\nlines', 40), false);
  assert.equal(isPlainText('x'.repeat(41), 40), false);
  assert.equal(isPlainText(7, 40), false);
});
