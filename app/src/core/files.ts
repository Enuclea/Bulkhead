// Names and sizes of files, for downloads.
//
// Pure: no Electron, no Node, no DOM.

// The first name that isn't taken: "report.pdf", then "report (1).pdf", "report (2).pdf". The
// number goes before the whole ending, so "logs.tar.gz" becomes "logs (1).tar.gz".
export function freeName(name: string, taken: (name: string) => boolean): string {
  if (!taken(name)) return name;
  let dot = name.lastIndexOf('.');
  if (dot > 0 && /\.tar$/i.test(name.slice(0, dot))) dot -= 4;
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ending = dot > 0 ? name.slice(dot) : '';
  for (let n = 1; n < 10_000; n++) {
    const candidate = `${stem} (${n})${ending}`;
    if (!taken(candidate)) return candidate;
  }
  return `${stem} (${Date.now()})${ending}`;
}

// A size as a person reads it: "812 KB", "1.4 MB". Decimal units, as Finder shows them.
export function fileSize(bytes: number): string {
  if (!(bytes >= 0)) return '';
  if (bytes < 1000) return `${Math.round(bytes)} bytes`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1000;
  let u = 0;
  while (v >= 999.5 && u < units.length - 1) {
    v /= 1000;
    u += 1;
  }
  return `${v >= 100 || u === 0 ? Math.round(v) : v.toFixed(1)} ${units[u]}`;
}
