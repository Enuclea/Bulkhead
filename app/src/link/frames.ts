// How messages travel between Bulkhead and the helper on an agent's machine: each is JSON,
// preceded by its length as four bytes. Nothing else is spoken on that connection. There is no
// HTTP and no WebSocket there, so no parser for either is ever exposed to the network.
//
// Both ends use this file. Node only: no Electron.

// The longest message either side accepts. A screenshot of a large page is the biggest thing
// that travels.
export const MAX_FRAME = 64 * 1024 * 1024;

export class FrameError extends Error {}

export type Frame = Record<string, unknown> & { t: string };

export function encodeFrame(message: Frame): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  if (body.length > MAX_FRAME) throw new FrameError('a message was too large to send');
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32BE(body.length, 0);
  return Buffer.concat([head, body]);
}

// Turns the bytes of a connection back into messages. `max` is the longest message this reader
// will take: a length beyond it is refused as soon as it is read, before any of the message
// is kept.
export class FrameReader {
  private readonly max: number;
  private chunks: Buffer[] = [];
  private size = 0;

  constructor(max: number = MAX_FRAME) {
    this.max = max;
  }

  // How many bytes are held, waiting for the rest of a message.
  get pending(): number {
    return this.size;
  }

  // Takes what arrived and returns every message that is now complete. Throws a FrameError
  // when what arrived can't be one; the connection is then no good.
  push(chunk: Buffer): Frame[] {
    this.chunks.push(chunk);
    this.size += chunk.length;
    const out: Frame[] = [];
    for (;;) {
      if (this.size < 4) return out;
      if (this.chunks[0]!.length < 4) this.chunks = [Buffer.concat(this.chunks)];
      const length = this.chunks[0]!.readUInt32BE(0);
      if (length > this.max) throw new FrameError('a message was too large');
      if (this.size < 4 + length) return out;
      const all = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);
      const body = all.subarray(4, 4 + length);
      const rest = all.subarray(4 + length);
      this.chunks = rest.length ? [rest] : [];
      this.size = rest.length;
      let value: unknown;
      try {
        value = JSON.parse(body.toString('utf8'));
      } catch {
        throw new FrameError("a message wasn't JSON");
      }
      if (typeof value !== 'object' || value === null || Array.isArray(value) || typeof (value as { t?: unknown }).t !== 'string') throw new FrameError("a message wasn't one of ours");
      out.push(value as Frame);
    }
  }
}
