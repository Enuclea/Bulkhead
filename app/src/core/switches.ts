// The command-line switches Bulkhead refuses.
//
// Chromium can be told at launch to open a debugging port or pipe, and whoever connects to it
// drives the browser: reads every page, every cookie, and types into any site as the person
// signed in. Any program on the Mac can start an app with a switch. Chrome ignores these for a
// real profile; Bulkhead refuses them outright, because even a throwaway profile here has the
// 1Password extension in it, connected to the 1Password app.
//
// Pure: no Electron, no Node, no DOM. main.ts takes the switches off Chromium's command line
// before Chromium acts on them.

export const DRIVING_SWITCHES: readonly string[] = ['remote-debugging-port', 'remote-debugging-pipe', 'remote-debugging-address', 'remote-debugging-targets', 'remote-allow-origins'];

// The names, as written, of the refused switches among a process's arguments. Chromium takes a
// switch with one dash or two, with or without a value, and stops looking after a bare "--".
export function drivingSwitches(argv: readonly string[]): string[] {
  const found: string[] = [];
  for (const a of argv) {
    if (a === '--') break;
    const m = /^--?([^=-][^=]*)(?:=.*)?$/s.exec(a);
    if (!m) continue;
    const name = m[1]!;
    if (DRIVING_SWITCHES.includes(name.toLowerCase()) && !found.includes(name)) found.push(name);
  }
  return found;
}
