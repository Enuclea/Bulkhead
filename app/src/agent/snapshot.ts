// A page as an agent's tools read it: the accessibility tree, as indented lines, with a
// reference on everything that can be clicked or typed into.
//
// It is built from what the page shows to assistive technology, never from its markup: a
// password field's text is not in it (the browser gives dots), and neither are hidden fields or
// inline scripts, which is where pages keep tokens.
//
// Pure: no Electron, no Node.

export type AxValue = { value?: unknown };
export type AxNode = {
  nodeId?: string;
  ignored?: boolean;
  role?: AxValue;
  name?: AxValue;
  value?: AxValue;
  description?: AxValue;
  properties?: { name?: string; value?: AxValue }[];
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
};

export const SNAPSHOT_MAX_LINES = 1500;
const MAX_TEXT = 200;
const MAX_DEPTH = 40;

// What takes a click or typing: these get a reference.
const INTERACTIVE: ReadonlySet<string> = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem', 'listbox', 'textfield', 'popupbutton', 'togglebutton', 'colorwell', 'datefield', 'inputtime']);
// Roles that say nothing by themselves: their children are shown in their place.
const TRANSPARENT: ReadonlySet<string> = new Set(['none', 'generic', 'presentation', 'inlinetextbox', 'linebreak', 'rootwebarea', 'webarea', 'genericcontainer', 'ignored', 'layouttable', 'layouttablerow', 'layouttablecell', 'paragraph', 'group', 'section', 'div', 'unknown', 'iframepresentational']);
// Shown with their value after a colon.
const VALUED: ReadonlySet<string> = new Set(['textbox', 'searchbox', 'combobox', 'slider', 'spinbutton', 'textfield', 'datefield', 'inputtime', 'colorwell']);
const FLAGS: readonly string[] = ['checked', 'pressed', 'selected', 'expanded', 'disabled', 'required', 'readonly', 'focused', 'invalid', 'modal', 'multiline'];

const quote = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

export type Snapshot = { text: string; refs: Map<string, number>; truncated: boolean };

// `clean` is applied to every piece of the page's own text (names, values, addresses) before it
// is put on a line, so what it takes out can't take the line's own punctuation with it.
export function renderSnapshot(nodes: readonly AxNode[], clean: (text: string) => string = (s) => s): Snapshot {
  const text = (v: AxValue | undefined): string => {
    const raw = v?.value;
    if (typeof raw !== 'string' && typeof raw !== 'number') return '';
    const flat = clean(String(raw).replace(/\s+/g, ' ').trim());
    return flat.length > MAX_TEXT ? `${flat.slice(0, MAX_TEXT - 1)}…` : flat;
  };
  const byId = new Map<string, AxNode>();
  for (const n of nodes) if (n && typeof n.nodeId === 'string') byId.set(n.nodeId, n);
  const refs = new Map<string, number>();
  const lines: string[] = [];
  let truncated = false;
  const seen = new Set<string>();

  const walk = (id: string, depth: number, parentName: string): void => {
    const node = byId.get(id);
    if (!node || seen.has(id) || depth > MAX_DEPTH) return;
    seen.add(id);
    if (lines.length >= SNAPSHOT_MAX_LINES) {
      truncated = true;
      return;
    }
    const role = text(node.role);
    const kind = role.toLowerCase();
    const name = text(node.name);
    const props = new Map<string, unknown>();
    for (const p of node.properties ?? []) if (p && typeof p.name === 'string') props.set(p.name, p.value?.value);
    const interactive = INTERACTIVE.has(kind) || props.get('focusable') === true;
    let shownName = parentName;
    let childDepth = depth;
    const hidden = node.ignored === true || !role || TRANSPARENT.has(kind);
    if (kind === 'statictext' || kind === 'text') {
      // Text that only repeats what the thing it's in is called adds nothing.
      if (name && !parentName.includes(name)) lines.push(`${'  '.repeat(depth)}- text: ${quote(name)}`);
      return;
    }
    if (!hidden || (interactive && node.ignored !== true && role)) {
      let line = `${'  '.repeat(depth)}- ${role}`;
      if (name) line += ` ${quote(name)}`;
      const level = props.get('level');
      if (typeof level === 'number') line += ` [level=${level}]`;
      for (const flag of FLAGS) {
        const v = props.get(flag);
        if (v === true || v === 'true') line += ` [${flag}]`;
        else if (flag === 'checked' && v === 'mixed') line += ' [checked=mixed]';
      }
      if (interactive && typeof node.backendDOMNodeId === 'number') {
        const ref = `e${refs.size + 1}`;
        refs.set(ref, node.backendDOMNodeId);
        line += ` [ref=${ref}]`;
      }
      const raw = props.get('url');
      const url = kind === 'link' && typeof raw === 'string' ? clean(raw.replace(/\s+/g, '')) : '';
      if (url) line += ` [url=${url.length > 300 ? `${url.slice(0, 299)}…` : url}]`;
      const value = text(node.value);
      if (value && VALUED.has(kind)) line += `: ${quote(value)}`;
      lines.push(line);
      shownName = name;
      childDepth = depth + 1;
    }
    for (const child of node.childIds ?? []) if (typeof child === 'string') walk(child, childDepth, shownName);
  };

  const roots = nodes.filter((n) => n && typeof n.nodeId === 'string' && (typeof n.parentId !== 'string' || !byId.has(n.parentId)));
  for (const root of roots) walk(root.nodeId!, 0, '');
  if (truncated) lines.push(`(the page goes on; only the first ${SNAPSHOT_MAX_LINES} lines are shown)`);
  return { text: lines.join('\n'), refs, truncated };
}
