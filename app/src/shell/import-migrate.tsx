// Native Bulkhead Import & Migrate stage view.
// Two-column contextual sandbox: editable copy of the running Bulkhead Space Bar on the left,
// incoming browser profiles/apps (or the 30-day Ghosted hold view) on the right. Keeps the live
// Bulkhead rail untouched until Apply, with Undo (⌘Z), Preview YAML, Reset, and non-destructive
// ghosting + 30-day holding Space.

import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Config } from '../core/types.ts';
import type { ImportMigrateView } from '../browser/shell-state.ts';
import {
  IMPORTED_GROUP_NAME,
  abbreviation,
  autoGhostUnimportedProfiles,
  buildGhostedSpace,
  configToSandboxSections,
  countGhosted,
  countUnimported,
  ghostExpiryDate,
  ghostedSpaceItemCount,
  hydrateProfiles,
  hydrateProfilesFromGhostedSpace,
  isGhostedSpaceDef,
  mergeSandboxIntoConfig,
  normUrl,
  rebaseSandboxSections,
  removeGhostedSpacesFromConfig,
  renderMergedConfigYaml,
  slugId,
  type DetectedSource,
  type HydratedImportItem,
  type HydratedImportProfile,
  type ImportProfile,
  type ImportSourceKind,
  type SandboxSection,
  type SandboxSpace,
} from '../core/import-migrate.ts';

export type ImportMigrateApi = {
  load(): Promise<{ config?: Config; sources?: DetectedSource[]; error?: string }>;
  pickFile(): Promise<{ canceled: boolean; kind?: ImportSourceKind; label?: string; profiles?: ImportProfile[]; error?: string }>;
  parseDropped(name: string, bytes: Uint8Array): Promise<{ ok: boolean; kind?: ImportSourceKind; label?: string; profiles?: ImportProfile[]; error?: string }>;
  apply(config: Config): Promise<{ ok: boolean; error?: string; backupFile?: string | null; revision?: number | null }>;
  deleteGhosted(): Promise<{ ok: boolean; removed?: boolean; error?: string; revision?: number | null }>;
  copyText(text: string): Promise<boolean>;
  exportYaml(yamlText: string): Promise<{ ok: boolean; canceled?: boolean; error?: string }>;
};

export const GHOST_SVG =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 13.5V7a4.5 4.5 0 0 1 9 0v6.5l-1.5-1.2-1.5 1.2L8 12.3l-1.5 1.2L5 12.3z"/><circle cx="6.5" cy="7" r=".65" fill="currentColor" stroke="none"/><circle cx="9.5" cy="7" r=".65" fill="currentColor" stroke="none"/></svg>';

type DragItemRef = { srcId: string; item: HydratedImportItem };
type DragPayload =
  | { kind: 'profile'; srcId: string; rescue: boolean }
  | { kind: 'items'; items: DragItemRef[]; rescue: boolean };

type UndoSnap = {
  sandboxSections: SandboxSection[];
  activeSpaceId: string;
  profiles: HydratedImportProfile[];
  stats: { newSpaces: number; importedApps: number };
  skipImportAutoGhost: boolean;
  holdingMode: boolean;
};

function allSpaces(sections: readonly SandboxSection[]): SandboxSpace[] {
  return sections.flatMap((s) => s.spaces);
}

function findSpace(sections: readonly SandboxSection[], id: string): SandboxSpace | undefined {
  return allSpaces(sections).find((s) => s.id === id);
}

function ghostSignatureOf(ghost: SandboxSpace | null): string {
  if (!ghost) return '';
  return JSON.stringify(ghost.appGroups.map((g) => [g.name, g.apps.map((a) => a.url)]));
}

export function ImportMigrate({
  view,
  api,
  onClose,
}: {
  view: ImportMigrateView;
  api?: ImportMigrateApi;
  onClose: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [reloading, setReloading] = useState(false);
  const [loadedRevision, setLoadedRevision] = useState<number | null>(null);
  const [baseConfig, setBaseConfig] = useState<Config | null>(null);
  const [sources, setSources] = useState<DetectedSource[]>([]);
  const [activeSource, setActiveSource] = useState<ImportSourceKind>('wavebox');
  const [incomingLabel, setIncomingLabel] = useState('Incoming from Wavebox');
  const [rawSourceProfiles, setRawSourceProfiles] = useState<ImportProfile[]>([]);

  const [sandboxSections, setSandboxSections] = useState<SandboxSection[]>([]);
  const [profiles, setProfiles] = useState<HydratedImportProfile[]>([]);
  const [activeSpaceId, setActiveSpaceId] = useState('');
  const [editingSpaceId, setEditingSpaceId] = useState<string | null>(null);
  const [selectedAppKeys, setSelectedAppKeys] = useState<Set<string>>(() => new Set());
  const [expandedTabs, setExpandedTabs] = useState<Set<string>>(() => new Set());
  const [searchText, setSearchText] = useState('');
  const [hideGhosted, setHideGhosted] = useState(false);
  // Skips auto-ghosting/staging leftovers for the current new import only; never deletes an already-live Ghosted Space.
  const [skipImportAutoGhost, setSkipImportAutoGhost] = useState(false);
  const [ghostViewOpen, setGhostViewOpen] = useState(view.ghosted);
  // True when profiles were hydrated directly from an existing live Ghosted Space on disk.
  const [holdingMode, setHoldingMode] = useState(false);
  const [lastAppliedGhostSig, setLastAppliedGhostSig] = useState('');
  const [undoStack, setUndoStack] = useState<UndoSnap[]>([]);
  const [stats, setStats] = useState({ newSpaces: 0, importedApps: 0 });
  const [yamlOpen, setYamlOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [fileDragOver, setFileDragOver] = useState(false);
  const [dropHighlight, setDropHighlight] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const dragRef = useRef<DragPayload | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const applyingRef = useRef(false);
  const loadedOnceRef = useRef(false);
  const prevGhostedRef = useRef<boolean | null>(null);
  const selfSyncedRevRef = useRef<number | null>(null);
  const activeSourceRef = useRef<ImportSourceKind>('wavebox');
  const activeSpaceIdRef = useRef('');
  const editingSpaceIdRef = useRef<string | null>(null);
  const isDirtyRef = useRef(false);
  const holdingModeRef = useRef(false);
  const baseConfigRef = useRef<Config | null>(null);
  const sandboxSectionsRef = useRef<SandboxSection[]>([]);
  const profilesRef = useRef<HydratedImportProfile[]>([]);

  activeSourceRef.current = activeSource;
  activeSpaceIdRef.current = activeSpaceId;
  editingSpaceIdRef.current = editingSpaceId;
  holdingModeRef.current = holdingMode;
  baseConfigRef.current = baseConfig;
  sandboxSectionsRef.current = sandboxSections;
  profilesRef.current = profiles;

  const showToast = (msg: string): void => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3400);
  };

  // Load live running config and read-only auto-detected sources.
  useEffect(() => {
    let alive = true;
    if (!api) {
      setLoading(false);
      setReloading(false);
      setLoadedRevision(view.revision);
      return;
    }
    const isModeSwitch = !loadedOnceRef.current || prevGhostedRef.current !== view.ghosted;
    if (!isModeSwitch && selfSyncedRevRef.current !== null && view.revision <= selfSyncedRevRef.current) {
      setReloading(false);
      setLoadedRevision(view.revision);
      return;
    }
    if (isModeSwitch) setLoading(true);
    else setReloading(true);
    void api.load().then((res) => {
      if (!alive) return;
      if (isModeSwitch) setLoading(false);
      else setReloading(false);
      if (!res?.config) {
        showToast(res?.error || 'Could not load Bulkhead config.');
        setLoadedRevision(view.revision);
        return;
      }
      const cfg = res.config;
      const detected = res.sources ?? [];
      setBaseConfig(cfg);
      setSources(detected);

      const sb = configToSandboxSections(cfg);
      const liveGhostDef = cfg.spaces.find(isGhostedSpaceDef) ?? null;
      const firstNormal = allSpaces(sb).find((s) => !s.isGhostedSpace);
      const preferred =
        detected.find((s) => s.kind === 'wavebox' && (s.profiles.length > 0 || s.available)) ??
        detected.find((s) => s.available && s.profiles.length > 0) ??
        detected[0];

      if (isModeSwitch) {
        loadedOnceRef.current = true;
        prevGhostedRef.current = view.ghosted;
        selfSyncedRevRef.current = null;
        setSandboxSections(sb);
        setActiveSpaceId(view.ghosted && liveGhostDef ? liveGhostDef.id : (firstNormal?.id || allSpaces(sb)[0]?.id || ''));

        // Choose the best initial detected source tab.
        const srcKind: ImportSourceKind = preferred?.kind ?? 'wavebox';
        activeSourceRef.current = srcKind;
        setActiveSource(srcKind);
        const srcList = preferred?.profiles ?? [];
        setRawSourceProfiles(srcList);

        if (view.ghosted && liveGhostDef) {
          const held = hydrateProfilesFromGhostedSpace(liveGhostDef);
          setProfiles(held);
          setHoldingMode(true);
          setGhostViewOpen(true);
          setIncomingLabel('Ghosted 30-day hold');
          const gSp = buildGhostedSpace(held, {
            existingSpaceId: liveGhostDef.id,
            existingExpiresAt: liveGhostDef.ghosted_expires_at,
          });
          setLastAppliedGhostSig(ghostSignatureOf(gSp));
        } else {
          setProfiles(hydrateProfiles(srcList));
          setHoldingMode(false);
          setGhostViewOpen(false);
          setIncomingLabel(`Incoming from ${preferred?.label ?? 'Wavebox'}`);
          setLastAppliedGhostSig('');
        }
        setSkipImportAutoGhost(false);
        setSelectedAppKeys(new Set());
        setExpandedTabs(new Set());
        setUndoStack([]);
        setStats({ newSpaces: 0, importedApps: 0 });
      } else {
        // Non-destructive revision reload while cover is already open: preserve activeSource
        // and any open rename input, while always syncing the sandbox to the new on-disk config
        // (rebasing staged edits when dirty so disk renames/deletes are never silently undone).
        const preserved = detected.find((s) => s.kind === activeSourceRef.current) ?? preferred;
        const preservedKind: ImportSourceKind = preserved?.kind ?? activeSourceRef.current;
        if (preservedKind !== activeSourceRef.current) {
          activeSourceRef.current = preservedKind;
          setActiveSource(preservedKind);
        }
        const srcList = preserved?.profiles ?? [];
        setRawSourceProfiles(srcList);

        if (!isDirtyRef.current) {
          setSandboxSections(sb);
          if (editingSpaceIdRef.current && !findSpace(sb, editingSpaceIdRef.current)) {
            setEditingSpaceId(null);
          }
          if (view.ghosted && liveGhostDef) {
            setActiveSpaceId(liveGhostDef.id);
            const held = hydrateProfilesFromGhostedSpace(liveGhostDef);
            setProfiles(held);
            setHoldingMode(true);
            setGhostViewOpen(true);
            setIncomingLabel('Ghosted 30-day hold');
            const gSp = buildGhostedSpace(held, {
              existingSpaceId: liveGhostDef.id,
              existingExpiresAt: liveGhostDef.ghosted_expires_at,
            });
            setLastAppliedGhostSig(ghostSignatureOf(gSp));
          } else {
            const curStillExists = activeSpaceIdRef.current && Boolean(findSpace(sb, activeSpaceIdRef.current));
            if (!curStillExists) {
              setActiveSpaceId(firstNormal?.id || allSpaces(sb)[0]?.id || '');
            }
            if (!holdingModeRef.current) {
              setProfiles(hydrateProfiles(srcList));
              setIncomingLabel(`Incoming from ${preserved?.label ?? preservedKind}`);
            }
          }
        } else {
          const rebased = rebaseSandboxSections(baseConfigRef.current, cfg, sandboxSectionsRef.current, profilesRef.current);
          setSandboxSections(rebased.sections);
          setProfiles(rebased.profiles);
          setUndoStack([]);
          if (editingSpaceIdRef.current && !findSpace(rebased.sections, editingSpaceIdRef.current)) {
            setEditingSpaceId(null);
          }
          const curStillExists = activeSpaceIdRef.current && Boolean(findSpace(rebased.sections, activeSpaceIdRef.current));
          if (!curStillExists) {
            const firstRebased = allSpaces(rebased.sections).find((s) => !s.isGhostedSpace);
            setActiveSpaceId(firstRebased?.id || allSpaces(rebased.sections)[0]?.id || '');
          }
          if (rebased.droppedSpaces.length > 0 || Object.keys(rebased.renamedByDisk).length > 0) {
            showToast('Config updated on disk; sandbox rebased to match.');
          }
        }
      }
      setLoadedRevision(view.revision);
    });
    return () => {
      alive = false;
    };
  }, [api, view.revision, view.ghosted]);

  useEffect(() => {
    if (editingSpaceId) {
      requestAnimationFrame(() => {
        renameInputRef.current?.focus();
        renameInputRef.current?.select();
      });
    }
  }, [editingSpaceId]);

  const liveSections = useMemo(() => (baseConfig ? configToSandboxSections(baseConfig) : []), [baseConfig]);
  const liveGhostDef = useMemo(() => baseConfig?.spaces.find(isGhostedSpaceDef) ?? null, [baseConfig]);

  const stagedNewGhostSpace = useMemo(() => {
    if (holdingMode || skipImportAutoGhost) return null;
    return buildGhostedSpace(profiles, {
      dismissed: false,
      includeUnimported: false,
      existingSpaceId: liveGhostDef?.id,
    });
  }, [profiles, holdingMode, skipImportAutoGhost, liveGhostDef]);

  const currentGhostSpace = useMemo(() => {
    if (holdingMode) {
      return buildGhostedSpace(profiles, {
        includeUnimported: false,
        existingSpaceId: liveGhostDef?.id,
        existingExpiresAt: liveGhostDef?.ghosted_expires_at,
      });
    }
    if (liveGhostDef) {
      return allSpaces(liveSections).find((s) => s.isGhostedSpace) ?? null;
    }
    return stagedNewGhostSpace;
  }, [profiles, holdingMode, liveGhostDef, liveSections, stagedNewGhostSpace]);

  const railDirty = useMemo(
    () => JSON.stringify(sandboxSections) !== JSON.stringify(liveSections),
    [sandboxSections, liveSections],
  );
  const curGhostSig = useMemo(() => {
    if (holdingMode) {
      return ghostSignatureOf(
        buildGhostedSpace(profiles, {
          includeUnimported: false,
          existingSpaceId: liveGhostDef?.id,
          existingExpiresAt: liveGhostDef?.ghosted_expires_at,
        }),
      );
    }
    return ghostSignatureOf(stagedNewGhostSpace);
  }, [holdingMode, profiles, liveGhostDef, stagedNewGhostSpace]);
  const ghostDirty = useMemo(
    () => curGhostSig !== lastAppliedGhostSig && (Boolean(curGhostSig) || Boolean(lastAppliedGhostSig)),
    [curGhostSig, lastAppliedGhostSig],
  );
  const isDirty = railDirty || ghostDirty;
  isDirtyRef.current = isDirty;

  const ghostCounts = useMemo(() => countGhosted(profiles), [profiles]);
  const unimportedCounts = useMemo(() => countUnimported(profiles), [profiles]);

  const previewConfig = useMemo(() => {
    if (!baseConfig) return null;
    if (holdingMode) {
      const ghostForPreview = buildGhostedSpace(profiles, {
        includeUnimported: false,
        existingSpaceId: liveGhostDef?.id,
        existingExpiresAt: liveGhostDef?.ghosted_expires_at,
      });
      return mergeSandboxIntoConfig(baseConfig, sandboxSections, ghostForPreview, {
        ghostMode: 'replace',
        removeGhosted: !ghostForPreview,
      });
    }
    const includeRest = isDirty && !skipImportAutoGhost;
    const ghostForPreview = skipImportAutoGhost
      ? null
      : buildGhostedSpace(profiles, {
          dismissed: false,
          includeUnimported: includeRest,
          existingSpaceId: liveGhostDef?.id,
        });
    return mergeSandboxIntoConfig(baseConfig, sandboxSections, ghostForPreview, {
      ghostMode: 'merge',
      removeGhosted: false,
    });
  }, [baseConfig, sandboxSections, profiles, isDirty, skipImportAutoGhost, holdingMode, liveGhostDef]);

  const previewYamlText = useMemo(() => (previewConfig ? renderMergedConfigYaml(previewConfig) : ''), [previewConfig]);

  const pushUndo = (): void => {
    const snap: UndoSnap = {
      sandboxSections: structuredClone(sandboxSections),
      activeSpaceId,
      profiles: structuredClone(profiles),
      stats: { ...stats },
      skipImportAutoGhost,
      holdingMode,
    };
    setUndoStack((prev) => [...prev.slice(-39), snap]);
  };

  const doUndo = (): void => {
    if (!undoStack.length) return;
    const snap = undoStack[undoStack.length - 1]!;
    setUndoStack((prev) => prev.slice(0, -1));
    setSandboxSections(snap.sandboxSections);
    setActiveSpaceId(snap.activeSpaceId);
    setProfiles(snap.profiles);
    setStats(snap.stats);
    setSkipImportAutoGhost(snap.skipImportAutoGhost);
    setHoldingMode(snap.holdingMode);
    setEditingSpaceId(null);
    setSelectedAppKeys(new Set());
    showToast('Undid last step.');
  };

  // Global keyboard shortcuts: ⌘Z Undo, Escape closes YAML drawer or stage.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null;
      const inInput = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && !e.shiftKey && !inInput) {
        e.preventDefault();
        doUndo();
      } else if (e.key === 'Escape') {
        if (yamlOpen) {
          e.preventDefault();
          setYamlOpen(false);
        } else if (!editingSpaceId && !inInput) {
          e.preventDefault();
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undoStack, yamlOpen, editingSpaceId, onClose]);

  const resetSandbox = (): void => {
    if (!baseConfig) return;
    const sb = configToSandboxSections(baseConfig);
    setSandboxSections(sb);
    const firstNormal = allSpaces(sb).find((s) => !s.isGhostedSpace);
    setActiveSpaceId(firstNormal?.id || allSpaces(sb)[0]?.id || '');
    if (holdingMode && liveGhostDef) {
      setProfiles(hydrateProfilesFromGhostedSpace(liveGhostDef));
      setGhostViewOpen(true);
    } else {
      setProfiles(hydrateProfiles(rawSourceProfiles));
      setGhostViewOpen(false);
    }
    setEditingSpaceId(null);
    setSelectedAppKeys(new Set());
    setHideGhosted(false);
    setSkipImportAutoGhost(false);
    setUndoStack([]);
    setStats({ newSpaces: 0, importedApps: 0 });
    showToast('Sandbox reset back to your running Bulkhead layout.');
  };

  const switchSourceTab = (kind: ImportSourceKind): void => {
    if (applyingRef.current || reloading) return;
    const found = sources.find((s) => s.kind === kind);
    activeSourceRef.current = kind;
    setActiveSource(kind);
    setHoldingMode(false);
    setGhostViewOpen(false);
    const list = found?.profiles ?? [];
    setRawSourceProfiles(list);
    setProfiles(hydrateProfiles(list));
    setSkipImportAutoGhost(false);
    setLastAppliedGhostSig('');
    setSelectedAppKeys(new Set());
    setExpandedTabs(new Set());
    setIncomingLabel(`Incoming from ${found?.label ?? kind}`);
    const firstNormal = allSpaces(sandboxSections).find((s) => !s.isGhostedSpace);
    if (activeSpaceId === (liveGhostDef?.id || 'sp-ghosted') && firstNormal) {
      setActiveSpaceId(firstNormal.id);
    }
  };

  const loadParsedSource = (kind: ImportSourceKind, label: string, list: ImportProfile[]): void => {
    setSources((prev) => {
      const idx = prev.findIndex((s) => s.kind === kind);
      if (idx < 0) return prev;
      const copy = [...prev];
      copy[idx] = { ...copy[idx]!, available: true, needsExportFile: false, profiles: list, detail: `${list.length} profile${list.length === 1 ? '' : 's'} loaded` };
      return copy;
    });
    activeSourceRef.current = kind;
    setActiveSource(kind);
    setHoldingMode(false);
    setGhostViewOpen(false);
    setRawSourceProfiles(list);
    setProfiles(hydrateProfiles(list));
    setSkipImportAutoGhost(false);
    setLastAppliedGhostSig('');
    setSelectedAppKeys(new Set());
    setExpandedTabs(new Set());
    setIncomingLabel(label);
    const firstNormal = allSpaces(sandboxSections).find((s) => !s.isGhostedSpace);
    if (activeSpaceId === (liveGhostDef?.id || 'sp-ghosted') && firstNormal) {
      setActiveSpaceId(firstNormal.id);
    }
  };

  const handlePickFile = async (): Promise<void> => {
    if (!api) return;
    const res = await api.pickFile();
    if (res.canceled) return;
    if (res.error || !res.profiles || !res.kind) {
      showToast(res.error || 'Could not parse the selected file.');
      return;
    }
    if (!res.profiles.length) {
      showToast('No valid HTTP(S) apps, tabs, or bookmarks found in that file.');
      return;
    }
    loadParsedSource(res.kind, res.label || 'Imported file', res.profiles);
    showToast(`Loaded ${res.profiles.length} profile${res.profiles.length === 1 ? '' : 's'} locally (read-only).`);
  };

  const handleDroppedFile = async (file: File): Promise<void> => {
    if (!api) return;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const res = await api.parseDropped(file.name, bytes);
      if (!res.ok || !res.profiles || !res.kind) {
        showToast(res.error || `Could not read ${file.name}.`);
        return;
      }
      if (!res.profiles.length) {
        showToast(`No valid HTTP(S) entries found in ${file.name}.`);
        return;
      }
      loadParsedSource(res.kind, res.label || `Incoming from ${file.name}`, res.profiles);
      showToast(`Unpacked ${file.name} locally (${res.profiles.length} profile${res.profiles.length === 1 ? '' : 's'}).`);
    } catch (err) {
      showToast(`Could not read ${file.name}: ${(err as Error).message}`);
    }
  };

  /* ---------- Sandbox mutations (all undoable) ---------- */

  const openGhostedHoldView = (): void => {
    const ghostId = liveGhostDef?.id || 'sp-ghosted';
    // If live Ghosted Space exists and current profiles have no ghosted items, hydrate from live Ghosted Space.
    if (liveGhostDef && countGhosted(profiles).total === 0) {
      setProfiles(hydrateProfilesFromGhostedSpace(liveGhostDef));
      setHoldingMode(true);
      setIncomingLabel('Ghosted 30-day hold');
    }
    setGhostViewOpen(true);
    setActiveSpaceId(ghostId);
  };

  const closeGhostedHoldView = (): void => {
    setGhostViewOpen(false);
    if (holdingMode) {
      // Return to active detected source tab
      const found = sources.find((s) => s.kind === activeSource) ?? sources[0];
      setHoldingMode(false);
      setProfiles(hydrateProfiles(found?.profiles ?? rawSourceProfiles));
      setIncomingLabel(`Incoming from ${found?.label ?? 'Wavebox'}`);
    }
    const firstNormal = allSpaces(sandboxSections).find((s) => !s.isGhostedSpace);
    if (firstNormal) setActiveSpaceId(firstNormal.id);
  };

  const toggleGhostItem = (srcId: string, itemId: string): void => {
    const p = profiles.find((x) => x.srcId === srcId);
    const it = p?.apps.find((x) => x.id === itemId) || p?.tabs.find((x) => x.id === itemId);
    if (!it || it.placedIn) return;
    pushUndo();
    const nextProfiles = structuredClone(profiles);
    const np = nextProfiles.find((x) => x.srcId === srcId)!;
    const nit = np.apps.find((x) => x.id === itemId) || np.tabs.find((x) => x.id === itemId);
    if (!nit) return;
    nit.ghosted = !nit.ghosted;
    setProfiles(nextProfiles);
    if (nit.ghosted) {
      setSelectedAppKeys((prev) => {
        const s = new Set(prev);
        s.delete(`${srcId}::${itemId}`);
        return s;
      });
    }
    showToast(nit.ghosted ? `Ghosted "${nit.name}" (non-destructive, excluded from moves).` : `Unghosted "${nit.name}".`);
  };

  const toggleGhostProfile = (srcId: string): void => {
    const p = profiles.find((x) => x.srcId === srcId);
    if (!p || p.promotedToSpaceId) return;
    pushUndo();
    const nextProfiles = structuredClone(profiles);
    const np = nextProfiles.find((x) => x.srcId === srcId)!;
    np.ghosted = !np.ghosted;
    setProfiles(nextProfiles);
    if (np.ghosted) {
      setSelectedAppKeys((prev) => {
        const s = new Set(prev);
        for (const k of [...s]) if (k.startsWith(`${srcId}::`)) s.delete(k);
        return s;
      });
    }
    showToast(np.ghosted ? `Ghosted profile "${np.name}" (non-destructive).` : `Unghosted profile "${np.name}".`);
  };

  const ghostSelectedItems = (): void => {
    if (!selectedAppKeys.size) return;
    pushUndo();
    const nextProfiles = structuredClone(profiles);
    let count = 0;
    for (const k of selectedAppKeys) {
      const [srcId, itemId] = k.split('::');
      const np = nextProfiles.find((x) => x.srcId === srcId);
      const nit = np?.apps.find((x) => x.id === itemId) || np?.tabs.find((x) => x.id === itemId);
      if (nit && !nit.placedIn && !nit.ghosted) {
        nit.ghosted = true;
        count++;
      }
    }
    setProfiles(nextProfiles);
    setSelectedAppKeys(new Set());
    if (count) showToast(`Ghosted ${count} selected item${count === 1 ? '' : 's'}.`);
  };

  const ghostItemsList = (items: DragItemRef[]): void => {
    pushUndo();
    const nextProfiles = structuredClone(profiles);
    let count = 0;
    const removeKeys = new Set<string>();
    for (const ref of items) {
      const np = nextProfiles.find((x) => x.srcId === ref.srcId);
      const nit = np?.apps.find((x) => x.id === ref.item.id) || np?.tabs.find((x) => x.id === ref.item.id);
      if (nit && !nit.placedIn && !nit.ghosted) {
        nit.ghosted = true;
        removeKeys.add(`${ref.srcId}::${ref.item.id}`);
        count++;
      }
    }
    setProfiles(nextProfiles);
    if (removeKeys.size) {
      setSelectedAppKeys((prev) => {
        const s = new Set(prev);
        for (const k of removeKeys) s.delete(k);
        return s;
      });
    }
    if (count) showToast(`Ghosted ${count} item${count === 1 ? '' : 's'} into the 30-day Ghosted Space.`);
  };

  const unghostAll = (): void => {
    if (!ghostCounts.total) return;
    pushUndo();
    const nextProfiles = structuredClone(profiles);
    for (const p of nextProfiles) {
      p.ghosted = false;
      for (const a of p.apps) a.ghosted = false;
      for (const t of p.tabs) t.ghosted = false;
    }
    setProfiles(nextProfiles);
    setHideGhosted(false);
    showToast('Restored all ghosted items.');
  };

  const setSkipAutoGhostForThisImport = (skip: boolean): void => {
    pushUndo();
    setSkipImportAutoGhost(skip);
    if (skip && !liveGhostDef) {
      setGhostViewOpen(false);
      const firstNormal = allSpaces(sandboxSections).find((s) => !s.isGhostedSpace);
      if (firstNormal) setActiveSpaceId(firstNormal.id);
    }
    if (skip) {
      showToast(
        liveGhostDef
          ? 'Auto-ghost skipped for this import (your existing Ghosted Space stays intact).'
          : 'Skipped 30-day Ghosted Space for this import (ghosted items stay excluded from migration).',
      );
    } else {
      showToast('Re-enabled 30-day auto-ghosting for this import.');
    }
  };

  const deleteLiveGhostedNow = async (): Promise<void> => {
    if (liveGhostDef && api) {
      const res = await api.deleteGhosted();
      if (!res.ok) {
        showToast(res.error || 'Could not delete Ghosted Space.');
        return;
      }
      if (!view.ghosted && typeof res.revision === 'number') {
        selfSyncedRevRef.current = res.revision;
        setLoadedRevision(res.revision);
      }
      if (baseConfig) {
        const cleaned = removeGhostedSpacesFromConfig(baseConfig).config;
        setBaseConfig(cleaned);
      }
      setGhostViewOpen(false);
      setHoldingMode(false);
      setLastAppliedGhostSig('');
      // Remove ghosted space locally from sandboxSections as well
      setSandboxSections((prev) =>
        prev
          .map((sec) => ({ ...sec, spaces: sec.spaces.filter((sp) => !sp.isGhostedSpace) }))
          .filter((sec) => sec.spaces.length > 0 || sec.groupId !== 'grp-holding'),
      );
      const firstNormal = allSpaces(sandboxSections).find((s) => !s.isGhostedSpace);
      if (firstNormal) setActiveSpaceId(firstNormal.id);
      showToast('Deleted Ghosted 30-day Space from Bulkhead.');
    } else {
      setSkipAutoGhostForThisImport(true);
    }
  };

  const promoteProfileToSandbox = (srcId: string, targetSecIdx: number, insertIdx?: number, allowRescue = false): void => {
    const prof = profiles.find((p) => p.srcId === srcId);
    if (!prof || (prof.ghosted && !allowRescue)) return;
    const rawItems = prof.apps.length ? prof.apps : prof.tabs;
    const sourceItems = allowRescue ? rawItems.filter((it) => !it.placedIn) : rawItems.filter((it) => !it.ghosted && !it.placedIn);
    const skippedGhost = rawItems.length - sourceItems.length;
    if (!sourceItems.length) {
      showToast(`All items in "${prof.name}" are ghosted — unghost at least one to promote it.`);
      return;
    }

    pushUndo();
    const nextSections = structuredClone(sandboxSections);
    const nextProfiles = structuredClone(profiles);
    const np = nextProfiles.find((p) => p.srcId === srcId)!;

    if (allowRescue) {
      np.ghosted = false;
      for (const it of [...np.apps, ...np.tabs]) it.ghosted = false;
    }

    const used = new Set(allSpaces(nextSections).map((s) => s.id.toLowerCase()));
    const newId = slugId('sp', np.name, used);
    const appIds = new Set<string>();
    const newApps = sourceItems.map((item) => ({
      id: slugId('app', item.name, appIds),
      name: item.name,
      url: item.url,
      mode: 'follow' as const,
      sites: item.sites?.length ? [...item.sites] : undefined,
      srcId: np.srcId,
      srcItemId: item.id,
      imported: true,
    }));

    const newSpace: SandboxSpace = {
      id: newId,
      name: np.name,
      color: np.color,
      isNew: true,
      existingApps: newApps,
      appGroups: [],
    };

    const nonHoldSections = nextSections.filter((s) => !(s.spaces.length && s.spaces.every((sp) => sp.isGhostedSpace)));
    const sec = nextSections[targetSecIdx] && !nextSections[targetSecIdx]!.spaces.every((sp) => sp.isGhostedSpace)
      ? nextSections[targetSecIdx]!
      : (nonHoldSections[nonHoldSections.length - 1] ?? nextSections[0]!);
    const pos = insertIdx === undefined ? sec.spaces.length : Math.max(0, Math.min(insertIdx, sec.spaces.length));
    sec.spaces.splice(pos, 0, newSpace);

    np.promotedToSpaceId = newId;
    const placedIds = new Set(sourceItems.map((it) => it.id));
    for (const a of np.apps) if (placedIds.has(a.id)) a.placedIn = newSpace.name;
    for (const t of np.tabs) if (placedIds.has(t.id)) t.placedIn = newSpace.name;

    setSandboxSections(nextSections);
    setProfiles(nextProfiles);
    setActiveSpaceId(newId);
    setEditingSpaceId(newId);
    setGhostViewOpen(false);
    setStats((st) => ({ newSpaces: st.newSpaces + 1, importedApps: st.importedApps + newApps.length }));
    showToast(
      `Staged Space "${newSpace.name}" with ${newApps.length} app${newApps.length === 1 ? '' : 's'}${skippedGhost > 0 ? ` (${skippedGhost} ghosted excluded)` : ''} — rename and press Enter.`,
    );
  };

  const dropItemsIntoSandboxSpace = (items: DragItemRef[], targetSpaceId: string, allowRescue = false): void => {
    const sp = findSpace(sandboxSections, targetSpaceId);
    if (!sp || sp.isGhostedSpace) return;
    const liveItems = items.filter((ref) => ref?.item && (allowRescue || !ref.item.ghosted));
    const skippedGhost = items.length - liveItems.length;
    if (!liveItems.length) {
      if (skippedGhost) showToast(`Skipped ${skippedGhost} ghosted item${skippedGhost === 1 ? '' : 's'}.`);
      return;
    }

    const existingUrls = new Set<string>();
    for (const a of sp.existingApps) existingUrls.add(normUrl(a.url));
    for (const g of sp.appGroups) for (const a of g.apps) existingUrls.add(normUrl(a.url));

    const toAdd: DragItemRef[] = [];
    let dupes = 0;
    for (const ref of liveItems) {
      const nu = normUrl(ref.item.url);
      if (existingUrls.has(nu)) {
        dupes++;
        continue;
      }
      existingUrls.add(nu);
      toAdd.push(ref);
    }

    if (!toAdd.length) {
      showToast(`Already in "${sp.name}" (${dupes} duplicate${dupes === 1 ? '' : 's'} skipped${skippedGhost ? `, ${skippedGhost} ghosted` : ''}).`);
      return;
    }

    pushUndo();
    const nextSections = structuredClone(sandboxSections);
    const nextProfiles = structuredClone(profiles);
    const targetSp = findSpace(nextSections, targetSpaceId)!;

    let impGrp = targetSp.appGroups.find((g) => g.name === IMPORTED_GROUP_NAME);
    if (!impGrp) {
      impGrp = { id: `grp-imported-${targetSp.id}`, name: IMPORTED_GROUP_NAME, locked: false, apps: [] };
      targetSp.appGroups.push(impGrp);
    }

    const usedAppIds = new Set(impGrp.apps.map((a) => a.id.toLowerCase()));
    for (const ref of toAdd) {
      impGrp.apps.push({
        id: slugId('app', ref.item.name, usedAppIds),
        name: ref.item.name,
        url: ref.item.url,
        mode: 'follow',
        sites: ref.item.sites?.length ? [...ref.item.sites] : undefined,
        srcId: ref.srcId,
        srcItemId: ref.item.id,
        imported: true,
      });
      const np = nextProfiles.find((p) => p.srcId === ref.srcId);
      const nit = np?.apps.find((a) => a.id === ref.item.id) || np?.tabs.find((t) => t.id === ref.item.id);
      if (nit) {
        nit.placedIn = targetSp.name;
        if (allowRescue) nit.ghosted = false;
      }
    }

    setSandboxSections(nextSections);
    setProfiles(nextProfiles);
    setSelectedAppKeys(new Set());
    setActiveSpaceId(targetSpaceId);
    setStats((st) => ({ ...st, importedApps: st.importedApps + toAdd.length }));
    showToast(
      `Added ${toAdd.length} app${toAdd.length === 1 ? '' : 's'} to "${targetSp.name}" → ${IMPORTED_GROUP_NAME}${dupes ? ` (${dupes} duplicate${dupes === 1 ? '' : 's'} skipped)` : ''}.`,
    );
  };

  const removeImportedApp = (spaceId: string, groupId: string, appIdx: number): void => {
    const sp = findSpace(sandboxSections, spaceId);
    const grp = sp?.appGroups.find((g) => g.id === groupId);
    const app = grp?.apps[appIdx];
    if (!sp || !grp || !app || grp.locked) return;
    pushUndo();
    const nextSections = structuredClone(sandboxSections);
    const nextProfiles = structuredClone(profiles);
    const nsp = findSpace(nextSections, spaceId)!;
    const ngrp = nsp.appGroups.find((g) => g.id === groupId)!;
    ngrp.apps.splice(appIdx, 1);
    if (!ngrp.apps.length) nsp.appGroups = nsp.appGroups.filter((g) => g.id !== groupId);
    if (app.srcId && app.srcItemId) {
      const np = nextProfiles.find((p) => p.srcId === app.srcId);
      const nit = np?.apps.find((a) => a.id === app.srcItemId) || np?.tabs.find((t) => t.id === app.srcItemId);
      if (nit) nit.placedIn = null;
    }
    setSandboxSections(nextSections);
    setProfiles(nextProfiles);
    setStats((st) => ({ ...st, importedApps: Math.max(0, st.importedApps - 1) }));
  };

  const ghostPromotedSpaceApp = (spaceId: string, appIdx: number): void => {
    const sp = findSpace(sandboxSections, spaceId);
    const app = sp?.existingApps[appIdx];
    if (!sp || !app || !app.imported) return;
    pushUndo();
    const nextSections = structuredClone(sandboxSections);
    const nextProfiles = structuredClone(profiles);
    const nsp = findSpace(nextSections, spaceId)!;
    nsp.existingApps.splice(appIdx, 1);
    if (app.srcId && app.srcItemId) {
      const np = nextProfiles.find((p) => p.srcId === app.srcId);
      const nit = np?.apps.find((a) => a.id === app.srcItemId) || np?.tabs.find((t) => t.id === app.srcItemId);
      if (nit) {
        nit.placedIn = null;
        nit.ghosted = true;
      }
    }
    setSandboxSections(nextSections);
    setProfiles(nextProfiles);
    setStats((st) => ({ ...st, importedApps: Math.max(0, st.importedApps - 1) }));
    showToast(`Ghosted "${app.name}" out of "${sp.name}".`);
  };

  const commitSpaceRename = (spaceId: string, rawName: string): void => {
    const val = rawName.trim();
    const sp = findSpace(sandboxSections, spaceId);
    if (sp && val && val !== sp.name) {
      pushUndo();
      const oldName = sp.name;
      const nextSections = structuredClone(sandboxSections);
      const nextProfiles = structuredClone(profiles);
      findSpace(nextSections, spaceId)!.name = val;
      for (const p of nextProfiles) {
        for (const a of p.apps) if (a.placedIn === oldName) a.placedIn = val;
        for (const t of p.tabs) if (t.placedIn === oldName) t.placedIn = val;
      }
      setSandboxSections(nextSections);
      setProfiles(nextProfiles);
    }
    setEditingSpaceId(null);
  };

  const handleApply = async (): Promise<void> => {
    if (!baseConfig || !api || applyingRef.current || reloading) return;
    applyingRef.current = true;
    setApplying(true);
    try {
      // Automatically ghost un-imported profiles (kept fully constructed) & leftover items unless skipped.
      const autoRes = skipImportAutoGhost || holdingMode
        ? { profiles, autoProfs: 0, autoItems: 0 }
        : autoGhostUnimportedProfiles(profiles);

      const ghostSp = holdingMode
        ? buildGhostedSpace(autoRes.profiles, {
            dismissed: false,
            includeUnimported: false,
            existingSpaceId: liveGhostDef?.id,
            existingExpiresAt: liveGhostDef?.ghosted_expires_at,
          })
        : skipImportAutoGhost
          ? null
          : buildGhostedSpace(autoRes.profiles, {
              dismissed: false,
              includeUnimported: false,
              existingSpaceId: liveGhostDef?.id,
            });

      const merged = mergeSandboxIntoConfig(baseConfig, sandboxSections, ghostSp, {
        ghostMode: holdingMode ? 'replace' : 'merge',
        removeGhosted: holdingMode && !ghostSp,
      });

      const res = await api.apply(merged);
      if (!res.ok) {
        showToast(res.error || 'Could not apply changes to Bulkhead.');
        return;
      }

      const willFlipGhostedMode = view.ghosted && !merged.spaces.some(isGhostedSpaceDef);
      if (!willFlipGhostedMode && typeof res.revision === 'number') {
        selfSyncedRevRef.current = res.revision;
        setLoadedRevision(res.revision);
      }
      setBaseConfig(merged);
      const nextSb = configToSandboxSections(merged);
      setSandboxSections(nextSb);
      setProfiles(autoRes.profiles);
      setLastAppliedGhostSig(ghostSignatureOf(ghostSp));
      setUndoStack([]);
      setGhostViewOpen(false);
      const committedGhost = merged.spaces.find(isGhostedSpaceDef) ?? null;
      const firstNormal = allSpaces(nextSb).find((s) => !s.isGhostedSpace);
      if (activeSpaceId === (committedGhost?.id || ghostSp?.id || 'sp-ghosted') && firstNormal) {
        setActiveSpaceId(firstNormal.id);
      }

      const parts: string[] = [];
      if (stats.newSpaces) parts.push(`+${stats.newSpaces} Space${stats.newSpaces === 1 ? '' : 's'}`);
      if (stats.importedApps) parts.push(`+${stats.importedApps} App${stats.importedApps === 1 ? '' : 's'}`);
      if (committedGhost) {
        const heldCount = ghostedSpaceItemCount(committedGhost);
        parts.push(
          `Ghosted Space holding ${heldCount} item${heldCount === 1 ? '' : 's'} for 30d${autoRes.autoItems ? ` (${autoRes.autoItems} auto-ghosted)` : ''}`,
        );
      }
      setStats({ newSpaces: 0, importedApps: 0 });
      showToast(`Applied to Bulkhead${parts.length ? `: ${parts.join(' · ')}` : ''}. Backup saved to config/history/.`);
    } finally {
      applyingRef.current = false;
      setApplying(false);
    }
  };

  /* ---------- Render helpers ---------- */

  const selectedSpace: SandboxSpace | undefined =
    (activeSpaceId === (currentGhostSpace?.id || 'sp-ghosted') && currentGhostSpace)
      ? currentGhostSpace
      : (findSpace(sandboxSections, activeSpaceId) ?? allSpaces(sandboxSections)[0]);

  const activeSourceMeta = sources.find((s) => s.kind === activeSource);
  const q = searchText.trim().toLowerCase();

  const filterProfile = (p: HydratedImportProfile) => {
    if (hideGhosted && p.ghosted) return null;
    const matchName = !q || p.name.toLowerCase().includes(q);
    const rawApps = matchName ? p.apps : p.apps.filter((a) => a.name.toLowerCase().includes(q) || a.url.toLowerCase().includes(q));
    const rawTabs = matchName ? p.tabs : p.tabs.filter((t) => t.name.toLowerCase().includes(q) || t.url.toLowerCase().includes(q));
    const apps = hideGhosted ? rawApps.filter((a) => !a.ghosted) : rawApps;
    const tabs = hideGhosted ? rawTabs.filter((t) => !t.ghosted) : rawTabs;
    if (q && !matchName && !apps.length && !tabs.length) return null;
    return { p, apps, tabs };
  };

  const primaryFiltered = profiles.filter((p) => p.apps.length > 0).map(filterProfile).filter((x): x is NonNullable<typeof x> => Boolean(x));
  const tabOnlyFiltered = profiles.filter((p) => p.apps.length === 0 && p.tabs.length > 0).map(filterProfile).filter((x): x is NonNullable<typeof x> => Boolean(x));

  const heldProfiles = profiles
    .map((p) => {
      const heldApps = p.ghosted ? p.apps.filter((a) => !a.placedIn) : p.apps.filter((a) => a.ghosted && !a.placedIn);
      const heldTabs = p.ghosted ? p.tabs.filter((t) => !t.placedIn) : p.tabs.filter((t) => t.ghosted && !t.placedIn);
      return { p, allHeld: [...heldApps, ...heldTabs] };
    })
    .filter((x) => x.allHeld.length > 0);

  const hasCommittedGhostInSandbox = allSpaces(sandboxSections).some((s) => s.isGhostedSpace);
  const stagedGhostRow = hasCommittedGhostInSandbox ? null : currentGhostSpace;

  const renderChip = (p: HydratedImportProfile, item: HydratedImportItem, rescue: boolean) => {
    const key = `${p.srcId}::${item.id}`;
    const isSel = !rescue && selectedAppKeys.has(key);
    const canDrag = rescue || (!item.ghosted && !p.ghosted);
    return (
      <div
        key={item.id}
        class={`im-chip${item.isTab ? ' is-tab' : ''}${item.placedIn ? ' placed' : ''}${!rescue && item.ghosted ? ' ghosted' : ''}${isSel ? ' selected' : ''}`}
        data-k={`im-chip-${p.srcId}-${item.id}`}
        draggable={canDrag}
        title={`${item.name} — ${item.url}${!rescue && item.ghosted ? ' [ghosted — right-click to restore]' : ''}${item.sites?.length ? ` (sites: ${item.sites.join(', ')})` : ''}`}
        onContextMenu={(e) => {
          if (rescue) return;
          e.preventDefault();
          toggleGhostItem(p.srcId, item.id);
        }}
        onClick={(e) => {
          if (rescue || (e.target as HTMLElement).closest('button')) return;
          if (item.ghosted || p.ghosted) return;
          if (e.metaKey || e.ctrlKey) {
            setSelectedAppKeys((prev) => {
              const s = new Set(prev);
              if (s.has(key)) s.delete(key);
              else s.add(key);
              return s;
            });
          }
        }}
        onDragStart={(e) => {
          if (!canDrag) {
            e.preventDefault();
            return;
          }
          const itemsToDrag: DragItemRef[] =
            !rescue && selectedAppKeys.has(key) && selectedAppKeys.size > 1
              ? [...selectedAppKeys]
                  .map((k) => {
                    const [sid, iid] = k.split('::');
                    const pr = profiles.find((x) => x.srcId === sid);
                    const it = pr?.apps.find((x) => x.id === iid) || pr?.tabs.find((x) => x.id === iid);
                    return it && !it.ghosted && !pr?.ghosted ? { srcId: sid!, item: it } : null;
                  })
                  .filter((x): x is DragItemRef => Boolean(x))
              : [{ srcId: p.srcId, item }];
          if (!itemsToDrag.length) {
            e.preventDefault();
            return;
          }
          dragRef.current = { kind: 'items', items: itemsToDrag, rescue };
          e.dataTransfer?.setData('text/plain', item.id);
          if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copy';
        }}
        onDragEnd={() => {
          dragRef.current = null;
          setDropHighlight(null);
        }}
      >
        <span class="im-ai-sq" style={{ '--c': p.color }}>
          {abbreviation(item.name)}
        </span>
        <span class="im-chip-lbl">{item.name}</span>
        {item.placedIn ? <span class="im-chip-dest">→ {item.placedIn}</span> : null}
        {!item.placedIn && (!rescue || (!p.ghosted && !holdingMode)) ? (
          <button
            type="button"
            class="im-chip-ghost"
            data-k={`im-ghost-item-${p.srcId}-${item.id}`}
            title={rescue ? 'Restore to incoming' : item.ghosted ? 'Unghost (include again)' : 'Ghost (non-destructive)'}
            onClick={(e) => {
              e.stopPropagation();
              toggleGhostItem(p.srcId, item.id);
            }}
            dangerouslySetInnerHTML={{ __html: GHOST_SVG }}
          />
        ) : null}
      </div>
    );
  };

  const renderProfileCard = (entry: { p: HydratedImportProfile; apps: HydratedImportItem[]; tabs: HydratedImportItem[] }) => {
    const { p, apps, tabs } = entry;
    const tabsOpen = expandedTabs.has(p.srcId) || (!p.apps.length && tabs.length > 0);
    const promotedSp = p.promotedToSpaceId ? findSpace(sandboxSections, p.promotedToSpaceId) : null;
    const ghostedApps = p.apps.filter((a) => a.ghosted).length;
    const liveApps = p.apps.length - ghostedApps;
    const appSummary = ghostedApps
      ? `${liveApps} of ${p.apps.length} apps · ${ghostedApps} ghosted`
      : `${p.apps.length} app${p.apps.length === 1 ? '' : 's'}`;

    return (
      <div key={p.srcId} class={`im-prof${promotedSp ? ' promoted' : ''}${p.ghosted ? ' ghosted' : ''}`} data-k={`im-prof-${p.srcId}`}>
        <div
          class="im-prof-head"
          data-k={`im-prof-head-${p.srcId}`}
          draggable={!p.ghosted}
          title={p.ghosted ? 'Ghosted profile — right-click or click Unghost to restore' : 'Drag onto the Sandbox Space Bar to promote into a Space (right-click to Ghost)'}
          onContextMenu={(e) => {
            e.preventDefault();
            toggleGhostProfile(p.srcId);
          }}
          onDragStart={(e) => {
            if (p.ghosted) {
              e.preventDefault();
              return;
            }
            dragRef.current = { kind: 'profile', srcId: p.srcId, rescue: false };
            e.dataTransfer?.setData('text/plain', p.srcId);
            if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copyMove';
          }}
          onDragEnd={() => {
            dragRef.current = null;
            setDropHighlight(null);
          }}
        >
          <span class="im-ico" style={{ '--c': p.color }}>
            {abbreviation(p.name)}
          </span>
          <div class="im-prof-meta">
            <div class="im-prof-title">
              <span class="im-prof-name">{p.name}</span>
              {promotedSp ? <span class="im-tag-ok">→ {promotedSp.name}</span> : null}
              {p.ghosted ? <span class="im-tag-ghost">ghosted</span> : null}
              {!promotedSp ? (
                <button
                  type="button"
                  class="im-prof-ghost-btn"
                  data-k={`im-ghost-prof-${p.srcId}`}
                  title={p.ghosted ? 'Unghost profile' : 'Ghost entire profile (non-destructive)'}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleGhostProfile(p.srcId);
                  }}
                >
                  <span dangerouslySetInnerHTML={{ __html: GHOST_SVG }} />
                  <span>{p.ghosted ? 'Unghost' : 'Ghost'}</span>
                </button>
              ) : null}
            </div>
            <div class="im-prof-sub">
              <span>{p.ghosted ? `${p.apps.length} apps${p.tabs.length ? ` · ${p.tabs.length} tabs` : ''} · skipped` : appSummary}</span>
              {!p.ghosted && p.tabs.length > 0 ? (
                <button
                  type="button"
                  class="im-tab-toggle"
                  data-k={`im-toggle-tabs-${p.srcId}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setExpandedTabs((prev) => {
                      const s = new Set(prev);
                      if (s.has(p.srcId)) s.delete(p.srcId);
                      else s.add(p.srcId);
                      return s;
                    });
                  }}
                >
                  {tabsOpen ? '▾' : '▸'} {p.tabs.length} tab{p.tabs.length === 1 ? '' : 's'}
                </button>
              ) : null}
            </div>
          </div>
        </div>
        {!p.ghosted && apps.length > 0 ? <div class="im-chip-row">{apps.map((item) => renderChip(p, item, false))}</div> : null}
        {!p.ghosted && tabsOpen && tabs.length > 0 ? <div class="im-chip-row">{tabs.map((item) => renderChip(p, item, false))}</div> : null}
      </div>
    );
  };

  if (loading) {
    return (
      <div
        class="im-wrap"
        data-k="import-migrate"
        data-rev={String(view.revision)}
        data-loaded-rev={loadedRevision === null ? '' : String(loadedRevision)}
        data-loading="1"
        data-applying={applying ? '1' : '0'}
      >
        <div class="empty">
          <h2>Import &amp; Migrate</h2>
          <p>Scanning local browsers (read-only)…</p>
        </div>
      </div>
    );
  }

  return (
    <div
      class={`im-wrap${fileDragOver ? ' file-dragover' : ''}`}
      data-k="import-migrate"
      data-rev={String(view.revision)}
      data-loaded-rev={loadedRevision === null ? '' : String(loadedRevision)}
      data-loading={reloading ? '1' : '0'}
      data-applying={applying ? '1' : '0'}
      onDragOver={(e) => {
        if (e.dataTransfer?.types.includes('Files')) {
          e.preventDefault();
          setFileDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setFileDragOver(false);
      }}
      onDrop={(e) => {
        if (e.dataTransfer?.files?.length) {
          e.preventDefault();
          setFileDragOver(false);
          void handleDroppedFile(e.dataTransfer.files[0]!);
        }
      }}
    >
      {/* Selected Sandbox Space App Bar */}
      <div
        class={`im-appbar${dropHighlight === 'appbar' ? ' drop-into' : ''}`}
        data-k="im-appbar"
        onDragOver={(e) => {
          if (!dragRef.current) return;
          e.preventDefault();
          setDropHighlight('appbar');
        }}
        onDragLeave={() => {
          if (dropHighlight === 'appbar') setDropHighlight(null);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDropHighlight(null);
          const payload = dragRef.current;
          dragRef.current = null;
          if (!payload || !selectedSpace) return;
          if (selectedSpace.isGhostedSpace) {
            if (payload.kind === 'profile') toggleGhostProfile(payload.srcId);
            else ghostItemsList(payload.items);
          } else if (payload.kind === 'items') {
            dropItemsIntoSandboxSpace(payload.items, selectedSpace.id, payload.rescue);
          } else if (payload.kind === 'profile') {
            const prof = profiles.find((p) => p.srcId === payload.srcId);
            if (prof) {
              const list = (prof.apps.length ? prof.apps : prof.tabs).map((item) => ({ srcId: prof.srcId, item }));
              dropItemsIntoSandboxSpace(list, selectedSpace.id, payload.rescue);
            }
          }
        }}
      >
        {selectedSpace?.isGhostedSpace ? (
          <>
            <span class="im-sp-tag">
              <span dangerouslySetInnerHTML={{ __html: GHOST_SVG }} />
              <span>Ghosted</span>
              <span class="im-muted">(30d hold)</span>
            </span>
            {selectedSpace.appGroups.map((g) => (
              <div key={g.id} class="im-app-grp dashed">
                <span class="im-grp-lbl">{g.name}</span>
                {g.apps.map((a) => (
                  <span key={a.id} class="im-bar-app" title={a.url}>
                    <span class="im-ai-mini">{abbreviation(a.name)}</span>
                    <span>{a.name}</span>
                    {a.srcId && a.srcItemId ? (
                      <button
                        type="button"
                        class="im-rm-x"
                        title="Unghost (restore)"
                        onClick={() => (a.fromWholeProfile ? toggleGhostProfile(a.srcId!) : toggleGhostItem(a.srcId!, a.srcItemId!))}
                      >
                        ↺
                      </button>
                    ) : null}
                  </span>
                ))}
              </div>
            ))}
            <span class="im-appbar-empty" style={{ marginLeft: 'auto' }}>
              Held 30 days in case you forgot something.
            </span>
            <button type="button" class="btn danger" data-k="im-appbar-del-ghost" onClick={() => void deleteLiveGhostedNow()}>
              Delete Space
            </button>
          </>
        ) : selectedSpace ? (
          <>
            <span class="im-sp-tag">
              <span class="im-sp-dot" style={{ background: selectedSpace.color }} />
              <span>{selectedSpace.name}</span>
            </span>
            {selectedSpace.existingApps.map((a, idx) => (
              <span key={a.id} class="im-bar-app" title={a.url}>
                <span class="im-ai-mini">{abbreviation(a.name)}</span>
                <span>{a.name}</span>
                {a.imported ? (
                  <button
                    type="button"
                    class="im-gh-x"
                    data-k={`im-ghost-promoted-${selectedSpace.id}-${idx}`}
                    title="Ghost (exclude from this Space)"
                    onClick={() => ghostPromotedSpaceApp(selectedSpace.id, idx)}
                    dangerouslySetInnerHTML={{ __html: GHOST_SVG }}
                  />
                ) : null}
              </span>
            ))}
            {selectedSpace.appGroups.map((g) => {
              const isImp = g.name === IMPORTED_GROUP_NAME;
              return (
                <div key={g.id} class={`im-app-grp${isImp ? ' imported-grp' : ''}`} data-k={isImp ? `im-imported-grp-${selectedSpace.id}` : undefined}>
                  <span class="im-grp-lbl">{g.name}</span>
                  {g.apps.map((a, idx) => (
                    <span key={a.id} class="im-bar-app" title={a.url}>
                      <span class="im-ai-mini">{abbreviation(a.name)}</span>
                      <span>{a.name}</span>
                      {!g.locked ? (
                        <button type="button" class="im-rm-x" title="Remove" onClick={() => removeImportedApp(selectedSpace.id, g.id, idx)}>
                          ×
                        </button>
                      ) : null}
                    </span>
                  ))}
                </div>
              );
            })}
            {!selectedSpace.existingApps.length && !selectedSpace.appGroups.length ? (
              <span class="im-appbar-empty">Drop any app onto &ldquo;{selectedSpace.name}&rdquo; on the sandbox bar (or right here) to add it to Imported.</span>
            ) : null}
          </>
        ) : null}
      </div>

      {/* Quiet Source Switcher Strip */}
      <div class="im-bar">
        <div class="im-src-tabs" role="group" aria-label="Import source">
          {sources.map((src) => (
            <button
              key={src.kind}
              type="button"
              class="im-src-tab"
              data-k={`im-src-${src.kind}`}
              aria-pressed={!ghostViewOpen && activeSource === src.kind}
              title={src.detail}
              disabled={applying || reloading}
              onClick={() => switchSourceTab(src.kind)}
            >
              {src.available ? <span class="im-src-dot" /> : null}
              <span>{src.label}</span>
            </button>
          ))}
        </div>
        <span class="im-hint">
          Drag a <b>profile</b> to make a Space · Drag an <b>app</b> onto a Space for <b>Imported</b> · <kbd>Right-click</kbd> to <b>Ghost</b> · <kbd>⌘-click</kbd> multi-select
        </span>
        <div class="im-bar-right">
          <input
            type="search"
            class="im-search"
            data-k="im-search"
            placeholder="Filter…"
            value={searchText}
            onInput={(e) => setSearchText((e.currentTarget as HTMLInputElement).value)}
          />
          <button type="button" class="btn" data-k="im-pick-file" onClick={() => void handlePickFile()}>
            Open file…
          </button>
          <button type="button" class="btn ghost" data-k="im-close" onClick={onClose}>
            Done
          </button>
        </div>
      </div>

      {/* Two-Column Sandbox Canvas */}
      <div class="im-canvas">
        {/* Left: Sandbox Space Bar */}
        <section class="im-sandbox-col" aria-label="Sandbox Space Bar">
          <div class="im-col-label">
            <span>Sandbox Space Bar</span>
            <span class="im-col-sub">double-click to rename</span>
          </div>
          <div class="im-sandbox-scroll" data-k="im-sandbox-rail">
            {sandboxSections.map((sec, sIdx) => (
              <div key={`${sec.groupId ?? sec.section}-${sIdx}`}>
                <div
                  class={`im-rg-h${dropHighlight === `sec:${sIdx}` ? ' drop-group' : ''}`}
                  data-k={`im-sec-${sIdx}`}
                  onDragOver={(e) => {
                    if (dragRef.current?.kind !== 'profile') return;
                    e.preventDefault();
                    setDropHighlight(`sec:${sIdx}`);
                  }}
                  onDragLeave={() => {
                    if (dropHighlight === `sec:${sIdx}`) setDropHighlight(null);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDropHighlight(null);
                    const payload = dragRef.current;
                    dragRef.current = null;
                    if (payload?.kind === 'profile') {
                      promoteProfileToSandbox(payload.srcId, sIdx, sec.spaces.length, payload.rescue);
                    }
                  }}
                >
                  {sec.section}
                </div>
                {sec.spaces.map((sp, iIdx) => {
                  const impGrp = sp.appGroups.find((g) => g.name === IMPORTED_GROUP_NAME);
                  const impCount = impGrp ? impGrp.apps.length : 0;
                  const total = sp.existingApps.length + sp.appGroups.reduce((sum, g) => sum + g.apps.length, 0);
                  const isEditing = editingSpaceId === sp.id;
                  const lineKey = `ins:${sIdx}:${iIdx}`;
                  const rowKey = `sp:${sp.id}`;
                  return (
                    <div key={sp.id} class="im-sp-wrap">
                      <div
                        class={`im-drop-line${dropHighlight === lineKey ? ' active' : ''}`}
                        data-k={`im-insert-${sIdx}-${iIdx}`}
                        onDragOver={(e) => {
                          if (dragRef.current?.kind !== 'profile') return;
                          e.preventDefault();
                          setDropHighlight(lineKey);
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          setDropHighlight(null);
                          const payload = dragRef.current;
                          dragRef.current = null;
                          if (payload?.kind === 'profile') promoteProfileToSandbox(payload.srcId, sIdx, iIdx, payload.rescue);
                        }}
                      />
                      <div
                        class={`im-sp-row${sp.isGhostedSpace ? ' ghost-space-row' : ''}${dropHighlight === rowKey ? ' drop-into' : ''}`}
                        data-k={`im-space-${sp.id}`}
                        role="button"
                        tabIndex={0}
                        aria-current={sp.isGhostedSpace ? ghostViewOpen : !ghostViewOpen && sp.id === activeSpaceId}
                        onClick={() => {
                          if (sp.isGhostedSpace) {
                            openGhostedHoldView();
                            return;
                          }
                          setGhostViewOpen(false);
                          setActiveSpaceId(sp.id);
                        }}
                        onDblClick={() => {
                          if (sp.isGhostedSpace) return;
                          setEditingSpaceId(sp.id);
                        }}
                        onDragOver={(e) => {
                          if (!dragRef.current) return;
                          e.preventDefault();
                          setDropHighlight(rowKey);
                        }}
                        onDragLeave={() => {
                          if (dropHighlight === rowKey) setDropHighlight(null);
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          setDropHighlight(null);
                          const payload = dragRef.current;
                          dragRef.current = null;
                          if (!payload) return;
                          if (sp.isGhostedSpace) {
                            if (payload.kind === 'profile') toggleGhostProfile(payload.srcId);
                            else ghostItemsList(payload.items);
                            return;
                          }
                          if (payload.kind === 'profile') {
                            const prof = profiles.find((p) => p.srcId === payload.srcId);
                            if (prof) {
                              const items = (prof.apps.length ? prof.apps : prof.tabs).map((item) => ({ srcId: prof.srcId, item }));
                              dropItemsIntoSandboxSpace(items, sp.id, payload.rescue);
                            }
                          } else {
                            dropItemsIntoSandboxSpace(payload.items, sp.id, payload.rescue);
                          }
                        }}
                      >
                        {sp.isGhostedSpace ? (
                          <span class="im-ico ghost-ico" dangerouslySetInnerHTML={{ __html: GHOST_SVG }} />
                        ) : (
                          <span class="im-ico" style={{ '--c': sp.color }}>
                            {abbreviation(sp.name)}
                          </span>
                        )}
                        <div class="im-sp-nm">
                          {isEditing ? (
                            <input
                              ref={renameInputRef}
                              class="im-rename-in"
                              data-k="im-rename-input"
                              defaultValue={sp.name}
                              onClick={(e) => e.stopPropagation()}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === 'Escape') {
                                  e.preventDefault();
                                  commitSpaceRename(sp.id, (e.currentTarget as HTMLInputElement).value);
                                }
                              }}
                              onBlur={(e) => commitSpaceRename(sp.id, (e.currentTarget as HTMLInputElement).value)}
                            />
                          ) : (
                            <>
                              <span class="im-sp-nm-t">{sp.name}</span>
                              <small>
                                {sp.isGhostedSpace
                                  ? `${total} held · 30d hold`
                                  : sp.isNew
                                    ? `New · ${total} app${total === 1 ? '' : 's'}`
                                    : `${total} app${total === 1 ? '' : 's'}`}
                              </small>
                            </>
                          )}
                        </div>
                        {impCount > 0 && !sp.isGhostedSpace ? <span class="im-add-pill">+{impCount}</span> : null}
                        {sp.isNew && !isEditing ? <span class="im-add-pill">new</span> : null}
                      </div>
                    </div>
                  );
                })}
                <div
                  class={`im-drop-line${dropHighlight === `ins:${sIdx}:${sec.spaces.length}` ? ' active' : ''}`}
                  data-k={`im-insert-${sIdx}-${sec.spaces.length}`}
                  onDragOver={(e) => {
                    if (dragRef.current?.kind !== 'profile') return;
                    e.preventDefault();
                    setDropHighlight(`ins:${sIdx}:${sec.spaces.length}`);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDropHighlight(null);
                    const payload = dragRef.current;
                    dragRef.current = null;
                    if (payload?.kind === 'profile') promoteProfileToSandbox(payload.srcId, sIdx, sec.spaces.length, payload.rescue);
                  }}
                />
              </div>
            ))}

            {/* Staged 30-day Ghosted Space row before Apply */}
            {stagedGhostRow ? (
              <div>
                <div class="im-rg-h" style={{ marginTop: '4px' }}>
                  HOLDING
                </div>
                <div class="im-sp-wrap">
                  <div
                    class={`im-sp-row ghost-space-row${dropHighlight === 'ghost-row' ? ' drop-into' : ''}`}
                    data-k="im-ghost-row"
                    role="button"
                    tabIndex={0}
                    aria-current={ghostViewOpen}
                    onClick={openGhostedHoldView}
                    onDragOver={(e) => {
                      if (!dragRef.current) return;
                      e.preventDefault();
                      setDropHighlight('ghost-row');
                    }}
                    onDragLeave={() => {
                      if (dropHighlight === 'ghost-row') setDropHighlight(null);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      setDropHighlight(null);
                      const payload = dragRef.current;
                      dragRef.current = null;
                      if (!payload) return;
                      if (payload.kind === 'profile') toggleGhostProfile(payload.srcId);
                      else ghostItemsList(payload.items);
                    }}
                  >
                    <span class="im-ico ghost-ico" dangerouslySetInnerHTML={{ __html: GHOST_SVG }} />
                    <div class="im-sp-nm">
                      <span class="im-sp-nm-t">Ghosted</span>
                      <small>{stagedGhostRow.itemCount} held · 30d hold</small>
                    </div>
                    <button
                      type="button"
                      class="im-sp-del"
                      data-k="im-dismiss-ghost"
                      title="Skip Ghosted Space for this import"
                      onClick={(e) => {
                        e.stopPropagation();
                        setSkipAutoGhostForThisImport(true);
                      }}
                    >
                      ×
                    </button>
                  </div>
                </div>
              </div>
            ) : null}

            <div
              class={`im-add-drop${dropHighlight === 'add-new' ? ' drop-new' : ''}`}
              data-k="im-add-space-drop"
              onDragOver={(e) => {
                if (dragRef.current?.kind !== 'profile') return;
                e.preventDefault();
                setDropHighlight('add-new');
              }}
              onDragLeave={() => {
                if (dropHighlight === 'add-new') setDropHighlight(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                setDropHighlight(null);
                const payload = dragRef.current;
                dragRef.current = null;
                if (payload?.kind === 'profile') {
                  const targetIdx = Math.max(0, sandboxSections.length - 1);
                  promoteProfileToSandbox(payload.srcId, targetIdx, sandboxSections[targetIdx]?.spaces.length ?? 0, payload.rescue);
                }
              }}
            >
              + Drop profile here as new Space
            </div>
          </div>
        </section>

        {/* Right: Incoming Profiles OR 30-Day Ghosted Hold View */}
        <section class="im-incoming-col" aria-label={incomingLabel}>
          <div class="im-col-label">
            <span data-k="im-incoming-label">{ghostViewOpen ? 'Ghosted Space (30-day hold)' : incomingLabel}</span>
            <span class="im-col-controls">
              {selectedAppKeys.size > 0 ? (
                <>
                  <button type="button" class="im-mini-pill active" data-k="im-ghost-selected" onClick={ghostSelectedItems}>
                    <span dangerouslySetInnerHTML={{ __html: GHOST_SVG }} />
                    <span>Ghost {selectedAppKeys.size} selected</span>
                  </button>
                  <button type="button" class="im-mini-pill" onClick={() => setSelectedAppKeys(new Set())}>
                    Clear
                  </button>
                </>
              ) : null}
              {!ghostViewOpen && !holdingMode && (unimportedCounts.items > 0 || ghostCounts.total > 0 || skipImportAutoGhost) ? (
                <button
                  type="button"
                  class={`im-mini-pill${skipImportAutoGhost ? ' active' : ''}`}
                  data-k="im-skip-auto-ghost"
                  title={
                    liveGhostDef
                      ? 'Skip adding un-imported items from this import to Ghosted (your existing Ghosted Space stays intact)'
                      : 'Skip creating a Ghosted Space for this import'
                  }
                  onClick={() => setSkipAutoGhostForThisImport(!skipImportAutoGhost)}
                >
                  <span>{skipImportAutoGhost ? 'Auto-ghost skipped · Re-enable' : 'Skip auto-ghost'}</span>
                </button>
              ) : null}
              {!ghostViewOpen && ghostCounts.total > 0 ? (
                <>
                  <button
                    type="button"
                    class={`im-mini-pill${hideGhosted ? ' active' : ''}`}
                    data-k="im-toggle-hide-ghosted"
                    onClick={() => setHideGhosted((v) => !v)}
                  >
                    <span dangerouslySetInnerHTML={{ __html: GHOST_SVG }} />
                    <span>
                      {ghostCounts.total} ghosted · {hideGhosted ? 'Show' : 'Hide'}
                    </span>
                  </button>
                  <button type="button" class="im-mini-pill" data-k="im-restore-all" onClick={unghostAll}>
                    Restore all
                  </button>
                </>
              ) : null}
            </span>
          </div>

          <div class="im-incoming-scroll" data-k="im-incoming-scroll">
            {ghostViewOpen ? (
              <>
                <div class="im-ghost-banner" data-k="im-ghost-banner">
                  <div class="im-ghost-banner-copy">
                    <div class="im-ghost-banner-h">
                      <span dangerouslySetInnerHTML={{ __html: GHOST_SVG }} />
                      <span>Ghosted Space</span>
                      <span class="im-exp-pill">
                        30-day hold · expires {currentGhostSpace?.expiresAt || liveGhostDef?.ghosted_expires_at || ghostExpiryDate()}
                      </span>
                    </div>
                    <div class="im-ghost-banner-p">
                      We&apos;re holding on to this for you for 30 days in case you forgot something. Drag anything onto a Space to bring it back, or delete the space if you don&apos;t need or want it.
                    </div>
                  </div>
                  <div class="im-ghost-banner-actions">
                    <button type="button" class="btn ghost" data-k="im-exit-ghost-view" onClick={closeGhostedHoldView}>
                      All incoming
                    </button>
                    <button type="button" class="btn danger" data-k="im-banner-del-ghost" onClick={() => void deleteLiveGhostedNow()}>
                      Delete Space
                    </button>
                  </div>
                </div>

                {heldProfiles.length > 0 ? (
                  <div class="im-analog-list">
                    {heldProfiles.map(({ p, allHeld }) => (
                      <div key={p.srcId} class="im-prof" data-k={`im-held-prof-${p.srcId}`}>
                        <div
                          class="im-prof-head"
                          data-k={`im-held-head-${p.srcId}`}
                          draggable
                          title="Drag this whole profile onto the Sandbox Space Bar to promote it as a full Space"
                          onDragStart={(e) => {
                            dragRef.current = { kind: 'profile', srcId: p.srcId, rescue: true };
                            e.dataTransfer?.setData('text/plain', p.srcId);
                            if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copyMove';
                          }}
                          onDragEnd={() => {
                            dragRef.current = null;
                            setDropHighlight(null);
                          }}
                        >
                          <span class="im-ico" style={{ '--c': p.color }}>
                            {abbreviation(p.name)}
                          </span>
                          <div class="im-prof-meta">
                            <div class="im-prof-title">
                              <span class="im-prof-name">{p.name}</span>
                              <span class="im-tag-ghost">
                                {p.ghosted ? `full profile · ${allHeld.length} item${allHeld.length === 1 ? '' : 's'}` : `${allHeld.length} ghosted`}
                              </span>
                              {p.ghosted && !holdingMode ? (
                                <button
                                  type="button"
                                  class="im-prof-ghost-btn visible"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    toggleGhostProfile(p.srcId);
                                  }}
                                >
                                  <span dangerouslySetInnerHTML={{ __html: GHOST_SVG }} />
                                  <span>Restore</span>
                                </button>
                              ) : null}
                            </div>
                            <div class="im-prof-sub">
                              <span>Drag the profile header to promote it intact, or drag any single app onto a Space</span>
                            </div>
                          </div>
                        </div>
                        <div class="im-chip-row">{allHeld.map((item) => renderChip(p, item, true))}</div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div class="im-empty-note">Nothing held in Ghosted right now.</div>
                )}
              </>
            ) : (
              <>
                {activeSourceMeta?.hint ? (
                  <div class="im-source-note" data-k="im-source-note">
                    <div>
                      <strong>{activeSourceMeta.label}:</strong> {activeSourceMeta.hint}
                    </div>
                    <button type="button" class="btn" onClick={() => void handlePickFile()}>
                      Open export file…
                    </button>
                  </div>
                ) : null}

                <div class="im-analog-list">
                  {primaryFiltered.length > 0 ? (
                    primaryFiltered.map(renderProfileCard)
                  ) : tabOnlyFiltered.length === 0 ? (
                    <div class="im-empty-note">
                      {q
                        ? 'No matching profiles or apps.'
                        : 'No items loaded for this source yet. Drop a .waveboxdata, Chrome Bookmarks, Safari Bookmarks.plist, or bookmarks.html file here.'}
                    </div>
                  ) : null}
                </div>

                {tabOnlyFiltered.length > 0 ? (
                  <details class="im-quiet-details" data-k="im-tab-only">
                    <summary>▸ Tab-only profiles ({tabOnlyFiltered.length})</summary>
                    <div class="im-analog-list">{tabOnlyFiltered.map(renderProfileCard)}</div>
                  </details>
                ) : null}
              </>
            )}
          </div>
        </section>
      </div>

      {/* Safe Sandbox Footer */}
      <footer class="im-foot">
        <div class="im-foot-status" data-k="im-foot-status">
          {!isDirty && !liveGhostDef && !ghostCounts.total ? (
            <>Sandbox matches your running Bulkhead. Drag profiles or apps onto the sandbox bar, or right-click to Ghost.</>
          ) : !isDirty && (liveGhostDef || ghostCounts.total > 0) ? (
            <>
              In sync with Bulkhead · <b>{liveGhostDef ? ghostedSpaceItemCount(liveGhostDef) : ghostCounts.total}</b> held in Ghosted (click Ghosted on the rail to open).
            </>
          ) : (
            <>
              Staged in sandbox:{' '}
              {stats.newSpaces > 0 ? (
                <>
                  <b>+{stats.newSpaces}</b> new Space{stats.newSpaces === 1 ? '' : 's'} ·{' '}
                </>
              ) : null}
              {stats.importedApps > 0 ? (
                <>
                  <b>+{stats.importedApps}</b> app{stats.importedApps === 1 ? '' : 's'} ·{' '}
                </>
              ) : null}
              {!skipImportAutoGhost && !holdingMode && (unimportedCounts.items > 0 || stagedNewGhostSpace) ? (
                <>
                  <b>{(stagedNewGhostSpace?.itemCount ?? 0) + unimportedCounts.items}</b> un-imported auto-ghosted (30d) on Apply ·{' '}
                </>
              ) : null}
              {skipImportAutoGhost && !holdingMode ? (
                <>auto-ghost skipped for this import{liveGhostDef ? ' (existing Ghosted Space kept)' : ''} · </>
              ) : null}
              <span class="im-ok">live Bulkhead untouched until Apply</span>
            </>
          )}
        </div>
        <div class="im-foot-actions">
          <button type="button" class="btn ghost" data-k="im-undo" disabled={undoStack.length === 0} onClick={doUndo}>
            Undo
          </button>
          <button type="button" class="btn" data-k="im-yaml" onClick={() => setYamlOpen(true)}>
            Preview YAML
          </button>
          <button type="button" class="btn danger" data-k="im-reset" disabled={undoStack.length === 0 && !isDirty && ghostCounts.total === 0} onClick={resetSandbox}>
            Reset
          </button>
          <button
            type="button"
            class="btn primary"
            data-k="im-apply"
            data-applying={applying ? '1' : '0'}
            disabled={!isDirty || applying || reloading}
            onClick={() => void handleApply()}
          >
            {applying ? 'Applying…' : 'Apply to Bulkhead'}
          </button>
        </div>
      </footer>

      {/* YAML Preview Modal */}
      {yamlOpen ? (
        <div
          class="im-drawer-backdrop"
          data-k="im-yaml-drawer"
          onClick={(e) => {
            if (e.target === e.currentTarget) setYamlOpen(false);
          }}
        >
          <div class="im-drawer" role="dialog" aria-label="Preview merged bulkhead.config.yaml">
            <div class="im-drawer-h">
              <div>
                <b>bulkhead.config.yaml</b> <span class="im-muted">existing Spaces &amp; IDs preserved</span>
              </div>
              <div class="im-foot-actions">
                <button
                  type="button"
                  class="btn"
                  data-k="im-copy-yaml"
                  onClick={() => {
                    void api?.copyText(previewYamlText);
                    showToast('Copied merged YAML to clipboard.');
                  }}
                >
                  Copy
                </button>
                <button
                  type="button"
                  class="btn"
                  data-k="im-download-yaml"
                  onClick={() => {
                    void api?.exportYaml(previewYamlText).then((r) => {
                      if (r?.ok) showToast('Saved merged YAML.');
                    });
                  }}
                >
                  Download
                </button>
                <button type="button" class="btn" data-k="im-close-yaml" onClick={() => setYamlOpen(false)}>
                  Close
                </button>
              </div>
            </div>
            <pre class="im-drawer-pre" data-k="im-yaml-pre">
              {previewYamlText}
            </pre>
          </div>
        </div>
      ) : null}

      {toast ? (
        <div class="im-toast" data-k="im-toast" role="status">
          {toast}
        </div>
      ) : null}
    </div>
  );
}
