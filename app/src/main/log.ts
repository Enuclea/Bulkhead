// The app's log: one file under ~/Library/Logs/Bulkhead, and the console when something is
// reading it. URLs are logged as their host only (a path or query can carry a token), and message
// contents from extensions are never logged.

import fs from 'node:fs';
import path from 'node:path';

const MAX_BYTES = 5 * 1024 * 1024;

export class Logger {
  readonly file: string;
  private stream: fs.WriteStream | null = null;
  private consoleOpen = true;

  constructor(dir: string, name = 'bulkhead.log') {
    this.file = path.join(dir, name);
    try {
      fs.mkdirSync(dir, { recursive: true });
      // Keep one earlier log: enough to look back a session, never unbounded.
      if (fs.existsSync(this.file) && fs.statSync(this.file).size > MAX_BYTES) fs.renameSync(this.file, `${this.file}.1`);
      this.stream = fs.createWriteStream(this.file, { flags: 'a' });
      this.stream.on('error', () => {
        this.stream = null;
      });
    } catch {
      this.stream = null;
    }
    // Whatever started the app can stop reading its output: a closed terminal, or a test run that
    // was stopped. Writing to the console then fails with EPIPE, and with no handler for that error
    // Electron shows an "Uncaught Exception" dialog for every log line. Logging must never take the
    // app down: after the first error, stop writing to the console and keep only the file.
    for (const s of [process.stdout, process.stderr]) s.on('error', () => (this.consoleOpen = false));
  }

  log = (source: string, message: string, extra?: unknown): void => {
    let tail = '';
    if (extra !== undefined) {
      try {
        tail = ` ${JSON.stringify(extra)}`;
      } catch {
        tail = ` ${String(extra)}`;
      }
    }
    const line = `${new Date().toISOString()} [${source}] ${message}${tail}`;
    if (this.consoleOpen) {
      try {
        console.log(line);
      } catch {
        this.consoleOpen = false;
      }
    }
    this.stream?.write(`${line}\n`);
  };

  close(): void {
    this.stream?.end();
    this.stream = null;
    this.consoleOpen = false;
  }
}
