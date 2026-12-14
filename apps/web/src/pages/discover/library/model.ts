import type { MediaItem, MediaListQuery, MediaSort, MediaType } from '@luvia/contracts';
import type { ViewerScope } from '@/stores/viewer';

export const PAGE_SIZE = 48;
export const BATCH_LIMIT = 1000;
export const SELECTION_LIMIT = 5000;

export type Place =
  | { kind: 'folder'; path: string }
  | { kind: 'album'; id: string }
  | { kind: 'albums' | 'favorites' | 'saved' | 'all' };

export interface Desk {
  place: Place;
  kind?: MediaType;
  deep: boolean;
  reverse: boolean;
  list: boolean;
  shown: number;
  cursors: string[];
  scroll: number;
  focus?: string;
  targetId?: string;
}

export const directory = (path: string): Place => ({ kind: 'folder', path });
export const placeKey = (p: Place) => p.kind === 'folder' ? 'folder:' + p.path : p.kind === 'album' ? 'album:' + p.id : p.kind;
export const num = (n: number) => n.toLocaleString('zh-CN');
export const compact = (n: number) => n >= 10000 ? Number((n / 10000).toFixed(1)) + '万' : num(n);
export const allowFolder = (path: string, allowed: string[] | null) =>
  allowed === null || allowed.some((prefix) => path === prefix || path.startsWith(prefix + '/'));

interface Navigation {
  past: Desk[];
  now: Desk;
  future: Desk[];
}

export function initialDesk(place: Place, targetId?: string): Navigation {
  return {
    past: [], future: [],
    now: { place, deep: false, reverse: false, list: false, shown: 12, cursors: [], scroll: 0, focus: targetId, targetId },
  };
}

export type Destination = Place | 'back' | 'forward';

export function visit(nav: Navigation, scroll: number, dest: Destination, targetId?: string): Navigation {
  const here = { ...nav.now, scroll };
  const { past, future } = nav;
  if (dest === 'back') {
    const now = past.at(-1);
    return now ? { past: past.slice(0, -1), future: [...future, here], now } : nav;
  }
  if (dest === 'forward') {
    const now = future.at(-1);
    return now ? { past: [...past, here], future: future.slice(0, -1), now } : nav;
  }
  const same = placeKey(here.place) === placeKey(dest);
  if (same && !targetId) return nav;
  return {
    past: same ? past : [...past.slice(-39), here],
    future: [],
    now: {
      ...initialDesk(dest, targetId).now, list: here.list,
      kind: !targetId && dest.kind === 'folder' && here.place.kind === 'folder' ? here.kind : undefined,
    },
  };
}

// 只保留分页游标。后退时直接回读上一个窗口，避免长时间浏览后常驻所有媒体。
export function changePage(desk: Desk, direction: 1 | -1, next?: string | null): Desk {
  if (direction > 0 ? !next : !desk.cursors.length) return desk;
  const cursors = direction > 0 ? [...desk.cursors, next!] : desk.cursors.slice(0, -1);
  return { ...desk, cursors, focus: undefined, scroll: 0 };
}

export function mediaQuery({ place, deep, reverse, kind }: Desk, preference: MediaSort = 'taken_desc'): MediaListQuery | undefined {
  const base = { ...(kind && { types: [kind] }), sort: reverse ? (preference === 'taken_asc' ? 'taken_desc' : 'taken_asc') : preference, limit: PAGE_SIZE } as const;
  switch (place.kind) {
    case 'folder':
      return place.path ? { ...base, scope: 'folder', folder: place.path, recursive: deep || undefined } : undefined;
    case 'album': return { ...base, scope: 'album', albumId: place.id };
    case 'favorites': return { ...base, scope: 'favorites' };
    case 'all': return { ...base, scope: 'all' };
    default: return undefined;
  }
}

export function pageItems(desk: Desk, entries: MediaItem[], target?: MediaItem) {
  if (desk.place.kind === 'folder' && !desk.cursors.length && target && target.id === desk.targetId &&
      (!desk.kind || desk.kind === target.mediaType) && target.folder === desk.place.path && !entries.some((item) => item.id === target.id)) {
    return [target, ...entries];
  }
  return entries;
}

export function selectScope(scope: ViewerScope, selected: MediaItem[]): ViewerScope {
  return selected.length ? { label: '已选项目', items: selected, total: selected.length } : scope;
}
