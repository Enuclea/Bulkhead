// The activity log on disk: one JSON object a line, appended as things happen.
//
// It says what agents did on whose pages, so it is kept like the rest of the browser's private
// state: readable by its owner only. It doesn't grow for ever: at a size it is set aside as the
// one older file, in place of the older file before it. No Electron.

import fs from 'node:fs';
import { parseActivity, type Activity } from '../core/activity.ts';

export const ACTIVITY_MAX_BYTES = 8 * 1024 * 1024;

export function activityFile(file: string, options: { maxBytes?: number } = {}): { append(entry: Activity): void; read(): Activity[] } {
  const max = options.maxBytes ?? ACTIVITY_MAX_BYTES;
  const older = `${file}.1`;
  // How big the file is. Asked of the disk once; kept from then on.
  let size = -1;
  // A file someone made readable to others is narrowed again.
  const narrow = (f: string): void => {
    try {
      if (fs.statSync(f).mode & 0o077) fs.chmodSync(f, 0o600);
    } catch {}
  };
  const lines = (f: string): Activity[] => {
    try {
      return parseActivity(fs.readFileSync(f, 'utf8'));
    } catch {
      return [];
    }
  };
  return {
    append(entry) {
      if (size < 0) {
        narrow(older);
        try {
          size = fs.statSync(file).size;
          narrow(file);
        } catch {
          size = 0;
        }
      }
      const line = `${JSON.stringify(entry)}\n`;
      const bytes = Buffer.byteLength(line);
      if (size > 0 && size + bytes > max) {
        fs.renameSync(file, older);
        size = 0;
      }
      fs.appendFileSync(file, line, { mode: 0o600 });
      size += bytes;
    },
    read() {
      return [...lines(older), ...lines(file)];
    },
  };
}
