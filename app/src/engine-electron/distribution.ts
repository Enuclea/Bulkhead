// The one place that knows which Electron distribution this is.
//
// Stock Electron has no Widevine, so DRM media (Spotify's web player, Netflix) can't play. Decision
// D13 plans a move to castlabs' Electron for Content Security (ECS), which is the same Electron
// with Widevine added. Spike S6 confirms or reverses that. Making the move is:
//   1. package.json: "electron": "github:castlabs/electron-releases#v45.5.0+wvcus"
//   2. scripts/mac-build.sh: the VMP signing step, before codesign (the hook is already there)
//   3. nothing here: ECS exposes `components`, and this waits for it when it exists.

import * as electron from 'electron';

type Components = { whenReady(): Promise<unknown>; status(): unknown };

export function distributionName(): string {
  return (electron as unknown as { components?: Components }).components ? 'Electron for Content Security' : 'Electron';
}

// Resolves when DRM playback is possible (ECS installs Widevine at runtime), or at once on stock
// Electron. Never rejects: a browser without DRM is still a browser.
export async function whenDistributionReady(log: (message: string) => void): Promise<void> {
  const components = (electron as unknown as { components?: Components }).components;
  if (!components) return;
  try {
    await components.whenReady();
    log('Widevine is ready');
  } catch (e) {
    log(`Widevine isn't available: ${(e as Error).message}`);
  }
}
