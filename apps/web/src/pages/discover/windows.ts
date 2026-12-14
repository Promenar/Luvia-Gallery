import type { MediaItem, MediaType } from '@luvia/contracts';
import { call, ApiError } from '@/lib/api';
import { cellAddress, windowPosition, windowSize } from './geometry';

export interface MediaGroup {
  items: MediaItem[];
}
export interface WindowQuery {
  type: MediaType | 'all';
  seed: number;
  position: number;
  pack: boolean;
}
export type WindowLoader = (query: WindowQuery, signal: AbortSignal) => Promise<MediaGroup[]>;

// 兼容尚未升级的服务。只退回一次已有抽样接口，不向每个文件夹发请求。
export function grouped(items: MediaItem[], pack: boolean): MediaGroup[] {
  const groups: MediaGroup[] = [],
    byPath = new Map<string, MediaGroup>(),
    seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const stack = pack && item.mediaType === 'image';
    let group = stack ? byPath.get(item.folder) : undefined;
    if (!group || group.items.length >= 3) {
      group = { items: [] };
      groups.push(group);
      if (stack) byPath.set(item.folder, group);
    }
    group.items.push(item);
  }
  return groups;
}

export const getWindow: WindowLoader = async (query, signal) => {
  try {
    return (await call('discoverMedia', { query: { ...query, limit: windowSize }, signal })).groups;
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 404 || signal.aborted) throw e;
    const result = await call('randomMedia', {
      query: { types: query.type === 'all' ? undefined : [query.type], count: windowSize },
      signal,
    });
    return grouped(result.items, query.pack);
  }
};
type Address = [number, number];
const keyOf = (a: Address) => a.join(',');

/** 限制正在请求的窗口和留存的元数据。换区和退到后台时取消过期请求。 */
export class WindowBank {
  private pages = new Map<string, MediaGroup[]>();
  private loads = new Map<string, AbortController>();
  private failed = new Set<string>();
  private query?: WindowQuery;
  private pin?: MediaGroup;
  private desired: Address[] = [];
  private changed: () => void;
  private load: WindowLoader;
  constructor(changed: () => void, load: WindowLoader = getWindow) {
    this.changed = changed;
    this.load = load;
  }
  get pending() {
    return this.loads.size;
  }
  get status() {
    if (this.failed.has('0,0')) return 'error';
    const first = this.pages.get('0,0');
    return !first ? 'loading' : first.length ? 'ready' : 'empty';
  }
  at(x: number, y: number) {
    const { key, slot } = cellAddress(x, y);
    return this.pages.get(key)?.[slot];
  }
  reset(query: WindowQuery, pin?: MediaGroup) {
    this.close();
    this.query = query;
    this.pin = pin;
  }
  need(addresses: Address[]) {
    this.desired = addresses.slice(0, 10);
    const wanted = new Set(this.desired.map(keyOf));
    for (const [k, ctrl] of this.loads)
      if (!wanted.has(k)) {
        ctrl.abort();
        this.loads.delete(k);
      }
    this.fill();
  }
  private async sample(query: WindowQuery, a: Address, signal: AbortSignal) {
    const position = windowPosition(query.position, ...a);
    const groups = await this.load({ ...query, position }, signal);
    // 空样本可能只是落在授权媒体稀疏的区间，首屏再探一次远处。
    if (groups.length || signal.aborted || a[0] || a[1] || this.pin) return groups;
    return this.load({ ...query, position: (position + 0.381966) % 1 }, signal);
  }
  private fill() {
    const query = this.query;
    if (!query) return;
    for (const a of this.desired) {
      if (this.pending >= 2) break;
      const k = keyOf(a);
      if (this.pages.has(k) || this.loads.has(k) || this.failed.has(k)) continue;
      const ctrl = new AbortController();
      this.loads.set(k, ctrl);
      void this.sample(query, a, ctrl.signal)
        .then((groups) => {
          if (ctrl.signal.aborted) return;
          const seen = new Set<string>();
          const out: MediaGroup[] = [];
          if (k === '0,0' && this.pin?.items.length) {
            out.push(this.pin);
            for (const m of this.pin.items) seen.add(m.id);
          }
          for (const page of this.pages.values()) for (const group of page) for (const m of group.items) seen.add(m.id);
          for (const group of groups) {
            if (out.length >= windowSize) break;
            const items = group.items.filter((m) => !seen.has(m.id));
            if (items.length) out.push({ items });
            for (const m of items) seen.add(m.id);
          }
          this.pages.set(k, out);
          if (this.pages.size > 14) {
            const obsolete = [...this.pages.keys()].find(
              (id) => id !== '0,0' && !this.desired.some((addr) => keyOf(addr) === id),
            );
            if (obsolete) this.pages.delete(obsolete);
          }
        })
        .catch(() => {
          if (!ctrl.signal.aborted) this.failed.add(k);
        })
        .finally(() => {
          if (ctrl.signal.aborted) return;
          this.loads.delete(k);
          this.fill();
          this.changed();
        });
    }
  }
  close() {
    for (const c of this.loads.values()) c.abort();
    this.loads.clear();
    this.pages.clear();
    this.failed.clear();
    this.desired = [];
    this.query = undefined;
    this.pin = undefined;
  }
}
