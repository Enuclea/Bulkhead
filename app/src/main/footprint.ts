// Memory by process, for the footprint budgets (decision D6, spike S5).
//
// The figure used is macOS's "physical footprint" per process, the one Activity Monitor's Memory
// column shows. Summing working sets instead counts the shared Chromium framework once per
// process and overstates the total.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

// Parses `top -l 1 -stats pid,mem -pid …`. Returns { pid: MB }.
export function parseTopMem(stdout: string): Record<string, number> {
  const unit: Record<string, number> = { B: 1 / 1048576, K: 1 / 1024, M: 1, G: 1024 };
  const out: Record<string, number> = {};
  for (const line of String(stdout).split('\n')) {
    const m = /^\s*(\d+)\s+([\d.]+)([BKMG])[+-]?\s*$/.exec(line);
    if (m) out[m[1]!] = Number(m[2]) * unit[m[3]!]!;
  }
  return out;
}

export async function footprintsMB(pids: number[]): Promise<Record<string, number> | null> {
  if (process.platform !== 'darwin' || !pids.length) return null;
  try {
    const argv = ['-l', '1', '-stats', 'pid,mem'];
    for (const pid of pids) argv.push('-pid', String(pid));
    const { stdout } = await execFileP('top', argv, { timeout: 15000 });
    const out = parseTopMem(stdout);
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}

export type ProcessRow = { pid: number; type: string; role: string; footprintMB: number | null; workingSetMB: number };

export type MemoryReport = {
  rows: ProcessRow[];
  // Main + shell UI + GPU + network and other utility processes: what the app costs with no tabs.
  baseMB: number | null;
  // The GPU process alone. It swings with what's on screen, so comparisons often leave it out.
  gpuMB: number | null;
  totalMB: number | null;
};

type Metric = { pid: number; type: string; name?: string; serviceName?: string; memory: { workingSetSize: number } };

export async function memoryReport(metrics: Metric[], roles: Map<number, string>): Promise<MemoryReport> {
  const fp = await footprintsMB(metrics.map((p) => p.pid));
  const rows: ProcessRow[] = metrics.map((p) => {
    let role = roles.get(p.pid);
    if (!role) role = p.type === 'Browser' ? 'main' : p.type === 'GPU' ? 'gpu' : p.type === 'Tab' ? 'extension worker or other renderer' : p.serviceName || p.name || p.type;
    const f = fp?.[String(p.pid)];
    return { pid: p.pid, type: p.type, role, footprintMB: f === undefined ? null : Math.round(f * 10) / 10, workingSetMB: Math.round(p.memory.workingSetSize / 1024) };
  });
  const sum = (pred: (r: ProcessRow) => boolean): number | null => (fp ? Math.round(rows.filter(pred).reduce((a, r) => a + (r.footprintMB ?? 0), 0)) : null);
  const isBase = (r: ProcessRow): boolean => r.role === 'main' || r.role === 'shell UI' || r.type === 'GPU' || r.type === 'Utility';
  return { rows, baseMB: sum(isBase), gpuMB: sum((r) => r.type === 'GPU'), totalMB: sum(() => true) };
}
