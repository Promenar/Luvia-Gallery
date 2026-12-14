import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mediaUrls, type MediaItem } from '@luvia/contracts';
import { useReducedMotion } from '@/theme/useReducedMotion';
import { Cover } from './Cover';

vi.mock('@/theme/useReducedMotion', () => ({ useReducedMotion: vi.fn(() => false) }));

function media(id: string): MediaItem {
  return {
    id, name: id, mediaType: 'image', folder: '库/甲', mime: 'image/jpeg', size: 1,
    width: 800, height: 500, durationSec: null, takenAt: '2020-11-11T00:00:00Z', takenAtSource: 'metadata', modifiedAt: 0,
    favorite: false, thumbhash: null, thumbVersion: 1, hasLocation: false, playability: null, hasPreview: false,
  };
}

const groups = [
  { title: '风过潮汐', scene: 0, items: [media('主图'), media('左图'), media('右图')] },
  { title: '霓虹雨季', scene: 1, items: [media('夜景')] },
  { title: '极光之下', scene: 2, items: [media('山'), media('湖')] },
];
const props = () => ({
  open: true, active: true, resume: false, groups, index: 0, status: 'ready' as const,
  onRetry: vi.fn(), onChange: vi.fn(), onEnter: vi.fn(), onDismiss: vi.fn(),
  onView: vi.fn(), onPlay: vi.fn(), onOpen: vi.fn(),
});
const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(useReducedMotion).mockReturnValue(false);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('首帧只加载选中背景，三联图按左、主、右映射，选片条只请求小图', () => {
  const p = props();
  const { container, rerender } = render(<Cover {...p} />);
  const video = container.querySelector('video')!;
  expect(video.getAttribute('poster')).toBe('/home/scene-0.jpg');
  expect(video.hasAttribute('src')).toBe(false);
  tick(260);
  expect(video.getAttribute('src')).toBe('/home/scene-0.mp4');
  expect(video.muted && video.loop && video.playsInline).toBe(true);
  const rack = container.querySelector('#triptych')!;
  expect([...rack.querySelectorAll('img')].map(img => img.getAttribute('src'))).toEqual([
    mediaUrls.thumb('左图', 's', 1), mediaUrls.thumb('主图', 'm', 1), mediaUrls.thumb('右图', 's', 1),
  ]);
  expect([...container.querySelectorAll('#contact img')].every(img => img.getAttribute('src')!.includes('size=s'))).toBe(true);
  rack.querySelectorAll('button').forEach(button => fireEvent.click(button));
  expect(p.onView.mock.calls).toEqual([[1], [0], [2]]);
  click('上一组');
  click('切换到霓虹雨季');
  expect(p.onChange.mock.calls).toEqual([[2, false], [1, false]]);
  rerender(<Cover {...p} index={1} resume />);
  expect(rack.querySelectorAll('button')).toHaveLength(1);
  click('继续畅游');
  expect(p.onEnter.mock.calls).toEqual([[]]);
  click('相册');
  expect(p.onOpen).toHaveBeenCalledWith('albums');
});

it('连切只解码停留片，过渡后释放旧片，遮挡、关闭和手动暂停停止换组', () => {
  const p = props();
  const { container, rerender } = render(<Cover {...p} />);
  tick(120);
  const first = container.querySelector('video')!;
  rerender(<Cover {...p} index={1} />);
  tick(40);
  rerender(<Cover {...p} index={2} />);
  expect(first.hasAttribute('src')).toBe(false);
  expect(container.querySelectorAll('video')).toHaveLength(2);
  tick(920);
  expect(container.querySelectorAll('video')).toHaveLength(1);
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(2);
  const current = container.querySelector('video')!;
  expect(current.getAttribute('src')).toBe('/home/scene-2.mp4');
  rerender(<Cover {...p} index={2} active={false} />);
  tick(15000);
  fireEvent.keyDown(window, { key: 'r' });
  expect(p.onPlay).not.toHaveBeenCalled();
  expect(p.onChange).not.toHaveBeenCalled();
  rerender(<Cover {...p} index={2} />);
  tick(13901);
  expect(p.onChange.mock.calls).toEqual([[0, true]]);
  click('暂停背景与自动换组');
  tick(15000);
  expect(p.onChange).toHaveBeenCalledTimes(1);
  rerender(<Cover {...p} index={2} open={false} active={false} />);
  tick(400);
  expect(current.hasAttribute('src')).toBe(false);
  expect(container.querySelector('video, img')).toBeNull();
});

it('关闭后的滚轮尾部只沿原封面目标移交，叠层期间不接管输入', () => {
  const p = props();
  const { rerender } = render(<Cover {...p} />);
  const root = screen.getByLabelText('选集封面');
  const wheel = () => new WheelEvent('wheel', { deltaX: 12, deltaY: 31, cancelable: true });
  const first = wheel(), last = wheel();
  fireEvent(root, first);
  rerender(<Cover {...p} open={false} active={false} />);
  fireEvent(root, last);
  fireEvent(window, wheel());
  rerender(<Cover {...p} active={false} />);
  fireEvent(root, wheel());
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(p.onEnter.mock.calls).toEqual([[first], [last]]);
  expect(p.onDismiss).not.toHaveBeenCalled();
  rerender(<Cover {...p} />);
  const start = new Event('gesturestart'), move = new Event('gesturechange'), end = new Event('gestureend');
  fireEvent(root, start);
  rerender(<Cover {...p} open={false} active={false} />);
  for (const event of [move, end, new Event('gesturechange')]) fireEvent(root, event);
  expect(p.onEnter.mock.calls.slice(2)).toEqual([[start], [move], [end]]);
});

it('触屏横扫换组并抑制误点，上扫直接进入，取消及短触不切换', () => {
  const p = props();
  const { container } = render(<Cover {...p} />);
  const button = container.querySelector('#triptych button')!;
  const touch = (type: string, clientX: number, clientY: number) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    fireEvent(button, Object.assign(e, { pointerType: 'touch', pointerId: 2, isPrimary: true, clientX, clientY }));
  };
  touch('pointerdown', 120, 180);
  touch('pointerup', 36, 162);
  expect(p.onChange.mock.calls).toEqual([[1, false]]);
  fireEvent.click(button, { detail: 1 });
  expect(p.onView).not.toHaveBeenCalled();
  touch('pointerdown', 120, 180);
  touch('pointercancel', 105, 170);
  touch('pointerup', 20, 20);
  touch('pointerdown', 120, 180);
  touch('pointerup', 94, 151);
  expect(p.onEnter).not.toHaveBeenCalled();
  expect(p.onChange).toHaveBeenCalledTimes(1);
  touch('pointerdown', 120, 180);
  touch('pointerup', 100, 90);
  expect(p.onEnter.mock.calls).toEqual([[]]);
});

it('重新可见才恢复播放，返回时焦点回到原按钮，手动暂停跨叠层保留', () => {
  const p = props();
  const { container, rerender } = render(<Cover {...p} />);
  const hidden = vi.spyOn(document, 'hidden', 'get');
  const link = screen.getByLabelText('相册');
  link.focus();
  rerender(<Cover {...p} active={false} />);
  link.blur();
  hidden.mockReturnValue(true);
  fireEvent(document, new Event('visibilitychange'));
  rerender(<Cover {...p} />);
  expect(document.activeElement).toBe(link);
  tick(15000);
  expect(p.onChange).not.toHaveBeenCalled();
  expect(container.querySelector('video')!.hasAttribute('src')).toBe(false);
  hidden.mockReturnValue(false);
  fireEvent(document, new Event('visibilitychange'));
  tick(120);
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
  click('暂停背景与自动换组');
  rerender(<Cover {...p} active={false} />);
  rerender(<Cover {...p} />);
  tick(15000);
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
});

it('减少动态时静止，仍可手动操作，读取失败和空库均保留入口', () => {
  vi.mocked(useReducedMotion).mockReturnValue(true);
  const p = props();
  const { container, rerender } = render(<Cover {...p} />);
  tick(16000);
  expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  expect(p.onChange).not.toHaveBeenCalled();
  fireEvent.keyDown(window, { key: 'ArrowLeft' });
  fireEvent.keyDown(window, { key: 'r' });
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(p.onChange).toHaveBeenCalledWith(2, false);
  expect(p.onPlay).toHaveBeenCalledTimes(1);
  expect(p.onDismiss).toHaveBeenCalledTimes(1);
  click('播放背景与自动换组');
  tick(16000);
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
  expect(p.onChange).toHaveBeenCalledTimes(1);
  for (const status of ['loading', 'error', 'empty'] as const) {
    rerender(<Cover {...p} groups={[]} status={status} />);
    if (status !== 'loading') click('重试');
    click('文件夹');
    expect(container.querySelector('video, img')).toBeNull();
  }
  expect(p.onRetry).toHaveBeenCalledTimes(2);
  expect(p.onOpen).toHaveBeenCalledTimes(3);
});
