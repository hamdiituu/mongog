import type { EditorGroup, WorkspaceTab } from '../../shared/domain/workspace.js';
import { z } from 'zod';

interface Layout {
  tabs: WorkspaceTab[];
  activeTabId: string | null;
  groups: EditorGroup[];
  /** Tab ids, the last used first. */
  recent?: string[];
}

export type Destination = { group: number; index?: number; edge?: 'left' | 'right' };

export function restoreGroups(tabs: WorkspaceTab[], active: string | null, input: unknown): EditorGroup[] {
  const parsed = z.array(z.object({
    ids: z.array(z.string()).min(1), active: z.string(), weight: z.number().finite().positive().max(1),
  })).safeParse(input);
  if (parsed.success) {
    const groups = parsed.data;
    const ids = groups.flatMap(g => g.ids);
    if (ids.length === tabs.length && ids.every((id, i) => id === tabs[i]!.id)
      && new Set(ids).size === ids.length && groups.every(g => g.ids.includes(g.active))
      && groups.some(g => g.active === active)
      && Math.abs(groups.reduce((sum, g) => sum + g.weight, 0) - 1) < 0.001) return groups;
  }
  return tabs.length ? [{ ids: tabs.map(t => t.id), active: active ?? tabs[0]!.id, weight: 1 }] : [];
}

function assemble(tabs: WorkspaceTab[], groups: EditorGroup[], activeTabId: string | null): Layout {
  const byId = new Map(tabs.map(t => [t.id, t]));
  const total = groups.reduce((sum, g) => sum + g.weight, 0);
  return {
    groups: groups.map(g => ({ ...g, weight: Math.min(1, g.weight / total) })),
    tabs: groups.flatMap(g => g.ids.map(id => byId.get(id)!)),
    activeTabId,
  };
}

function remaining(group: EditorGroup, ids: string[], recent: string[] = []): EditorGroup {
  const index = group.ids.indexOf(group.active);
  const active = ids.includes(group.active) ? group.active
    : recent.find(id => ids.includes(id)) ?? group.ids.slice(0, index).reverse().find(id => ids.includes(id)) ?? ids[0]!;
  return { ...group, ids, active };
}

// A new tab opens beside the active one, but never among the pinned tabs.
export function insertTab({ tabs, groups, activeTabId }: Layout, tab: WorkspaceTab): WorkspaceTab[] {
  const group = groups.find(g => activeTabId && g.ids.includes(activeTabId));
  const pinned = tabs.filter(t => t.pinned && group?.ids.includes(t.id));
  const anchor = pinned.some(t => t.id === activeTabId) ? pinned.at(-1)!.id : activeTabId;
  const index = tabs.findIndex(t => t.id === anchor);
  const at = index < 0 ? tabs.length : index + 1;
  return [...tabs.slice(0, at), tab, ...tabs.slice(at)];
}

export function remember({ recent = [], activeTabId }: Layout, patch: Partial<Layout>): string[] {
  const active = patch.activeTabId === undefined ? activeTabId : patch.activeTabId;
  const next = active && recent[0] !== active ? [active, ...recent.filter(id => id !== active)] : recent;
  return patch.tabs ? next.filter(id => patch.tabs!.some(t => t.id === id)) : next;
}

// Opening, pinning, singleton activation and bulk closing all pass through here.
export function reconcile(state: Layout, patch: Partial<Layout>): Layout {
  const tabs = patch.tabs ?? state.tabs;
  let active = patch.activeTabId === undefined ? state.activeTabId : patch.activeTabId;
  const owner = new Map(state.groups.flatMap((g, i) => g.ids.map(id => [id, i] as const)));
  const focus = owner.get(state.activeTabId ?? '') ?? 0;
  if (!state.groups.length) return { tabs, activeTabId: active, groups: restoreGroups(tabs, active, null) };
  const groups = state.groups.map((g, i) => {
    const ids = tabs.filter(t => (owner.get(t.id) ?? focus) === i).map(t => t.id);
    return remaining(g, ids, state.recent);
  });
  if (state.activeTabId && !tabs.some(t => t.id === state.activeTabId)) {
    active = groups[focus]?.active ?? groups.slice(0, focus).reverse().find(g => g.ids.length)?.active
      ?? groups.find(g => g.ids.length)?.active ?? null;
  }
  const target = groups.find(g => active && g.ids.includes(active));
  if (target && active) target.active = active;
  return assemble(tabs, groups.filter(g => g.ids.length), active);
}

export function moveTab(state: Layout, id: string, { group, index, edge }: Destination): Layout {
  const groups = state.groups.map(g => ({ ...g, ids: [...g.ids] }));
  const source = groups.find(g => g.ids.includes(id));
  const target = groups[group];
  if (!source || !target || (edge && source === target && source.ids.length === 1)) return state;
  const old = source.ids.indexOf(id);
  source.ids.splice(old, 1);
  if (source.active === id) {
    source.active = state.recent?.find(key => source.ids.includes(key)) ?? source.ids[Math.max(0, old - 1)]!;
  }
  let tabs = state.tabs;
  if (edge) {
    target.weight /= 2;
    groups.splice(group + Number(edge === 'right'), 0, { ids: [id], active: id, weight: target.weight });
  } else {
    const pinned = new Set(tabs.filter(t => t.pinned).map(t => t.id));
    const boundary = target.ids.filter(key => pinned.has(key)).length;
    const slot = index === undefined ? (pinned.has(id) ? boundary : target.ids.length)
      : index - Number(source === target && old < index);
    // Crossing the divider changes pin membership, keeping each partition contiguous.
    if (slot !== boundary && pinned.has(id) !== (slot < boundary)) {
      tabs = tabs.map(t => t.id === id ? { ...t, pinned: slot < boundary, dirty: t.savedItemId && t.kind !== 'note' ? true : t.dirty } : t);
    }
    target.ids.splice(slot, 0, id);
    target.active = id;
  }
  return assemble(tabs, groups.filter(g => g.ids.length), id);
}
