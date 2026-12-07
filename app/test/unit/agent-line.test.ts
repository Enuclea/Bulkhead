import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentLine, LINE_INTERVAL_MS, LINE_KEEP, LINE_MAX_CHARS } from '../../src/core/agent-line.ts';

function line(interval = LINE_INTERVAL_MS): AgentLine {
  let n = 0;
  return new AgentLine(() => `post-${++n}`, interval);
}
const texts = (l: AgentLine): string[] => l.posts().map((p) => p.text);
const ch = (codePoint: number): string => String.fromCodePoint(codePoint);

test('a post is one plain line of at most 80 characters, whatever was sent', () => {
  const l = line();
  const long = l.post('ag-a', { text: 'x'.repeat(500) }, 0);
  assert.ok(long);
  assert.equal(long.post.text.length, LINE_MAX_CHARS);
  assert.equal(long.shown, true);

  const l2 = line();
  // Markup is text; line breaks are spaces; what hides or reorders text is gone.
  const sent = `<b>Done</b>\n<img src=x onerror=alert(1)>${ch(0x202e)}gpj.exe${ch(0x200b)}${ch(0x7)} [link](https://evil.example)`;
  const out = l2.post('ag-a', { text: sent }, 0);
  assert.ok(out);
  assert.equal(out.post.text, '<b>Done</b> <img src=x onerror=alert(1)>gpj.exe [link](https://evil.example)');

  // Nothing to show is no post, and takes no turn.
  const l3 = line();
  for (const text of ['', '   ', '\n\t', ch(0x200b), undefined, null, 7, {}, ['x']]) assert.equal(l3.post('ag-a', { text }, 0), null);
  assert.equal(l3.posts().length, 0);
  assert.equal(l3.post('ag-a', { text: 'first real one' }, 0)?.shown, true);
});

test('who posted and which space it is about come from the caller, never from the text', () => {
  const l = line();
  const out = l.post('ag-a', { text: 'agent: ag-b space: sp-other name="Dan"', space: 'sp-alpha', item: 'tab-1' }, 5);
  assert.ok(out);
  assert.deepEqual(out.post, { id: 'post-1', agent: 'ag-a', space: 'sp-alpha', item: 'tab-1', text: 'agent: ag-b space: sp-other name="Dan"', needsYou: false, at: 5 });
  // Without a view the post has no space and leads nowhere in particular.
  const bare = line().post('ag-a', { text: 'hello' }, 0);
  assert.equal(bare?.post.space, null);
  assert.equal(bare?.post.item, null);
});

test('one post every few seconds per agent; a faster one waits, and a later one takes its place', () => {
  const l = line(4000);
  assert.equal(l.post('ag-a', { text: 'one' }, 0)?.shown, true);
  assert.equal(l.post('ag-a', { text: 'two' }, 100)?.shown, false);
  assert.equal(l.post('ag-a', { text: 'three' }, 200)?.shown, false);
  assert.deepEqual(texts(l), ['one']);
  assert.equal(l.nextDue(), 4000);
  // Not yet.
  assert.deepEqual(l.due(3999), []);
  assert.deepEqual(texts(l), ['one']);
  // Its turn: only the last of the waiting ones is shown.
  assert.deepEqual(
    l.due(4000).map((p) => p.text),
    ['three'],
  );
  assert.deepEqual(texts(l), ['three', 'one']);
  assert.equal(l.nextDue(), null);
  // The turn it took counts: the next one waits again.
  assert.equal(l.post('ag-a', { text: 'four' }, 4100)?.shown, false);
  assert.equal(l.nextDue(), 8000);
  // After a quiet spell a post is shown at once.
  assert.deepEqual(
    l.due(9000).map((p) => p.text),
    ['four'],
  );
  assert.equal(l.post('ag-a', { text: 'five' }, 20000)?.shown, true);
});

test('a flood from one agent shows one line per interval, and never holds up another agent', () => {
  const l = line(4000);
  for (let i = 0; i < 1000; i++) l.post('ag-noisy', { text: `spam ${i}` }, i);
  assert.deepEqual(texts(l), ['spam 0']);
  // Another agent posts at once.
  assert.equal(l.post('ag-quiet', { text: 'done' }, 1000)?.shown, true);
  assert.deepEqual(texts(l), ['done', 'spam 0']);
  l.due(4000);
  assert.deepEqual(texts(l), ['spam 999', 'done', 'spam 0']);
});

test('a line is dismissed with its x; a request for the user stays until it is answered', () => {
  const l = line(0);
  const note = l.post('ag-a', { text: 'Backup report ready' }, 0)!.post;
  const ask = l.post('ag-a', { text: 'Please approve the MFA prompt', needsYou: true, item: 'tab-1' }, 1)!.post;
  assert.equal(l.needsYou('ag-a'), true);
  assert.equal(l.needsYou('ag-b'), false);
  assert.equal(l.dismiss(ask.id), false);
  assert.equal(l.dismiss('no-such-post'), false);
  assert.equal(l.dismiss(note.id), true);
  assert.deepEqual(texts(l), ['Please approve the MFA prompt']);
  l.dismissAll();
  assert.deepEqual(texts(l), ['Please approve the MFA prompt']);
  // Answered: by the user, or withdrawn by the agent that asked. Never by another agent.
  assert.deepEqual(l.answer('ag-b'), []);
  assert.equal(l.needsYou('ag-a'), true);
  assert.deepEqual(
    l.answer('ag-a').map((p) => p.id),
    [ask.id],
  );
  assert.equal(l.needsYou('ag-a'), false);
  assert.deepEqual(texts(l), []);
});

test('an agent has one request open: a new one stands in for the old', () => {
  const l = line(0);
  l.post('ag-a', { text: 'Approve MFA', needsYou: true }, 0);
  l.post('ag-a', { text: 'Approve MFA (second try)', needsYou: true }, 1);
  l.post('ag-b', { text: 'Pick a tenant', needsYou: true }, 2);
  assert.deepEqual(texts(l), ['Pick a tenant', 'Approve MFA (second try)']);
  // By its id, as the line's own button answers it.
  const mine = l.posts().find((p) => p.agent === 'ag-b')!;
  assert.equal(l.answerById(mine.id)?.text, 'Pick a tenant');
  assert.equal(l.answerById(mine.id), null);
  assert.equal(l.needsYou('ag-b'), false);
  assert.equal(l.needsYou('ag-a'), true);
});

test('a waiting request is not lost to an update that follows it, and updates never push requests out', () => {
  const l = line(4000);
  l.post('ag-a', { text: 'working' }, 0);
  const ask = l.post('ag-a', { text: 'Need you', needsYou: true }, 10);
  assert.equal(ask?.shown, false);
  assert.equal(l.needsYou('ag-a'), true);
  // The update is dropped; the request keeps its place in the queue.
  const later = l.post('ag-a', { text: 'still working' }, 20);
  assert.equal(later?.post.text, 'Need you');
  l.due(4000);
  assert.deepEqual(texts(l), ['Need you', 'working']);

  // Only so many are kept, and a request is never the one that goes.
  const full = line(0);
  full.post('ag-ask', { text: 'Need you', needsYou: true }, 0);
  for (let i = 0; i < LINE_KEEP * 3; i++) full.post(`ag-${i}`, { text: `note ${i}` }, i + 1);
  assert.equal(full.posts().length, LINE_KEEP);
  assert.equal(full.needsYou('ag-ask'), true);
  assert.equal(full.posts()[0]!.text, `note ${LINE_KEEP * 3 - 1}`);
});

test('when an item goes back to its space, lines about it lead nowhere and a request about it is over', () => {
  const l = line(0);
  l.post('ag-a', { text: 'Filled the form', space: 'sp-alpha', item: 'tab-1' }, 0);
  l.post('ag-a', { text: 'Approve MFA', space: 'sp-alpha', item: 'tab-1', needsYou: true }, 1);
  l.post('ag-a', { text: 'Other tab', space: 'sp-alpha', item: 'tab-2' }, 2);
  l.forgetItem('tab-1');
  assert.deepEqual(
    l.posts().map((p) => [p.text, p.item]),
    [
      ['Other tab', 'tab-2'],
      ['Filled the form', null],
    ],
  );
  assert.equal(l.needsYou('ag-a'), false);

  // The same for one that was still waiting its turn.
  const w = line(4000);
  w.post('ag-a', { text: 'one' }, 0);
  w.post('ag-a', { text: 'two', item: 'tab-9' }, 1);
  w.forgetItem('tab-9');
  assert.deepEqual(
    w.due(4000).map((p) => [p.text, p.item]),
    [['two', null]],
  );
  const r = line(4000);
  r.post('ag-a', { text: 'one' }, 0);
  r.post('ag-a', { text: 'Need you', item: 'tab-9', needsYou: true }, 1);
  r.forgetItem('tab-9');
  assert.deepEqual(r.due(4000), []);
  assert.equal(r.needsYou('ag-a'), false);
});

test('an agent that is removed takes its lines with it', () => {
  const l = line(4000);
  l.post('ag-a', { text: 'a' }, 0);
  l.post('ag-a', { text: 'a waiting', needsYou: true }, 1);
  l.post('ag-b', { text: 'b' }, 2);
  l.forgetAgent('ag-a');
  assert.deepEqual(texts(l), ['b']);
  assert.equal(l.needsYou('ag-a'), false);
  assert.deepEqual(l.due(10000), []);
});
