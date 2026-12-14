import { thumbHashToAverageRGBA } from 'thumbhash';
import type { MediaItem, Preferences } from '@luvia/contracts';
import { ApiError, call } from '@/lib/api';
import { getWindow } from '../windows';

const scenes = [
  ['风过潮汐', 0.32, 0.42, 0.54],
  ['霓虹雨季', 0.53, 0.29, 0.44],
  ['极光之下', 0.24, 0.51, 0.47],
  ['穿越沙海', 0.68, 0.43, 0.27],
  ['樱吹雪', 0.75, 0.57, 0.63],
  ['蓝色星球', 0.17, 0.44, 0.62],
  ['日落大道', 0.59, 0.4, 0.37],
] as const;

export interface Selection {
  title: string;
  scene: number;
  items: MediaItem[];
}

// 仅保留背景序号。只有真实访问首页时才消耗一次开场，跳转和恢复不重新洗牌。
export function openingOrder(raw: string | null) {
  let previous: { order?: number[]; last?: number } | null = null;
  try {
    previous = JSON.parse(raw ?? 'null');
  } catch {
    /* 忽略旧格式。 */
  }
  let order = previous?.order;
  if (
    !Array.isArray(order) ||
    !order.length ||
    new Set(order).size !== order.length ||
    order.some((i) => !Number.isInteger(i) || i < 0 || i >= scenes.length)
  ) {
    order = scenes.map((_, i) => i);
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [order[i], order[j]] = [order[j]!, order[i]!];
    }
    if (order[0] === previous?.last) order.push(order.shift()!);
  }
  return { last: order[0]!, order: order.slice(1) };
}

export function nextOpening() {
  const key = 'luvia.home09.next';
  try {
    const state = openingOrder(localStorage.getItem(key));
    localStorage.setItem(key, JSON.stringify(state));
    return state.last;
  } catch {
    return openingOrder(null).last;
  }
}

function tone(m: MediaItem) {
  if (!m.thumbhash) return;
  try {
    const bytes = Uint8Array.from(atob(m.thumbhash), (c) => c.charCodeAt(0));
    if (bytes.length >= 5) return thumbHashToAverageRGBA(bytes);
  } catch {
    /* 缺少有效的颜色摘要时沿用候选顺序。 */
  }
}

export function createSelections(pool: MediaItem[], start: number): Selection[] {
  const byPath = new Map<string, MediaItem[]>();
  const seen = new Set<string>();
  const sets: MediaItem[][] = [];
  const audio: MediaItem[] = [];
  for (const item of pool) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    if (item.mediaType === 'audio') {
      audio.push(item);
      continue;
    }
    const items = byPath.get(item.folder) ?? [];
    items.push(item);
    if (items.length === 3) {
      sets.push(items);
      byPath.delete(item.folder);
    } else byPath.set(item.folder, items);
  }
  const loose = [...byPath.values()].flat();
  if (!sets.length && !loose.length) loose.push(...audio);
  for (let i = 0; i < loose.length; i += 3) sets.push(loose.slice(i, i + 3));
  const candidates = sets.map((items) => ({ items, color: tone(items[0]!) }));
  const selected: Selection[] = [];
  while (candidates.length && selected.length < scenes.length) {
    const scene = (start + selected.length) % scenes.length;
    const [title, r, g, b] = scenes[scene]!;
    const distance = ({ color, items }: (typeof candidates)[number]) =>
      (3 - items.length) * 4 + (color ? (color.r - r) ** 2 + (color.g - g) ** 2 + (color.b - b) ** 2 : 3);
    const best = candidates.reduce((index, c, i) => (distance(c) < distance(candidates[index]!) ? i : index), 0);
    const { items } = candidates.splice(best, 1)[0]!;
    selected.push({ title, items, scene });
  }
  return selected;
}

export function sequenceFrom(groups: Selection[], index: number) {
  return [...groups.slice(index), ...groups.slice(0, index)].flatMap((g) => g.items);
}

/** 所有候选从已鉴权的索引接口读取。指定目录失效时留在空状态，避免展示其他来源。 */
export async function sampleSelection(home: Preferences['home'], signal: AbortSignal): Promise<MediaItem[]> {
  const { heroSource, heroFolder } = home;
  if (heroSource === 'favorites') {
    return (await call('randomMedia', { query: { count: 48, favorite: true, favoriteFolders: true }, signal })).items;
  }
  if (heroSource === 'folder') {
    if (!heroFolder) return [];
    try {
      const { items } = await call('randomMedia', { query: { count: 48, under: heroFolder }, signal });
      return items;
    } catch (e) {
      if (!(e instanceof ApiError) || ![403, 404].includes(e.status)) throw e;
      return [];
    }
  }
  if (heroSource === 'memories') {
    const { onThisDay, shuffle, recentlyAdded } = await call('memories', { signal });
    const history = onThisDay.flatMap((day) => day.items);
    if (history.length) return [...history, ...shuffle, ...recentlyAdded].slice(0, 96);
  }
  signal.throwIfAborted();
  const query = {
    type: 'all',
    seed: Math.floor(Math.random() * 2147483648),
    position: Math.random(),
    pack: true,
  } as const;
  const groups = await getWindow(query, signal);
  if (groups.length) return groups.flatMap((g) => g.items);
  signal.throwIfAborted();
  return (await call('randomMedia', { query: { count: 24 }, signal })).items;
}
