// A page as an agent's tools read it: the accessibility tree as lines, with references.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SNAPSHOT_MAX_LINES, renderSnapshot, type AxNode } from '../../src/agent/snapshot.ts';

const node = (nodeId: string, role: string, name: string, extra: Partial<AxNode> = {}): AxNode => ({ nodeId, role: { value: role }, name: { value: name }, ...extra });

test('a page becomes indented lines, with a reference on what takes a click or typing', () => {
  const nodes: AxNode[] = [
    node('1', 'RootWebArea', 'Sign in', { childIds: ['2', '3', '9'] }),
    node('2', 'heading', 'Sign in to Contoso', { parentId: '1', properties: [{ name: 'level', value: { value: 1 } }], childIds: ['2a'] }),
    node('2a', 'StaticText', 'Sign in to Contoso', { parentId: '2' }),
    node('3', 'generic', '', { parentId: '1', childIds: ['4', '5', '6', '7', '8'] }),
    node('4', 'textbox', 'Email', { parentId: '3', backendDOMNodeId: 40, value: { value: 'dan@contoso.test' }, properties: [{ name: 'focused', value: { value: true } }, { name: 'required', value: { value: true } }] }),
    node('5', 'checkbox', 'Stay signed in', { parentId: '3', backendDOMNodeId: 50, properties: [{ name: 'checked', value: { value: 'mixed' } }] }),
    node('6', 'button', 'Next', { parentId: '3', backendDOMNodeId: 60, properties: [{ name: 'disabled', value: { value: true } }] }),
    node('7', 'link', 'Forgot  your\npassword?', { parentId: '3', backendDOMNodeId: 70, properties: [{ name: 'url', value: { value: 'https://login.contoso.test/reset' } }] }),
    node('8', 'StaticText', 'By signing in you agree to the "terms".', { parentId: '3' }),
    { nodeId: '9', ignored: true, parentId: '1', childIds: ['10'] },
    node('10', 'generic', 'A card', { parentId: '9', backendDOMNodeId: 100, properties: [{ name: 'focusable', value: { value: true } }] }),
  ];
  const snap = renderSnapshot(nodes);
  assert.equal(
    snap.text,
    [
      '- heading "Sign in to Contoso" [level=1]',
      '- textbox "Email" [required] [focused] [ref=e1]: "dan@contoso.test"',
      '- checkbox "Stay signed in" [checked=mixed] [ref=e2]',
      '- button "Next" [disabled] [ref=e3]',
      '- link "Forgot your password?" [ref=e4] [url=https://login.contoso.test/reset]',
      '- text: "By signing in you agree to the \\"terms\\"."',
      '- generic "A card" [ref=e5]',
    ].join('\n'),
  );
  assert.deepEqual([...snap.refs], [['e1', 40], ['e2', 50], ['e3', 60], ['e4', 70], ['e5', 100]]);
  assert.equal(snap.truncated, false);
});

test('what a named thing holds is nested under it', () => {
  const snap = renderSnapshot([
    node('1', 'WebArea', '', { childIds: ['2'] }),
    node('2', 'navigation', 'Main', { parentId: '1', childIds: ['3'] }),
    node('3', 'list', '', { parentId: '2', childIds: ['4', '5'] }),
    node('4', 'listitem', '', { parentId: '3', childIds: ['4a'] }),
    node('4a', 'link', 'Users', { parentId: '4', backendDOMNodeId: 1, childIds: ['4b'] }),
    node('4b', 'StaticText', 'Users', { parentId: '4a' }),
    node('5', 'listitem', '', { parentId: '3', childIds: ['5a'] }),
    node('5a', 'StaticText', 'Signed in as Dan', { parentId: '5' }),
  ]);
  assert.equal(snap.text, ['- navigation "Main"', '  - list', '    - listitem', '      - link "Users" [ref=e1]', '    - listitem', '      - text: "Signed in as Dan"'].join('\n'));
});

test('a tree that is malformed, looped or endless is read as far as it makes sense', () => {
  // A node that names itself as its child, children that don't exist, values that aren't text.
  const looped = renderSnapshot([
    node('1', 'main', 'Loop', { childIds: ['1', '2', 'nowhere', 7 as unknown as string] }),
    node('2', 'button', 'Go', { parentId: '1', backendDOMNodeId: 'x' as unknown as number, childIds: ['1'] }),
    { nodeId: '3', parentId: '1', role: { value: { not: 'text' } }, name: { value: ['x'] } },
    null as unknown as AxNode,
    {} as AxNode,
  ]);
  assert.equal(looped.text, '- main "Loop"\n  - button "Go"');
  assert.deepEqual([...looped.refs], []);
  assert.deepEqual(renderSnapshot([]), { text: '', refs: new Map(), truncated: false });

  // A very long page is cut off, and says so. Long text is cut too.
  const many: AxNode[] = [node('r', 'main', 'Lots', { childIds: Array.from({ length: 3000 }, (_, i) => `n${i}`) })];
  for (let i = 0; i < 3000; i++) many.push(node(`n${i}`, 'button', `Button ${i} ${'x'.repeat(400)}`, { parentId: 'r', backendDOMNodeId: i }));
  const long = renderSnapshot(many);
  const lines = long.text.split('\n');
  assert.equal(long.truncated, true);
  assert.equal(lines.length, SNAPSHOT_MAX_LINES + 1);
  assert.equal(lines.at(-1), `(the page goes on; only the first ${SNAPSHOT_MAX_LINES} lines are shown)`);
  assert.ok(lines[1]!.length < 260);
  assert.equal(long.refs.size, SNAPSHOT_MAX_LINES - 1);

  // Nesting deeper than any real page stops, and doesn't take the stack with it.
  const deep: AxNode[] = [];
  for (let i = 0; i < 5000; i++) deep.push(node(`d${i}`, 'main', `Level ${i}`, { parentId: i ? `d${i - 1}` : undefined, childIds: [`d${i + 1}`] }));
  assert.equal(renderSnapshot(deep).text.split('\n').length, 41);
});
