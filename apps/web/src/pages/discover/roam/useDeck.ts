import { useEffect, useReducer, useRef } from 'react';
import type { MediaItem } from '@luvia/contracts';
import { call } from '@/lib/api';
import type { ViewerScope } from '@/stores/viewer';
import { compose, firstScene, type Scene } from './sequence';

export type GetMore = (signal: AbortSignal) => Promise<MediaItem[]>;

interface Deck {
  scope: ViewerScope;
  shuffle: boolean;
  single: boolean;
  history: Scene[];
  pos: number;
  pool: MediaItem[];
  offset: number;
  cursor: string | null;
  loading: boolean;
  failures: number;
  lastFetch: number;
  manual: boolean;
}

type Action = { type: 'next'; manual: boolean } | { type: 'back' } | { type: 'mode'; item: MediaItem }
  | { type: 'page'; items: MediaItem[]; cursor: string | null } | { type: 'error' };

const WINDOW = 240;
const cursorOf = (scope: ViewerScope) => scope.query ? scope.nextCursor ?? null : null;

function append(pool: MediaItem[], page: MediaItem[], exclude: MediaItem[]) {
  const ids = new Set([...pool, ...exclude].map(m => m.id));
  const out = pool.slice();
  for (const item of page) {
    if (out.length >= WINDOW) break;
    if (!ids.has(item.id)) out.push(item);
    ids.add(item.id);
  }
  return out;
}

function refill(d: Deck): Deck {
  const seq = d.history.at(-1)!.seq;
  let { offset, pool, cursor } = d;
  if (!pool.length && offset === d.scope.items.length && !cursor && !d.loading) {
    offset = 0;
    if (d.failures < 3 && !d.shuffle) cursor = cursorOf(d.scope);
  }
  if (pool.length < 40 && offset < d.scope.items.length) {
    const end = Math.min(offset + WINDOW - pool.length, d.scope.items.length);
    pool = append(pool, d.scope.items.slice(offset, end), []);
    offset = end;
  }
  const request = d.shuffle
    ? pool.length < 80 && (seq - d.lastFetch >= 6 || pool.length <= 1)
    : !!cursor && pool.length < 16 && offset === d.scope.items.length;
  return { ...d, pool, cursor, offset, loading: d.loading || (request && d.failures < 3) };
}

function launch({ scope, shuffle }: Pick<Deck, 'scope' | 'shuffle'>): Deck {
  const first = scope.items[0]!;
  return refill({
    scope, shuffle, single: false, pos: 0, history: [firstScene(first)], manual: false,
    pool: [], offset: 1, cursor: shuffle ? null : cursorOf(scope),
    loading: false, failures: 0, lastFetch: -6,
  });
}

function reduce(d: Deck, action: Action): Deck {
  switch (action.type) {
    case 'page': {
      const pool = append(d.pool, action.items, d.history.at(-1)!.items);
      const cursor = action.cursor !== d.cursor && action.items.length ? action.cursor : null;
      return { ...d, pool, cursor, lastFetch: d.history.at(-1)!.seq, failures: 0, loading: false };
    }
    case 'error':
      return { ...d, loading: false, lastFetch: d.history.at(-1)!.seq, failures: d.failures + 1,
        cursor: d.failures >= 2 ? null : d.cursor };
    case 'mode': {
      const selected = action.item;
      const single = !d.single;
      const index = d.scope.items.findIndex(m => m.id === selected.id);
      if (!d.shuffle && index >= 0 && !cursorOf(d.scope)) {
        return { ...launch(d), offset: index + 1, pool: [], history: [firstScene(selected)], single, manual: true };
      }
      return { ...d, history: [firstScene(selected)], pos: 0, single, manual: true, lastFetch: -6,
        pool: d.pool.filter(m => m.id !== selected.id) };
    }
    case 'back':
      return d.pos ? { ...d, pos: d.pos - 1, manual: true } : d;
    case 'next': {
      if (d.pos + 1 < d.history.length) return { ...d, pos: d.pos + 1, manual: action.manual };
      const ready = refill(d);
      const scene = compose(d.history, ready.pool, d.single, d.shuffle);
      const pool = ready.pool.filter(m => !scene.items.some(c => c.id === m.id));
      const history = [...d.history, scene].slice(-36);
      return refill({ ...ready, pool, history, pos: history.length - 1, manual: action.manual });
    }
  }
}

/** 在回看时保留前方历史。范围内续页始终携带同一份查询条件与服务端游标。 */
export function useDeck(scope: ViewerScope, getMore: GetMore | undefined, suspended: boolean) {
  const [deck, send] = useReducer(reduce, { scope, shuffle: !!getMore }, launch);
  const latest = useRef(getMore);
  latest.current = getMore;
  const { cursor, shuffle, loading } = deck;
  useEffect(() => {
    if (!loading || suspended) return;
    const ac = new AbortController();
    const timeout = window.setTimeout(() => {
      ac.abort();
      send({ type: 'error' });
    }, 12000);
    async function read() {
      if (shuffle && latest.current) return { items: await latest.current(ac.signal), nextCursor: null };
      if (scope.query && cursor) {
        return call('listMedia', { query: { ...scope.query, cursor, limit: 120 }, signal: ac.signal });
      }
      return { items: [], nextCursor: null };
    }
    void read().then(page => {
      if (!ac.signal.aborted) send({ type: 'page', items: page.items, cursor: page.nextCursor });
    }).catch(() => {
      if (!ac.signal.aborted) send({ type: 'error' });
    }).finally(() => clearTimeout(timeout));
    return () => { ac.abort(); clearTimeout(timeout); };
  }, [scope, suspended, cursor, loading, shuffle]);
  return { deck, scene: deck.history[deck.pos]!, send };
}
