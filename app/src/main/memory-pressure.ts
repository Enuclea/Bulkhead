// Tells the app when macOS is short of memory, so every lifecycle policy can tighten one step.
//
// Electron 45 has no memory-pressure event, and `process.getSystemMemoryInfo()` gives no pressure
// figure on macOS (its docs name one only for Linux). macOS's own answer is the kernel's
// `kern.memorystatus_vm_pressure_level`: 1 normal, 2 warning, 4 critical. It is the level behind
// the colour of Activity Monitor's Memory Pressure graph. Node has no binding for it, so it's read
// with `sysctl` twice a minute, which costs nothing worth measuring.

import { execFile } from 'node:child_process';

export type PressureLevel = 'normal' | 'warning' | 'critical';

export function parsePressureLevel(stdout: string): PressureLevel | null {
  const n = Number(String(stdout).trim());
  return n === 1 ? 'normal' : n === 2 ? 'warning' : n === 4 ? 'critical' : null;
}

export function readPressureLevel(): Promise<PressureLevel | null> {
  return new Promise((resolve) => {
    execFile('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { timeout: 5000 }, (err, stdout) => resolve(err ? null : parsePressureLevel(stdout)));
  });
}

// Pressure comes on at the first warning or critical reading. It goes off only after a run of
// normal readings, so a system hovering at the edge doesn't flip every policy back and forth.
export class PressureWatcher {
  private on = false;
  private calm = 0;
  private readonly read: () => Promise<PressureLevel | null>;
  private readonly onChange: (on: boolean, level: PressureLevel) => void;
  private readonly calmReadings: number;

  constructor(opts: { read: () => Promise<PressureLevel | null>; onChange: (on: boolean, level: PressureLevel) => void; calmReadings?: number }) {
    this.read = opts.read;
    this.onChange = opts.onChange;
    this.calmReadings = opts.calmReadings ?? 4;
  }

  async check(): Promise<void> {
    const level = await this.read();
    if (level === null) return; // a failed reading says nothing either way
    if (level !== 'normal') {
      this.calm = 0;
      if (!this.on) {
        this.on = true;
        this.onChange(true, level);
      }
      return;
    }
    if (!this.on) return;
    this.calm += 1;
    if (this.calm >= this.calmReadings) {
      this.on = false;
      this.calm = 0;
      this.onChange(false, level);
    }
  }
}
