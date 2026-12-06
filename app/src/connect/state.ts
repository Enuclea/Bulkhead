// What the helper keeps between runs: one file for each agent paired on this machine, readable
// by its owner only. It holds this helper's private key, so it is the thing to protect here.
//
// Node only: no Electron.

import { X509Certificate, createPrivateKey, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writePrivate } from '../link/identity.ts';

export const DEFAULT_LISTEN = 9222;
// What a program on this machine presents to use the helper: "bhc1_" and 32 random bytes.
export const TOKEN_PREFIX = 'bhc1_';

export type HelperState = {
  v: 1;
  // Where Bulkhead listens, as the pairing code said.
  host: string;
  port: number;
  // This helper's own key and certificate.
  key: string;
  cert: string;
  // Bulkhead's certificate, whole: the pin.
  bulkhead: string;
  // The name Bulkhead knows this agent by. For messages only: it decides nothing.
  agent: string;
  // What a program on this machine must present to use the helper's endpoints.
  token: string;
  // The loopback port the helper serves on.
  listen: number;
  pairedAt: number;
};

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

export const newToken = (): string => TOKEN_PREFIX + randomBytes(32).toString('base64url');

// Where an agent's state is kept: ~/.bulkhead-connect/<name>.json. Each agent paired on a
// machine has a name of its own there, and with it its own key, token and port.
export function stateFile(name: string, home: string = os.homedir()): string {
  if (!NAME.test(name)) throw new Error(`"${name}" can't be a name here: use letters, digits, - and _ (40 at most)`);
  return path.join(home, '.bulkhead-connect', `${name}.json`);
}

const isPort = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 65535;

// Reads a saved state. Throws, with words for the person who ran the helper, when the file is
// there and isn't one; returns null when there is no file.
export function readState(file: string): HelperState | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`${file} can't be read: ${(e as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${file} isn't a saved pairing`);
  }
  const s = raw as Partial<HelperState> | null;
  if (
    !s ||
    typeof s !== 'object' ||
    s.v !== 1 ||
    typeof s.host !== 'string' ||
    !s.host ||
    !isPort(s.port) ||
    typeof s.key !== 'string' ||
    typeof s.cert !== 'string' ||
    typeof s.bulkhead !== 'string' ||
    typeof s.token !== 'string' ||
    !s.token.startsWith(TOKEN_PREFIX) ||
    s.token.length < TOKEN_PREFIX.length + 40 ||
    !isPort(s.listen)
  ) {
    throw new Error(`${file} isn't a saved pairing`);
  }
  try {
    if (!new X509Certificate(s.cert).checkPrivateKey(createPrivateKey(s.key))) throw new Error('mismatch');
    new X509Certificate(s.bulkhead);
  } catch {
    throw new Error(`${file} is damaged: its key and certificates don't fit together. Pair again`);
  }
  // It holds a private key. If anyone else could read it, they no longer can.
  try {
    if ((fs.statSync(file).mode & 0o077) !== 0) fs.chmodSync(file, 0o600);
  } catch {}
  return { v: 1, host: s.host, port: s.port, key: s.key, cert: s.cert, bulkhead: s.bulkhead, agent: typeof s.agent === 'string' ? s.agent : '', token: s.token, listen: s.listen, pairedAt: typeof s.pairedAt === 'number' ? s.pairedAt : 0 };
}

export function writeState(file: string, state: HelperState): void {
  writePrivate(file, `${JSON.stringify(state, null, 2)}\n`);
}
