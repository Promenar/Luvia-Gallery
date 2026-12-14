import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MediaItem } from '@luvia/contracts';
import { queryClient } from '@/lib/query';
import { Library, type LibraryProps } from './Library';

const api = vi.hoisted(() => vi.fn());
const session = vi.hoisted(() => ({ id: 'u', role: 'user', allowedPaths: null as null | string[] }));
vi.mock('@/lib/api', async (original) => ({ ...(await original<typeof import('@/lib/api')>()), call: api }));
vi.mock('@/stores/session', () => ({ useUser: () => session }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));

const first = {
  id: 'a',
  name: '甲.jpg',
  folder: 'lib',
  mediaType: 'image',
  thumbVersion: 2,
  favorite: false,
} as MediaItem;
const target = { ...first, id: 'target', name: '目标.jpg' };
const root = { path: 'lib', name: '照片库', mediaCount: 100, childCount: 0, favorite: false, cover: first };
const page = (props: LibraryProps) => (
  <QueryClientProvider client={queryClient}>
    <Library {...props} />
  </QueryClientProvider>
);
const props = (): LibraryProps => ({
  saved: [],
  returnLabel: '返回畅游',
  onSearch: vi.fn(),
  onClose: vi.fn(),
  onView: vi.fn(),
  onLocate: vi.fn(),
  onStash: vi.fn(),
  onRoam: vi.fn(),
  onPathChange: vi.fn(),
});
const click = (label: string) => fireEvent.click(screen.getByLabelText(label));

beforeEach(() => {
  queryClient.clear();
  api.mockReset();
  session.allowedPaths = null;
  session.id = 'u';
  session.role = 'user';
  api.mockImplementation(async (endpoint, opts) => {
    switch (endpoint) {
      case 'listTrash':
        return { items: [], total: 0, nextCursor: null };
      case 'folderTree':
        return { nodes: session.allowedPaths ? [] : [root] };
      case 'folders':
        return opts.query.path
          ? { path: root.path, breadcrumbs: [root], folders: [], directMediaCount: 100 }
          : { path: '', breadcrumbs: [], folders: session.allowedPaths ? [] : [root], directMediaCount: 0 };
      case 'favoriteFolders':
        return {folders:[]};
      case 'listAlbums':
        return { albums: [] };
      case 'listMedia':
        return { items: [first], nextCursor: 'next', total: null };
      case 'mediaDetail':
        return target;
      case 'createAlbum':
        return { id: 'created', name: opts.body.name };
      case 'addAlbumItems':
      case 'setFavorite':
        return { updated: opts.body.ids.length };
      case 'createDownload':
        return { url: '/download', fileName: '媒体.zip' };
      case 'editorCapabilities':
        return { write: { available: true }, models: [{ id: 'slbr', available: true, features: ['detect'] }] };
      default:
        throw new Error(endpoint);
    }
  });
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.restoreAllMocks();
});

it('从媒体库根进入，批选漫游仅带选中项，按 Esc 取消多选，退回根后可以前进', async () => {
  const p = props();
  render(page(p));
  fireEvent.click(await screen.findByLabelText('打开文件夹 照片库'));
  await screen.findByLabelText(first.name);
  expect(p.onPathChange).toHaveBeenCalledWith('lib');
  expect(screen.queryByLabelText('修复图片')).toBeNull();
  expect(api).not.toHaveBeenCalledWith('editorCapabilities', expect.anything());
  click('批量选择');
  click(first.name);
  click('漫游当前范围');
  expect(p.onRoam).toHaveBeenCalledWith({ label: '已选项目', items: [first], total: 1 });
  fireEvent.keyDown(screen.getByLabelText('结束选择'), { key: 'Escape' });
  expect(p.onClose).not.toHaveBeenCalled();
  click('漫游当前范围');
  expect(p.onRoam).toHaveBeenLastCalledWith(
    expect.objectContaining({
      query: expect.objectContaining({ scope: 'folder', folder: 'lib' }),
      nextCursor: 'next',
    }),
  );
  click('后退');
  expect(p.onPathChange).toHaveBeenLastCalledWith('');
  click('前进');
  await screen.findByLabelText(first.name);
});

it('外部深页定位只读取详情与第一页，查看器和暂存使用同一媒体', async () => {
  const p = props();
  const { rerender } = render(page(p));
  await screen.findByLabelText('打开文件夹 照片库');
  rerender(page({ ...p, target }));
  await screen.findByLabelText(target.name);
  click('打开查看器');
  expect(p.onView).toHaveBeenCalledWith(expect.objectContaining({ items: [target, first] }), 0, false);
  expect(api.mock.calls.filter(([name]) => name === 'listMedia')).toHaveLength(1);
  click('切换列表');
  expect(screen.getByLabelText('切换网格')).toBeTruthy();
  click('暂存当前项');
  expect(p.onStash).toHaveBeenCalledWith(target);
});

it('访问范围改变时清除目录导航、置顶展示和不可见暂存', async () => {
  const p = { ...props(), saved: [first] };
  const { rerender } = render(page(p));
  fireEvent.click(await screen.findByLabelText('打开文件夹 照片库'));
  await screen.findByLabelText(first.name);
  click('置顶文件夹');
  expect(screen.getByText('置顶位置')).toBeTruthy();
  session.allowedPaths = [];
  rerender(page(p));
  await waitFor(() => expect(screen.getByText('暂无可浏览的媒体库')).toBeTruthy());
  expect(screen.queryByText('置顶位置')).toBeNull();
  expect(screen.queryByText(root.name)).toBeNull();
  fireEvent.click(screen.getByText('暂存'));
  expect(screen.queryByLabelText(first.name)).toBeNull();
});

it('批选收藏、打包和创建相册使用同一组选中编号', async () => {
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  render(page({ ...props(), target }));
  await screen.findByLabelText(target.name);
  click('批量选择');
  click(target.name);
  click('选择本页');
  click('批量收藏');
  await waitFor(() => expect(api).toHaveBeenCalledWith('setFavorite', { body: { ids: ['target', 'a'], favorite: true } }));
  await screen.findByLabelText('批量取消收藏');
  await waitFor(() => expect((screen.getByLabelText('打包下载') as HTMLButtonElement).disabled).toBe(false));
  click('打包下载');
  await waitFor(() => expect(download).toHaveBeenCalledOnce());
  expect(api).toHaveBeenCalledWith('createDownload', { body: { ids: ['target', 'a'] } });
  await waitFor(() => expect((screen.getByLabelText('批量加入相册') as HTMLButtonElement).disabled).toBe(false));
  click('批量加入相册');
  fireEvent.change(await screen.findByLabelText('新相册名称'), { target: { value: '归档' } });
  click('创建相册');
  await waitFor(() =>
    expect(api).toHaveBeenCalledWith('createAlbum', {
      body: { ids: ['target', 'a'], name: '归档', kind: 'manual' },
    }),
  );
  await screen.findByLabelText('批量选择');
});

it('有可用模型且图片带源版本时才分发修复请求', async () => {
  session.role = 'admin';
  const photo = { ...first, source: { generation: 2, size: 22, modifiedAt: 444 } };
  const p = { ...props(), saved: [photo] };
  render(page(p));
  fireEvent.click(screen.getByText('暂存'));
  fireEvent.click(await screen.findByLabelText('修复图片'));
  expect(p.onView).toHaveBeenCalledWith({ items: [photo], label: '暂存', total: 1 }, 0, true);
});
it('没有直读媒体时不会擅自播放子文件夹', async () => {
  const p = props();
  const previous = api.getMockImplementation()!;
  api.mockImplementation(async (name, opts) => {
    if (name === 'folders' && opts.query.path)
      return {
        path: 'lib',
        breadcrumbs: [root],
        folders: [{ ...root, path: 'lib/a', name: '子目录' }],
        directMediaCount: 0,
      };
    if (name === 'listMedia' && !opts.query.recursive) return { items: [], nextCursor: null, total: 0 };
    return previous(name, opts);
  });
  render(page({ ...p, initialPath: 'lib' }));
  await screen.findByLabelText('打开文件夹 子目录');
  await waitFor(() => expect(api.mock.calls.some(([name]) => name === 'listMedia')).toBe(true));
  click('漫游当前范围');
  expect(api.mock.calls.some(([name, opts]) => name === 'listMedia' && opts.query.recursive)).toBe(false);
  expect(p.onRoam).not.toHaveBeenCalled();
});

it('封面直达收藏和相册时加载对应范围，返回交还上层，不枚举根目录', async () => {
  const p={ ...props(),returnLabel:'返回封面' };
  const {rerender}=render(page({...p,initialPlace:{kind:'favorites'}}));
  await screen.findByRole('heading',{name:'我的收藏'});
  await waitFor(()=>expect(api.mock.calls.some(([n,o])=>n==='listMedia'&&o.query.scope==='favorites')).toBe(true));
  rerender(page({...p,initialPlace:{kind:'albums'}}));
  await screen.findByLabelText('新建相册');
  expect(api.mock.calls.some(([n])=>n==='folders')).toBe(false);
  click('返回封面');
  expect(p.onClose).toHaveBeenCalledOnce();
});

it('切换类型会清除选中项，筛选结果和后续漫游都使用当前类型', async () => {
  const p = props();
  const main = api.getMockImplementation()!;
  const video = { ...first, id: 'v1', mediaType: 'video', name: '海面.mp4' };
  api.mockImplementation((op, opts) => op === 'listMedia' && opts.query.types?.[0] === 'video'
    ? Promise.resolve({ items: [video], total: 1, nextCursor: null }) : main(op, opts));
  render(page({ ...p, initialPath: 'lib' }));
  await screen.findByLabelText(first.name);
  click('批量选择'); click(first.name);
  fireEvent.click(screen.getByRole('button', { name: '视频' }));
  await screen.findByLabelText(video.name);
  expect(screen.queryByLabelText('结束选择')).toBeNull();
  expect(screen.queryByLabelText('回收站')).toBeNull();
  expect(screen.queryByLabelText('移入回收站')).toBeNull();
  click('漫游当前范围');
  expect(p.onRoam).toHaveBeenCalledWith(expect.objectContaining({
    items: [video], total: 1, query: expect.objectContaining({ types: ['video'] }),
  }));
});

it('管理员再次确认后才移入，撤销只传本批已成功的回收编号', async () => {
  session.role = 'admin';
  const main = api.getMockImplementation()!;
  const sample = { ...first, source: { size: 15, modifiedAt: 100, generation: 2 } };
  let removed = false;
  let id = '';
  api.mockImplementation(async (op, opts) => {
    if (op === 'listMedia') return { items: removed ? [] : [sample], total: removed ? 0 : 1, nextCursor: null };
    if (op === 'listTrash') return { items: [], total: removed ? 1 : 0, nextCursor: null };
    if (op === 'trashMedia') {
      id = opts.body.items[0].operationId;
      removed = true;
      return { items: [{ id, mediaId: sample.id, status: 'trashed' }] };
    }
    if (op === 'restoreTrash') {
      removed = false;
      return { items: [{ id, mediaId: sample.id, status: 'restored' }] };
    }
    return main(op, opts);
  });
  render(page({ ...props(), initialPath: 'lib' }));
  await screen.findByLabelText(first.name);
  click('批量选择'); click(first.name);
  fireEvent.click(screen.getByLabelText('批量操作').querySelector('.warm')!);
  fireEvent.click(await screen.findByRole('button', { name: '取消' }));
  expect(removed).toBe(false);
  await waitFor(() => expect(screen.queryByRole('button', { name: '取消' })).toBeNull());
  fireEvent.click(screen.getByLabelText('批量操作').querySelector('.warm')!);
  fireEvent.click(await screen.findByRole('button', { name: '移入回收站' }));
  fireEvent.click(await screen.findByRole('button', { name: '撤销' }));
  await waitFor(() => expect(api).toHaveBeenCalledWith('restoreTrash', { body: { ids: [id] } }));
  expect(api).toHaveBeenCalledWith('trashMedia', { body: { confirm: true, items: [
    { mediaId: sample.id, source: sample.source, operationId: id },
  ] } });
  expect(removed).toBe(false);
  expect(api).not.toHaveBeenCalledWith('deleteMedia', expect.anything());
});
