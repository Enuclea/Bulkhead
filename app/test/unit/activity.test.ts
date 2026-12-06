import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activityCsv, activityLine, parseActivity, sameActivity, MAX_DETAIL, MAX_URL, REPEAT_WINDOW_MS, type Activity } from '../../src/core/activity.ts';

const line = (over: Partial<Activity> = {}): Activity => ({ at: Date.UTC(2026, 11, 4, 9, 30, 0), agent: 'ag-claude', agentName: 'Claude', space: 'sp-a', spaceName: 'Contoso', item: 'tab-1', url: 'https://admin.contoso.test/users', what: 'command', detail: 'Input.dispatchMouseEvent mousePressed', ...over });

test('a line is kept clean: one plain line each, cut to size, with sign-in tokens out of the address and the detail', () => {
  const bidi = String.fromCodePoint(0x202e);
  const kept = activityLine(
    line({
      agentName: `Claude${bidi}\n(admin)`,
      url: `https://login.contoso.test/cb?code=SECRETCODE&state=1#access_token=TOKENVALUE${'x'.repeat(2000)}`,
      detail: `Page.navigate https://login.contoso.test/cb?id_token=IDTOKEN\r\nsecond line ${'y'.repeat(1000)}`,
    }),
  );
  assert.equal(kept.agentName, 'Claude (admin)');
  assert.equal(JSON.stringify(kept).includes('SECRETCODE') || JSON.stringify(kept).includes('TOKENVALUE') || JSON.stringify(kept).includes('IDTOKEN'), false);
  assert.ok(kept.url.startsWith('https://login.contoso.test/cb?code='));
  assert.ok(kept.url.includes('&state=1'));
  assert.equal(kept.url.length <= MAX_URL, true);
  assert.equal(kept.detail.length <= MAX_DETAIL, true);
  assert.equal(/[\r\n]/.test(kept.detail), false);
  // What isn't about a page of yours stays that way, and a time that isn't one is no time.
  assert.deepEqual([activityLine(line({ space: null, spaceName: null, item: null })).space, activityLine(line({ at: Number.NaN })).at], [null, 0]);
  // What is missing is no text.
  const empty = activityLine(line({ detail: undefined as unknown as string, url: null as unknown as string }));
  assert.deepEqual([empty.detail, empty.url], ['', '']);
});

test('the same thing again within a moment is the same line; anything that differs is its own', () => {
  const a = line();
  assert.equal(sameActivity(a, line({ at: a.at + REPEAT_WINDOW_MS - 1 })), true);
  assert.equal(sameActivity(a, line({ at: a.at + REPEAT_WINDOW_MS })), false);
  assert.equal(sameActivity(a, line({ detail: 'Input.dispatchKeyEvent keyDown' })), false);
  assert.equal(sameActivity(a, line({ item: 'tab-2' })), false);
  assert.equal(sameActivity(a, line({ agent: 'ag-codex' })), false);
  assert.equal(sameActivity(a, line({ what: 'refused' })), false);
  assert.equal(sameActivity(a, line({ url: 'https://admin.contoso.test/groups' })), false);
});

test('the export is a CSV a spreadsheet opens as text: every cell quoted, and nothing in it runs as a formula', () => {
  const csv = activityCsv([
    line(),
    line({ what: 'post', detail: '=HYPERLINK("https://evil.test","Click")', url: '' }),
    line({ what: 'post', detail: '+1 "quoted", and a comma', spaceName: '@Contoso' }),
    line({ what: 'post', detail: '-2+3', agentName: '' }),
    line({ space: 'sp-b', spaceName: 'Fabrikam', item: null, detail: 'plain' }),
  ]);
  const rows = csv.split('\r\n');
  assert.equal(rows.at(-1), '');
  assert.equal(rows[0], 'time,agent,space,what,detail,address,item');
  assert.equal(rows[1], '"2026-12-04T09:30:00.000Z","Claude","Contoso","command","Input.dispatchMouseEvent mousePressed","https://admin.contoso.test/users","tab-1"');
  assert.ok(rows[2]!.includes(`"'=HYPERLINK(""https://evil.test"",""Click"")"`));
  assert.ok(rows[3]!.includes(`"'+1 ""quoted"", and a comma"`));
  assert.ok(rows[3]!.includes(`"'@Contoso"`));
  // With no name to show, the agent's id stands in for it.
  assert.ok(rows[4]!.includes(`"ag-claude"`) && rows[4]!.includes(`"'-2+3"`));
  assert.equal(rows.length, 1 + 5 + 1);
  // For one space: the header and that space's rows only.
  assert.deepEqual(
    activityCsv([line(), line({ space: 'sp-b', spaceName: 'Fabrikam' }), line({ space: null, spaceName: null })], 'sp-b')
      .trim()
      .split('\r\n')
      .map((r) => r.split(',')[2]),
    ['space', '"Fabrikam"'],
  );
  assert.equal(activityCsv([]), 'time,agent,space,what,detail,address,item\r\n');
});

test('the file is read back a line at a time, and a line that is not one is skipped', () => {
  const good = line();
  const text = [
    JSON.stringify(good),
    '',
    '{"at": 1, "agent": "ag-claude", "what": "post", "detail": "half a li',
    'not json at all',
    'null',
    '[1,2,3]',
    JSON.stringify({ at: 'yesterday', agent: 'ag-claude', what: 'post' }),
    JSON.stringify({ at: 5, agent: 'ag-codex', what: 'connected', space: 7, url: 'https://x.test/?token=LEAKED', extra: { deep: true } }),
  ].join('\n');
  assert.deepEqual(parseActivity(text), [good, { at: 5, agent: 'ag-codex', agentName: 'ag-codex', space: null, spaceName: null, item: null, url: 'https://x.test/?token=REDACTED-BY-BULKHEAD', what: 'connected', detail: '' }]);
  assert.deepEqual(parseActivity(''), []);
});
