import { expect, it, vi } from 'vitest';
import { lookup } from './Jump';
const call = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api', async (original) => ({ ...(await original<typeof import('@/lib/api')>()), call }));

it('粘贴完整虚拟路径时按原文查索引，不枚举搜索页', async () => {
  const path = 'lib/收 藏/海 岸/#001&02.jpg';
  const signal = new AbortController().signal;
  call.mockResolvedValueOnce({ id: 'm' });
  expect((await lookup(path, signal)).media).toEqual([{ id: 'm' }]);
  expect(call).toHaveBeenCalledWith('resolveMedia', { query: { path }, signal });
});

it('编号直接按不透明 ID 查询详情', async () => {
  const signal = new AbortController().signal;
  call.mockResolvedValueOnce({ id: 'm' });
  expect((await lookup('#m', signal)).media).toEqual([{ id: 'm' }]);
  expect(call).toHaveBeenCalledWith('mediaDetail', { params: { id: 'm' }, signal });
});
