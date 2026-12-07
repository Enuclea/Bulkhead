// Text that is safe to draw as a line of the window's own: one line of plain characters, with
// nothing in it that hides, reorders or stands in for other text.
//
// An agent's words reach the window in a few places (a line on the agent line, a status, a note on
// what it's doing), and a page's words reach an agent's entry through a title. None of it is ever
// drawn as markup, so what's left to guard is the text itself: control characters, the characters
// that turn the direction of text around (so "evil.example" can read as something else), and the
// ones that take no room at all.
//
// Pure: no Electron, no Node.

// What is taken out, as ranges of code points. They are written as numbers so that this file
// holds none of the characters it removes.
const UNSAFE_RANGES: readonly (readonly [number, number])[] = [
  [0x0000, 0x001f], // C0 controls
  [0x007f, 0x009f], // DEL and the C1 controls
  [0x00ad, 0x00ad], // soft hyphen
  [0x061c, 0x061c], // Arabic letter mark
  [0x180e, 0x180e], // Mongolian vowel separator
  [0x200b, 0x200f], // zero width space, non-joiner and joiner; the left-to-right and right-to-left marks
  [0x2028, 0x202e], // line and paragraph separators; direction embeddings and overrides
  [0x2060, 0x206f], // word joiner, invisible operators, direction isolates, deprecated format characters
  [0xfeff, 0xfeff], // byte order mark
  [0xfff9, 0xfffb], // interlinear annotations
  [0xe0000, 0xe007f], // tag characters
];
const UNSAFE = new RegExp(`[${UNSAFE_RANGES.map(([from, to]) => (from === to ? String.fromCodePoint(from) : `${String.fromCodePoint(from)}-${String.fromCodePoint(to)}`)).join('')}]`, 'gu');
// What reads as a break between words: tabs and line breaks of every kind (the next-line control
// and the line and paragraph separators among them). They become a space before the rest goes, so
// words on two lines don't run together.
const BREAKS = new RegExp(`[\\t\\n\\v\\f\\r${[0x85, 0x2028, 0x2029].map((c) => String.fromCodePoint(c)).join('')}]+`, 'g');

// The text as one plain line of at most `max` characters, counted as people count them: an
// accented letter or a flag is one, and is never cut in half. Anything that isn't a string is no
// text at all.
export function plainText(text: unknown, max: number): string {
  if (typeof text !== 'string' || max <= 0) return '';
  // Far more than could ever be shown is dropped first, unread. Then breaks become spaces, the
  // unsafe characters go, and every run of space of any kind becomes one plain space.
  const flat = text.slice(0, Math.max(max * 16, 1024)).replace(BREAKS, ' ').replace(UNSAFE, '').replace(/\s+/gu, ' ').trim();
  const parts = graphemes(flat);
  return parts.length <= max ? flat : parts.slice(0, max).join('').trimEnd();
}

// Whether text is already plain and short enough: what a name in the config has to be.
export function isPlainText(text: unknown, max: number): text is string {
  return typeof text === 'string' && text.length > 0 && plainText(text, max) === text;
}

function graphemes(text: string): string[] {
  const Segmenter = (Intl as unknown as { Segmenter?: new (locale?: string, options?: { granularity: 'grapheme' }) => { segment(input: string): Iterable<{ segment: string }> } }).Segmenter;
  if (!Segmenter) return Array.from(text);
  return Array.from(new Segmenter(undefined, { granularity: 'grapheme' }).segment(text), (s) => s.segment);
}
