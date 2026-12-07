// What the agent bridge needs from the rest of Bulkhead. The product logic (browser/browser.ts)
// is the host; the engine carries a page's debugging channel. The bridge holds no list of its
// own of what an agent may reach: it asks the host, for every command.

import type { AgentEvent, AgentStatus, AgentTarget } from '../browser/agents.ts';
import type { McpSettings } from '../core/listen.ts';
import type { DebugChannel, EngineView } from '../engine/engine.ts';

export type AgentInfo = { id: string; name: string; color: string; remote: boolean; paired: boolean; where: string; ownSpace: boolean; holds: number; links: number; status: AgentStatus };

export interface BridgeHost {
  agentList(): AgentInfo[];
  // MCP as it is set: whether agents can connect at all, and the networks to listen on.
  mcp(): McpSettings;
  // Why this agent can connect to nothing as MCP is set (it is off, or doesn't listen where
  // the agent is), or null when it can.
  agentBarred(agentId: string): string | null;
  // Everything in one agent's hands, and nothing else.
  agentTargets(agentId: string): AgentTarget[];
  // The page behind a name, if it is in that agent's hands right now and open.
  agentHold(agentId: string, itemId: unknown): { view: EngineView; target: AgentTarget } | null;
  agentUsed(agentId: string, itemId: unknown): void;
  agentDid(agentId: string, itemId: unknown, detail: string): void;
  agentRefused(agentId: string, itemId: unknown, detail: string): void;
  agentOpen(agentId: string, itemId: unknown): Promise<string | null>;
  agentNewTab(agentId: string, url: unknown, beside?: unknown): { item: string } | { refused: string };
  agentClose(agentId: string, itemId: unknown): Promise<string | null>;
  agentPost(agentId: string, input: { text: unknown; item?: unknown; needsYou?: boolean }): { shown: boolean } | { refused: string };
  agentStatus(agentId: string, status: unknown): string | null;
  agentHandBack(agentId: string, itemId?: unknown): number | { refused: string };
  agentLinked(agentId: string, delta: 1 | -1, how: string): void;
  onAgentEvent(listener: (event: AgentEvent) => void): () => void;
}

export interface BridgeEngine {
  targetId(view: EngineView): Promise<string>;
  attach(view: EngineView): Promise<DebugChannel>;
  detach(view: EngineView): void;
}

// What the browser says it is, to a client that asks.
export type BrowserVersion = { product: string; userAgent: string; jsVersion: string };

// One way of sending protocol messages to an agent: a WebSocket on this Mac, or a channel of
// the pinned connection to another machine.
export type Pipe = {
  send(text: string): void;
  close(reason: string): void;
};
