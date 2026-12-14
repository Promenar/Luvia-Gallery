import { expect, it, vi } from 'vitest';
import { runBatches } from './trash';

it('按上限顺序提交，保留请求编号，只把明确成功项交给撤销', async () => {
  const ids = Array.from({ length: 63 }, (_, i) => String(i));
  const post = vi.fn(async (batch: string[]) => ({
    items: batch.map(id => ({ id, mediaId: id, status: id === '31' ? 'conflict' as const : 'trashed' as const })),
  }));
  const { done, problems } = await runBatches(ids, 'trashed', post);
  expect(post.mock.calls.map(([batch]) => batch.length)).toEqual([30, 30, 3]);
  expect(done.map(x => x.id)).toEqual(ids.filter(id => id !== '31'));
  expect([...problems.keys()]).toEqual(['31']);
});

it('未得到可靠的回包时停止后续批次，可用原编号继续确认结果', async () => {
  const ids = Array.from({ length: 70 }, (_, i) => String(i));
  const post = vi.fn(async (batch: string[]) => {
    if (batch[0] === '30') throw new Error('offline');
    return { items: batch.map(id => ({ id, mediaId: id, status: 'restored' as const })) };
  });
  const { done, problems } = await runBatches(ids, 'restored', post);
  expect(post).toHaveBeenCalledTimes(2);
  expect(done).toHaveLength(30);
  expect([...problems.keys()]).toEqual(ids.slice(30));
});
