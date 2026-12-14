import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mediaUrls, type MediaItem } from '@luvia/contracts';
import type { ViewerScope } from '@/stores/viewer';
import { call } from '@/lib/api';
import { Roam } from './Roam';
import { useDeck } from './useDeck';

vi.mock('@/theme/useReducedMotion', () => ({ useReducedMotion: () => true }));
vi.mock('@/lib/api', () => ({ call: vi.fn() }));

function media(id: string, mediaType: MediaItem['mediaType'] = 'image'): MediaItem {
  return {
    id, mediaType, name: id, mime: 'application/octet-stream', folder: '库/甲', size: 1,
    width: 800, height: 500, durationSec: mediaType === 'image' ? null : 24,
    takenAt: '2020-11-11T00:00:00Z', takenAtSource: 'metadata', modifiedAt: 0,
    favorite: false, thumbhash: null, thumbVersion: 1, hasLocation: false,
    playability: mediaType === 'video' ? 'direct' : null, hasPreview: mediaType === 'video',
  };
}

const a = media('甲'), b = media('乙'), c = media('丙'), v = media('视频一', 'video'), w = media('视频二', 'video');
const props = (items: MediaItem[]) => ({
  scope: { label: '勾选', items }, saved: [], suspended: false, onClose: vi.fn(), onMore: vi.fn(),
  onStash: vi.fn(), onLocate: vi.fn(), onReveal: vi.fn(),
});
const click = (label: string) => fireEvent.click(screen.getByLabelText(label));
const key = (value: string) => fireEvent.keyDown(window, { key: value });

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.clearAllMocks(); });

describe('漫游接管与播放', () => {
  it('细看、暂存、目录往返与 Esc 分层退出，恢复时保持暂停', () => {
    const p = props([a, b, c, v]);
    const { rerender } = render(<Roam {...p} />);
    click('下一幕');
    click('暂停并细看乙');
    key('f');
    expect(p.onStash).toHaveBeenCalledWith(b);
    click('在文件夹中显示');
    expect(p.onReveal).toHaveBeenCalledWith(b);
    rerender(<Roam {...p} suspended />);
    key('ArrowRight');
    key('Escape');
    rerender(<Roam {...p} />);
    expect(screen.getByText('细看 · 已暂停')).toBeTruthy();
    expect(screen.getByText('002')).toBeTruthy();
    expect(screen.getByLabelText('继续播放')).toBeTruthy();
    key('Escape');
    expect(p.onClose).not.toHaveBeenCalled();
    expect(screen.getByText('同套三联')).toBeTruthy();
    click('结束漫游，定位到当前项目');
    expect(p.onLocate).toHaveBeenCalledWith(b);
    key('Escape');
    expect(p.onClose).toHaveBeenCalledTimes(1);
  });

  it('沿用跨幕播放元素，单条原声，停播后清理全部媒体源', async () => {
    const p = props([a, b, c, v, w]);
    const more = vi.fn(async (): Promise<MediaItem[]> => []);
    const { container, unmount } = render(<Roam {...p} getMore={more} />);
    await waitFor(() => expect(more).toHaveBeenCalled());
    key('ArrowRight');
    key('ArrowRight');
    const first = container.querySelector('video')!;
    expect(first.getAttribute('src')).toBe(mediaUrls.preview(v.id));
    key('ArrowRight');
    const videos = [...container.querySelectorAll('video')];
    expect(videos).toHaveLength(2);
    expect(videos[0]).toBe(first);
    expect(videos.every(x => x.muted)).toBe(true);
    key('m');
    expect(videos.filter(x => !x.muted)).toHaveLength(1);
    expect(first.getAttribute('src')).toBe(mediaUrls.original(v.id));
    key(' ');
    click('切换到单片播放');
    expect(videos[1]!.hasAttribute('src')).toBe(false);
    expect((screen.getByLabelText('上一幕') as HTMLButtonElement).disabled).toBe(true);
    click('切换节奏，当前自然');
    expect(first.playbackRate).toBeCloseTo(1.45);
    unmount();
    expect(first.hasAttribute('src')).toBe(false);
  });

  it('失败时保留封面并继续推进，离开页面后停止', () => {
    vi.useFakeTimers();
    try {
      const { container } = render(<Roam {...props([v, b])} />);
      const film = container.querySelector('video')!;
      fireEvent.error(film);
      expect(screen.getByText('预览不可用')).toBeTruthy();
      expect(container.querySelector('img')).toBeTruthy();
      act(() => vi.advanceTimersByTime(11200));
      expect(screen.getByText('002')).toBeTruthy();
      fireEvent(window, new Event('pagehide'));
      act(() => vi.advanceTimersByTime(12000));
      expect(screen.getByText('002')).toBeTruthy();
      expect(screen.getByLabelText('继续播放')).toBeTruthy();
    } finally { vi.useRealTimers(); }
  });

  it('单项范围循环时不重复合映，音频只挂载一路', () => {
    const { container, rerender } = render(<Roam {...props([a])} />);
    click('下一幕');
    expect(container.querySelectorAll('[data-frame]')).toHaveLength(1);
    rerender(<Roam {...props([media('曲一', 'audio'), media('曲二', 'audio')])} />);
    expect(container.querySelectorAll('audio')).toHaveLength(1);
    expect((screen.getByLabelText('切换到单片播放') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('范围和历史', () => {
  it('沿用服务端范围和排序，下一幕只用该范围候选，保留至多 36 幕', async () => {
    const scope: ViewerScope = { label: '目录', items: [a], nextCursor: '续页',
      query: { scope: 'folder', folder: a.folder, recursive: false, sort: 'name_asc' } };
    vi.mocked(call).mockResolvedValue({ items: [b, c], nextCursor: null, total: 3 });
    const { result } = renderHook(() => useDeck(scope, undefined, false));
    await waitFor(() => expect(result.current.deck.pool).toEqual([b, c]));
    expect(call).toHaveBeenCalledWith('listMedia', {
      signal: expect.any(AbortSignal), query: { ...scope.query, cursor: '续页', limit: 120 },
    });
    act(() => result.current.send({ type: 'next', manual: true }));
    expect(result.current.scene.items).toEqual([a, b, c]);
    const finite = { label: '勾选', items: [a, b, c] };
    const { result: ring } = renderHook(() => useDeck(finite, undefined, false));
    act(() => {
      for (let i = 0; i < 50; i++) ring.current.send({ type: 'next', manual: true });
    });
    expect(ring.current.deck.history).toHaveLength(36);
    const current = ring.current.scene;
    act(() => ring.current.send({ type: 'back' }));
    act(() => ring.current.send({ type: 'next', manual: true }));
    expect(ring.current.scene).toBe(current);
  });

  it('遮挡和退出取消在途请求，迟到的结果不能写入候选', async () => {
    const scope = { label: '全库', items: [a, b] };
    const signals: AbortSignal[] = [];
    let resolve!: (items: MediaItem[]) => void;
    const more = (signal: AbortSignal) => {
      signals.push(signal);
      return new Promise<MediaItem[]>(done => { resolve = done; });
    };
    const { result, rerender, unmount } = renderHook((suspended: boolean) => useDeck(scope, more, suspended),
      { initialProps: false });
    rerender(true);
    expect(signals[0]?.aborted).toBe(true);
    await act(async () => resolve([c]));
    expect(result.current.deck.pool).toEqual([b]);
    rerender(false);
    unmount();
    expect(signals[1]?.aborted).toBe(true);
  });
});
