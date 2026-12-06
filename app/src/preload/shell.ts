// Preload for the shell UI, the only privileged renderer. It exposes three things: the state to
// draw, a way to send commands (each checked again in the main process), and native menus.

import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('bulkhead', {
  onState: (fn: (state: unknown) => void) => {
    ipcRenderer.on('shell:state', (_e, state) => fn(state));
  },
  // The main process asks the shell to edit something in place: a native menu can't hold a text field.
  onEdit: (fn: (kind: string, id: string | null) => void) => {
    ipcRenderer.on('shell:edit', (_e, kind, id) => fn(kind, id));
  },
  ready: () => ipcRenderer.send('shell:ready'),
  send: (command: unknown) => ipcRenderer.send('shell:command', command),
  // Asks the main process for a native menu: for a tab, a space, an app, a group or the rail.
  menu: (kind: string, id: string | null, at: { x: number; y: number }) => ipcRenderer.send('shell:menu', kind, id, at),
});
