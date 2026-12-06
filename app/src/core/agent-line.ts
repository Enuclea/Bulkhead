// The agent line: the small strip top right where an agent posts short updates.
//
// The line is the one place an agent's own words are drawn in the window's frame, so everything
// about a post is decided here and not by the agent:
// - its text is one plain line of at most 80 characters (core/plain.ts)
// - it never comes faster than one every few seconds per agent; one that comes sooner waits, and
//   a later one takes its place, so a chatty agent can't fill the corner
// - an ordinary update can be dismissed; a request for the user stays until it's dealt with, and
//   an agent has at most one of those open
// - only so many are kept
//
// Who posted, and which space's dot a post carries, are filled in by the caller from what it
// knows (the agent the connection belongs to, the space of a view in that agent's hands). Nothing
// in a post's text can set either.
//
// Pure: no Electron, no Node. The caller supplies the time.

import { plainText } from './plain.ts';

export const LINE_MAX_CHARS = 80;
// "One post every few seconds."
export const LINE_INTERVAL_MS = 4000;
// How many posts the line remembers, across all agents.
export const LINE_KEEP = 24;

export type LinePost = {
  id: string;
  agent: string;
  // The space the post is about, and the item to watch when it's clicked: both from a view in
  // the agent's own scope, or null.
  space: string | null;
  item: string | null;
  text: string;
  // The agent is asking for the user. Stays until answered; can't be dismissed.
  needsYou: boolean;
  at: number;
};

export type PostInput = { text: unknown; space?: string | null; item?: string | null; needsYou?: boolean };

type Lane = { lastShown: number; waiting: LinePost | null };

export class AgentLine {
  private shown: LinePost[] = []; // newest first
  private readonly lanes = new Map<string, Lane>();
  private readonly newId: () => string;
  private readonly intervalMs: number;

  constructor(newId: () => string, intervalMs: number = LINE_INTERVAL_MS) {
    this.newId = newId;
    this.intervalMs = intervalMs;
  }

  // An agent posts. Returns the post as it will be shown and whether it's on the line now or
  // waiting its turn; null when there was nothing to show.
  post(agent: string, input: PostInput, now: number): { post: LinePost; shown: boolean } | null {
    const text = plainText(input.text, LINE_MAX_CHARS);
    if (!text) return null;
    const post: LinePost = { id: this.newId(), agent, space: input.space ?? null, item: input.item ?? null, text, needsYou: Boolean(input.needsYou), at: now };
    let lane = this.lanes.get(agent);
    if (!lane) this.lanes.set(agent, (lane = { lastShown: -Infinity, waiting: null }));
    if (now - lane.lastShown >= this.intervalMs && !lane.waiting) {
      this.show(post, lane, now);
      return { post, shown: true };
    }
    // Too soon: it waits, in place of whatever was waiting. A request for the user that is
    // waiting isn't lost to an ordinary update that follows it.
    if (lane.waiting?.needsYou && !post.needsYou) return { post: lane.waiting, shown: false };
    lane.waiting = post;
    return { post, shown: false };
  }

  // Puts on the line every waiting post whose turn has come. Returns them.
  due(now: number): LinePost[] {
    const out: LinePost[] = [];
    for (const lane of this.lanes.values()) {
      if (!lane.waiting || now - lane.lastShown < this.intervalMs) continue;
      const post = { ...lane.waiting, at: now };
      lane.waiting = null;
      this.show(post, lane, now);
      out.push(post);
    }
    return out;
  }

  // When the next waiting post is due, or null when none waits.
  nextDue(): number | null {
    let next: number | null = null;
    for (const lane of this.lanes.values()) if (lane.waiting) next = Math.min(next ?? Infinity, lane.lastShown + this.intervalMs);
    return next;
  }

  private show(post: LinePost, lane: Lane, now: number): void {
    lane.lastShown = now;
    // One open request per agent: a new one stands in for the old.
    if (post.needsYou) this.shown = this.shown.filter((p) => !(p.needsYou && p.agent === post.agent));
    this.shown.unshift(post);
    // The oldest ordinary posts go first; a request for the user is never pushed out by updates.
    while (this.shown.length > LINE_KEEP) {
      let at = -1;
      for (let i = this.shown.length - 1; i >= 0; i--) {
        if (!this.shown[i]!.needsYou) {
          at = i;
          break;
        }
      }
      this.shown.splice(at >= 0 ? at : this.shown.length - 1, 1);
    }
  }

  // The user's ×. A request for the user isn't cleared by it.
  dismiss(id: string): boolean {
    const post = this.shown.find((p) => p.id === id);
    if (!post || post.needsYou) return false;
    this.shown = this.shown.filter((p) => p !== post);
    return true;
  }

  // Clears every ordinary post. Requests stay.
  dismissAll(): void {
    this.shown = this.shown.filter((p) => p.needsYou);
  }

  // A request for the user has been dealt with: by the user, or withdrawn by its agent. With an
  // item, only a request about that item. Returns the requests cleared.
  answer(agent: string, item?: string | null): LinePost[] {
    const lane = this.lanes.get(agent);
    if (lane?.waiting?.needsYou && (item == null || lane.waiting.item === item)) lane.waiting = null;
    const cleared = this.shown.filter((p) => p.needsYou && p.agent === agent && (item == null || p.item === item));
    if (cleared.length) this.shown = this.shown.filter((p) => !cleared.includes(p));
    return cleared;
  }

  answerById(id: string): LinePost | null {
    const post = this.shown.find((p) => p.id === id && p.needsYou);
    if (!post) return null;
    this.shown = this.shown.filter((p) => p !== post);
    return post;
  }

  // An item has gone back to its space (or closed): posts about it stay as words, but no longer
  // lead anywhere, and a request about it is over.
  forgetItem(item: string): void {
    this.shown = this.shown.filter((p) => !(p.needsYou && p.item === item)).map((p) => (p.item === item ? { ...p, item: null } : p));
    for (const lane of this.lanes.values()) {
      if (lane.waiting?.item !== item) continue;
      lane.waiting = lane.waiting.needsYou ? null : { ...lane.waiting, item: null };
    }
  }

  // An agent is gone from the config: everything of its goes.
  forgetAgent(agent: string): void {
    this.shown = this.shown.filter((p) => p.agent !== agent);
    this.lanes.delete(agent);
  }

  // Whether an agent has a request for the user open or waiting.
  needsYou(agent: string): boolean {
    return this.shown.some((p) => p.needsYou && p.agent === agent) || Boolean(this.lanes.get(agent)?.waiting?.needsYou);
  }

  // What the line holds, newest first.
  posts(): readonly LinePost[] {
    return this.shown;
  }
}
