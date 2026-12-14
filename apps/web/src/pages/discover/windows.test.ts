import { describe, expect, it, vi } from 'vitest';
import type { MediaItem } from '@luvia/contracts';
import { WindowBank, grouped, type WindowQuery } from './windows';

const m = (id: string, folder = 'a', mediaType: MediaItem['mediaType'] = 'image') =>
  ({ id, folder, mediaType }) as MediaItem;
const query: WindowQuery = { type: 'all', position: 0.5, seed: 3, pack: true };
describe('真实窗口', () => {
  it('逐项目展开，视频和音频独立，不重复、不跨目录合组', () => {
    const items = [m('a'), m('b', 'b'), m('a'), m('3'), m('4', 'a', 'video'), m('5', 'a', 'audio')];
    expect(grouped(items, true).map((g) => g.items.map((i) => i.id))).toEqual([['a', '3'], ['b'], ['4'], ['5']]);
    expect(grouped(items, false)).toHaveLength(5);
  });
  it('切换视野释放旧请求并忽略迟到的结果', async () => {
    const signals: AbortSignal[] = [];
    let resolve!: (a: { items: MediaItem[] }[]) => void;
    const bank = new WindowBank(vi.fn(), (_, signal) => {
      signals.push(signal);
      return new Promise((r) => {
        resolve = r;
      });
    });
    bank.reset(query);
    bank.need([[0, 0]]);
    const finish = resolve;
    bank.reset({ ...query, seed: 8 });
    bank.need([[0, 0]]);
    expect(signals[0]?.aborted).toBe(true);
    finish([{ items: [m('a')] }]);
    await Promise.resolve();
    expect(bank.at(0, 0)).toBeUndefined();
    resolve([{ items: [m('z')] }]);
    await vi.waitFor(() => expect(bank.at(0, 0)?.items[0]?.id).toBe('z'));
    bank.close();
  });
  it('窗口并发有界，已挂载媒体不因小库重复出现', async () => {
    const bank = new WindowBank(
      () => {},
      async () => [{ items: [m('a')] }],
    );
    bank.reset(query);
    bank.need([
      [0, 0],
      [1, 0],
      [-1, 0],
      [0, 1],
      [1, 1],
    ]);
    expect(bank.pending).toBeLessThanOrEqual(2);
    await vi.waitFor(() => expect(bank.pending).toBe(0));
    expect(bank.at(0, 0)?.items[0]?.id).toBe('a');
    expect(bank.at(12, 0)).toBeUndefined();
    bank.close();
  });
});

it('空样本扩大到另一段，稀疏首窗不阻断相邻窗口', async () => {
  const load = vi.fn(async (q: WindowQuery) => (q.position === 0.5 ? [] : [{ items: [m('ID' + q.position)] }]));
  const bank = new WindowBank(() => {}, load);
  bank.reset(query);
  bank.need([[0, 0]]);
  await vi.waitFor(() => expect(bank.pending).toBe(0));
  expect(bank.status).toBe('ready');
  bank.need([[1, 0]]);
  await vi.waitFor(() => expect(bank.pending).toBe(0));
  expect(bank.at(12, 0)).toBeDefined();
  expect(load.mock.calls.length).toBeLessThanOrEqual(4);
  bank.close();
});
