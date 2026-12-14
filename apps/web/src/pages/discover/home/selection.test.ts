import { describe, expect, it, vi } from 'vitest';
import type { MediaItem } from '@luvia/contracts';
import { createSelections, openingOrder, sampleSelection, sequenceFrom } from './selection';
import { ApiError, call } from '@/lib/api';

vi.mock('@/lib/api', async (original) => ({ ...(await original<typeof import('@/lib/api')>()), call: vi.fn() }));
const media = (id: number, folder = 'lib/海岸') =>
  ({
    id: String(id),
    folder,
    mediaType: 'image',
    name: id + '.jpg',
  }) as MediaItem;

describe('动态选集', () => {
  it('以同目录三联为主，最多七组，不重复展示或修改输入', () => {
    const items = Array.from({ length: 90 }, (_, n) => media(n, 'lib/相簿' + Math.floor(n / 3)));
    const groups = createSelections([...items, ...items], 4);
    expect(groups).toHaveLength(7);
    expect(groups[0]?.scene).toBe(4);
    expect(new Set(groups.map((g) => g.scene)).size).toBe(7);
    expect(new Set(groups.flatMap((g) => g.items.map((m) => m.id))).size).toBe(21);
    for (const g of groups) expect(new Set(g.items.map((m) => m.folder)).size).toBe(1);
    expect(sequenceFrom(groups, 3)[0]?.id).toBe(groups[3]?.items[0]?.id);
    expect(items[0]?.id).toBe('0');
  });
  it('碎片、空库、纯音频和坏缩略哈希能展示或降级', () => {
    expect(createSelections([], 0)).toEqual([]);
    const loose = Array.from({ length: 17 }, (_, n) => media(n, 'lib/' + n));
    const g = createSelections(loose, 6);
    expect(sequenceFrom(g, 0)).toHaveLength(17);
    const only = { ...media(7), mediaType: 'audio' as const, thumbhash: '???' };
    expect(createSelections([only, only], 1)[0]?.items).toEqual([only]);
  });
  it('开场一轮不重样且不在轮间连续重复，损坏的存储可恢复', () => {
    let state = 'bad';
    const read = () => {
      const next = openingOrder(state);
      state = JSON.stringify(next);
      return next.last;
    };
    const bag = Array.from({ length: 14 }, read);
    expect(new Set(bag.slice(0, 7)).size).toBe(7);
    expect(new Set(bag.slice(7)).size).toBe(7);
    expect(bag[6]).not.toBe(bag[7]);
    expect(openingOrder('{"order":[77]}').last).toBeLessThan(7);
  });
  it('收藏为空不会把其他内容当成收藏，指定目录只向服务端传虚拟路径', async () => {
    const api = vi.mocked(call);
    api.mockResolvedValueOnce({ items: [] }).mockResolvedValueOnce({ items: [media(1)] });
    const signal = new AbortController().signal;
    expect(await sampleSelection({ heroSource: 'favorites', heroFolder: null }, signal)).toEqual([]);
    expect(api).toHaveBeenCalledWith('randomMedia', {
      query: { count: 48, favorite: true, favoriteFolders: true },
      signal,
    });
    await sampleSelection({ heroSource: 'folder', heroFolder: 'lib/海岸' }, signal);
    expect(api).toHaveBeenCalledWith('randomMedia', { query: { count: 48, under: 'lib/海岸' }, signal });
  });
});

it('指定目录为空、失效或不可访问时不展示其它目录的选集', async () => {
  const api = vi.mocked(call);
  api
    .mockReset()
    .mockResolvedValueOnce({ items: [] })
    .mockRejectedValueOnce(new ApiError(403, 'FORBIDDEN', '未授权'))
    .mockRejectedValueOnce(new ApiError(404, 'NOT_FOUND', '目录已移动'));
  for (const folder of [null, 'lib/空', 'lib/受限', 'lib/迁移']) {
    expect(await sampleSelection({ heroSource: 'folder', heroFolder: folder }, new AbortController().signal)).toEqual(
      [],
    );
  }
  expect(api.mock.calls.map(([name]) => name)).toEqual(['randomMedia', 'randomMedia', 'randomMedia']);
});
