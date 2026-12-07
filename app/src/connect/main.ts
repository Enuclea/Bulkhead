// bulkhead-connect: the helper that runs on an agent's machine (decision D8). Built into one
// file, dist/bulkhead-connect.cjs, that needs only Node.
//
// Node only: no Electron.

import path from 'node:path';
import { cli } from './cli.ts';

declare const __BUILD__: { version: string; commit: string } | undefined;

const version = typeof __BUILD__ !== 'undefined' && __BUILD__ ? `${__BUILD__.version} (${__BUILD__.commit})` : 'dev';

void cli(process.argv.slice(2), {
  out: (text) => process.stdout.write(`${text}\n`),
  err: (text) => process.stderr.write(`${text}\n`),
  version,
  program: [process.execPath, path.resolve(process.argv[1] ?? 'bulkhead-connect')],
}).then((code) => {
  process.exitCode = code;
});
