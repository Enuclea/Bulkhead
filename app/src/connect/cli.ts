// bulkhead-connect's command line: what a person types on an agent's machine.
//
// Node only: no Electron.

import fs from 'node:fs';
import path from 'node:path';
import { endpoints, pairAndSave, startHelper, type Running } from './helper.ts';
import { readState, stateFile, type HelperState } from './state.ts';

export type Io = {
  out: (text: string) => void;
  err: (text: string) => void;
  // Where ~ is, for tests.
  home?: string;
  // Called once the helper is running, with the way to stop it; `run` then returns when it has
  // stopped. Left out, `run` goes on until the process is told to end.
  running?: (helper: Running) => void;
  version: string;
  // The command that starts this program, for the service definition.
  program?: string[];
};

const HELP = `bulkhead-connect: lets an agent on this machine use what you lend it in Bulkhead.

  bulkhead-connect pair <code> [--name <name>] [--port <port>] [--bulkhead-host <address>]
      Pairs this machine's agent with Bulkhead, once. Make the code in Bulkhead ("Pair an
      Agent…"); it works once, for 90 seconds. --port is the port the helper will serve on
      here (9222 unless you say otherwise). --bulkhead-host is for when this machine reaches
      Bulkhead at another address than the one the code names (Bulkhead says which it listens
      on); who answers there is still checked against the code.

  bulkhead-connect run [--name <name>]
      Runs the helper: it serves MCP and CDP on this machine only, and reaches Bulkhead
      whenever something is lent to this agent. Until then there is nothing to reach.

  bulkhead-connect show [--name <name>]
      Shows the addresses and the token an agent on this machine uses.

  bulkhead-connect launchd [--name <name>]
      Prints a launchd agent that keeps the helper running on a Mac.

  bulkhead-connect forget [--name <name>]
      Deletes this machine's side of a pairing. Unpair the agent in Bulkhead as well.

Each agent paired on a machine has its own --name (and with it its own key, token and port);
without one the name is "default". Other options: --bulkhead-host and --bulkhead-port for
run as well, when Bulkhead's address has changed since pairing.`;

class Usage extends Error {}

function parse(argv: string[]): { command: string; rest: string[]; flags: Map<string, string> } {
  const flags = new Map<string, string>();
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--help' || a === '-h') flags.set('help', '1');
    else if (a === '--version' || a === '-v') flags.set('version', '1');
    else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const key = eq < 0 ? a.slice(2) : a.slice(2, eq);
      if (!['name', 'port', 'bulkhead-host', 'bulkhead-port'].includes(key)) throw new Usage(`unknown option --${key}`);
      const value = eq < 0 ? argv[++i] : a.slice(eq + 1);
      if (value === undefined || value === '') throw new Usage(`--${key} needs a value`);
      flags.set(key, value);
    } else rest.push(a);
  }
  return { command: rest.shift() ?? '', rest, flags };
}

function port(text: string | undefined, what: string): number | undefined {
  if (text === undefined) return undefined;
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Usage(`${what} must be a port number`);
  return n;
}

const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function describe(state: HelperState, file: string): string {
  const e = endpoints(state);
  return [
    `Paired with Bulkhead${state.agent ? ` as ${state.agent}` : ''} (Bulkhead at ${state.host}:${state.port}).`,
    `Saved in ${file}, which only you can read: it holds this machine's key.`,
    '',
    'While the helper runs, an agent on this machine uses:',
    `  MCP   ${e.mcp}`,
    `        with the header   Authorization: Bearer ${e.token}`,
    `  CDP   ${e.cdp}`,
    '',
    'Nothing is behind either until you lend this agent something in Bulkhead.',
  ].join('\n');
}

// Runs one command. Resolves to the exit code.
export async function cli(argv: string[], io: Io): Promise<number> {
  let args: ReturnType<typeof parse>;
  try {
    args = parse(argv);
    if (args.flags.has('version')) {
      io.out(`bulkhead-connect ${io.version}`);
      return 0;
    }
    if (args.flags.has('help') || !args.command || args.command === 'help') {
      io.out(HELP);
      return 0;
    }
    const name = args.flags.get('name') ?? 'default';
    const file = stateFile(name, io.home);
    switch (args.command) {
      case 'pair': {
        const code = args.rest[0];
        if (!code) throw new Usage('pair needs the code from Bulkhead: bulkhead-connect pair bhk1_…');
        const state = await pairAndSave(file, code, { listen: port(args.flags.get('port'), '--port'), host: args.flags.get('bulkhead-host'), port: port(args.flags.get('bulkhead-port'), '--bulkhead-port') });
        io.out(`${describe(state, file)}\n\nStart the helper:   bulkhead-connect run${name === 'default' ? '' : ` --name ${name}`}`);
        return 0;
      }
      case 'show': {
        const state = readState(file);
        if (!state) throw new Usage(`nothing is paired here${name === 'default' ? '' : ` as "${name}"`} yet: bulkhead-connect pair <code>`);
        io.out(describe(state, file));
        return 0;
      }
      case 'forget': {
        if (!fs.existsSync(file)) {
          io.out('Nothing was paired here under that name.');
          return 0;
        }
        fs.rmSync(file);
        io.out(`Forgotten: ${file} is deleted, and with it this machine's key. Unpair the agent in Bulkhead as well.`);
        return 0;
      }
      case 'launchd': {
        if (!readState(file)) throw new Usage(`nothing is paired here${name === 'default' ? '' : ` as "${name}"`} yet: bulkhead-connect pair <code>`);
        const label = `com.enuclea.bulkhead-connect.${name}`;
        const program = [...(io.program ?? ['bulkhead-connect']), 'run', '--name', name];
        const logFile = path.join(path.dirname(file), `${name}.log`);
        io.out(
          [
            '<?xml version="1.0" encoding="UTF-8"?>',
            '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
            '<plist version="1.0">',
            '<dict>',
            `  <key>Label</key><string>${xml(label)}</string>`,
            '  <key>ProgramArguments</key>',
            '  <array>',
            ...program.map((p) => `    <string>${xml(p)}</string>`),
            '  </array>',
            '  <key>RunAtLoad</key><true/>',
            '  <key>KeepAlive</key><true/>',
            '  <key>ProcessType</key><string>Background</string>',
            `  <key>StandardErrorPath</key><string>${xml(logFile)}</string>`,
            '</dict>',
            '</plist>',
          ].join('\n'),
        );
        io.err(`Save that as ~/Library/LaunchAgents/${label}.plist, then:  launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/${label}.plist`);
        return 0;
      }
      case 'run': {
        const state = readState(file);
        if (!state) throw new Usage(`nothing is paired here${name === 'default' ? '' : ` as "${name}"`} yet: bulkhead-connect pair <code>`);
        const log = (message: string): void => io.err(`${new Date().toISOString()} ${message}`);
        const helper = await startHelper(state, { log, version: io.version, host: args.flags.get('bulkhead-host'), port: port(args.flags.get('bulkhead-port'), '--bulkhead-port'), listen: port(args.flags.get('port'), '--port') });
        log(`bulkhead-connect ${io.version}${state.agent ? ` for ${state.agent}` : ''}: serving MCP and CDP on 127.0.0.1:${helper.port}, for programs on this machine that present its token ("bulkhead-connect show")`);
        await new Promise<void>((resolve) => {
          let stopped: Promise<void> | null = null;
          const stop = (): Promise<void> => (stopped ??= helper.stop().then(resolve));
          if (io.running) io.running({ ...helper, stop });
          else {
            process.once('SIGINT', () => void stop());
            process.once('SIGTERM', () => void stop());
          }
        });
        return 0;
      }
      default:
        throw new Usage(`unknown command "${args.command}"`);
    }
  } catch (e) {
    io.err(e instanceof Usage ? `bulkhead-connect: ${e.message}\nTry: bulkhead-connect --help` : `bulkhead-connect: ${(e as Error).message}`);
    return e instanceof Usage ? 2 : 1;
  }
}
