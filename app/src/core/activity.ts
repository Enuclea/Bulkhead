// The activity log: what agents did with what they were lent, for you to read afterwards.
//
// One line per thing that happened: something was lent or came back, an agent sent a page a
// command that changes it, something was refused, an agent posted to the agent line. The lines
// are written by Bulkhead from what it saw; nothing here is an agent's own account, except the
// text of a post, which is kept as the plain line it was shown as.
//
// Pure: no Electron, no Node. The caller supplies the time and keeps the file.

import { redactText } from './agent-policy.ts';
import { plainText } from './plain.ts';

export type ActivityKind =
  | 'lent'
  | 'returned'
  | 'command'
  | 'refused'
  | 'stopped'
  | 'allowed'
  | 'denied'
  | 'control'
  | 'opened'
  | 'closed'
  | 'post'
  | 'status'
  | 'connected'
  | 'disconnected'
  | 'paired'
  | 'unpaired'
  | 'picture';

export type Activity = {
  // Milliseconds since 1970.
  at: number;
  agent: string;
  agentName: string;
  // The space whose page it was. Null for what isn't about a page of yours (an agent's own tab,
  // a connection).
  space: string | null;
  spaceName: string | null;
  item: string | null;
  // The page's address at the time, with sign-in tokens taken out.
  url: string;
  what: ActivityKind;
  detail: string;
};

export const MAX_DETAIL = 300;
export const MAX_URL = 500;

// A line as it is kept: every text cut to size and cleaned, tokens out of the address. What an
// agent can put in a line (a post's text, an address it went to) can't carry a control
// character into the file or a secret out of a page.
export function activityLine(entry: Activity): Activity {
  return {
    at: Number.isFinite(entry.at) ? entry.at : 0,
    agent: plainText(entry.agent, 64),
    agentName: plainText(entry.agentName, 64),
    space: entry.space === null ? null : plainText(entry.space, 80),
    spaceName: entry.spaceName === null ? null : plainText(entry.spaceName, 80),
    item: entry.item === null ? null : plainText(entry.item, 160),
    url: plainText(redactText(String(entry.url ?? '')), MAX_URL),
    what: entry.what,
    detail: plainText(redactText(String(entry.detail ?? '')), MAX_DETAIL),
  };
}

// The same thing again within a moment is one line, not a hundred: an agent dragging the mouse
// sends a command for every step.
export const REPEAT_WINDOW_MS = 1500;

export function sameActivity(a: Activity, b: Activity): boolean {
  return a.agent === b.agent && a.item === b.item && a.what === b.what && a.detail === b.detail && a.url === b.url && Math.abs(b.at - a.at) < REPEAT_WINDOW_MS;
}

const HEADER = ['time', 'agent', 'space', 'what', 'detail', 'address', 'item'];

// A spreadsheet treats a cell that starts with one of these as a formula. An address or a
// post's text can start with one, so such a cell is written as text.
const FORMULA = /^[=+\-@\t\r]/;

function cell(text: string): string {
  const safe = FORMULA.test(text) ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
}

function time(at: number): string {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

// The log as a CSV file: every line, or with `space` only the lines about that space.
export function activityCsv(entries: readonly Activity[], space?: string | null): string {
  const rows = [HEADER.join(',')];
  for (const raw of entries) {
    if (space && raw.space !== space) continue;
    const e = activityLine(raw);
    rows.push([time(e.at), e.agentName || e.agent, e.spaceName ?? '', e.what, e.detail, e.url, e.item ?? ''].map(cell).join(','));
  }
  return `${rows.join('\r\n')}\r\n`;
}

// Reads lines back from the file they were appended to, one JSON object a line. A line that
// isn't one (a write cut short) is skipped.
export function parseActivity(text: string): Activity[] {
  const out: Activity[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line) as Partial<Activity>;
      if (!v || typeof v !== 'object' || typeof v.at !== 'number' || typeof v.agent !== 'string' || typeof v.what !== 'string') continue;
      out.push(
        activityLine({
          at: v.at,
          agent: v.agent,
          agentName: typeof v.agentName === 'string' ? v.agentName : v.agent,
          space: typeof v.space === 'string' ? v.space : null,
          spaceName: typeof v.spaceName === 'string' ? v.spaceName : null,
          item: typeof v.item === 'string' ? v.item : null,
          url: typeof v.url === 'string' ? v.url : '',
          what: v.what as ActivityKind,
          detail: typeof v.detail === 'string' ? v.detail : '',
        }),
      );
    } catch {}
  }
  return out;
}
