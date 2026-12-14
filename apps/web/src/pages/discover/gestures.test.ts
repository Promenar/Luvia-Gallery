import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FieldGestures } from './gestures';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function setup() {
  let scale = 1;
  const controls = {
    enabled: vi.fn(() => true),
    bounds: () => ({ left: 10, top: 80, width: 900, height: 600 }),
    scale: () => scale,
    pan: vi.fn(),
    zoom: vi.fn((value: number) => {
      scale = value;
    }),
    settle: vi.fn(),
  };
  const gestures = new FieldGestures(controls);
  function send(event: Event) {
    gestures.input(event);
    return event.defaultPrevented;
  }
  function wheel(deltaX: number, deltaY: number, options: WheelEventInit = {}, ticks = 0) {
    const event = new WheelEvent('wheel', { cancelable: true, clientX: 170, clientY: 410, deltaX, deltaY, ...options });
    Object.defineProperty(event, 'wheelDeltaY', { value: ticks * 120 });
    return send(event);
  }
  function safari(type: string, scale: number, clientX?: number, clientY?: number) {
    return send(Object.assign(new Event(type, { cancelable: true }), { scale, clientX, clientY }));
  }
  return { ...controls, wheel, safari, gestures };
}

it('横纵斜滑和惯性逐帧保留位移，连续平移只记录一个起点，安静后才吸附', () => {
  const { wheel, pan, zoom, settle } = setup();
  expect(wheel(5.5, 0)).toBe(true);
  vi.advanceTimersByTime(100);
  wheel(-2, 13.25);
  vi.advanceTimersByTime(100);
  wheel(0, 100, {}, 1);
  expect(pan.mock.calls).toEqual([
    [5.5, 0, true],
    [-2, 13.25, false],
    [0, 100, false],
  ]);
  expect(zoom).not.toHaveBeenCalled();
  vi.advanceTimersByTime(164);
  expect(settle).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(settle).toHaveBeenCalledTimes(1);
  wheel(0, -22);
  expect(pan).toHaveBeenLastCalledWith(0, -22, true);
});

it('整格滚轮、行滚轮和页滚轮以画布内的指针为锚点，缩放单步限幅', () => {
  const { wheel, zoom, pan, scale } = setup();
  wheel(0, -100, {}, 1);
  expect(zoom).toHaveBeenCalledWith(Math.exp(0.2), { x: 160, y: 330 });
  wheel(0, 3, { deltaMode: 1 });
  expect(scale()).toBeCloseTo(Math.exp(0.2 - 0.108));
  wheel(0, 1, { deltaMode: 2 });
  expect(scale()).toBeCloseTo(Math.exp(0.2 - 0.108 - 0.28));
  expect(pan).not.toHaveBeenCalled();
});

it('没有刻度信息的像素流保持平移，结束后独立滚轮可以立即缩放', () => {
  const { pan, wheel, zoom, settle } = setup();
  wheel(0, 0);
  wheel(0, 100);
  expect(pan.mock.calls).toEqual([[0, 100, true]]);
  vi.advanceTimersByTime(165);
  wheel(0, 320 / 3, {}, 2);
  expect(zoom).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(165);
  expect(settle).toHaveBeenCalledTimes(1);
});

it('捏合打断平移吸附，Safari 按起始倍率和锚点缩放并过滤重复的 ctrl 滚轮', () => {
  const { wheel, safari, zoom, settle, scale } = setup();
  wheel(0, -12);
  wheel(0, -21, { ctrlKey: true });
  const initial = scale();
  expect(initial).toBeCloseTo(Math.exp(0.189));
  expect(safari('gesturestart', 1, 120, 190)).toBe(true);
  expect(safari('gesturechange', 1.1)).toBe(true);
  expect(wheel(0, -19, { ctrlKey: true })).toBe(true);
  safari('gesturechange', 1.2, 40, 75);
  expect(zoom).toHaveBeenLastCalledWith(initial * 1.2, { x: 110, y: 110 });
  expect(safari('gestureend', 1.2)).toBe(true);
  wheel(0, -19, { ctrlKey: true });
  expect(zoom).toHaveBeenCalledTimes(3);
  vi.advanceTimersByTime(165);
  expect(settle).not.toHaveBeenCalled();
  wheel(0, -19, { ctrlKey: true });
  expect(scale()).toBeCloseTo(initial * 1.2 * Math.exp(0.171));
});

it('Safari 缺失坐标或越界时采用画布中心，忽略无效倍率和取消后的尾帧', () => {
  const { safari, zoom, gestures } = setup();
  safari('gesturestart', 1, -1);
  safari('gesturechange', 0);
  safari('gesturechange', NaN);
  safari('gesturechange', 1.25);
  expect(zoom).toHaveBeenCalledWith(1.25, { x: 450, y: 300 });
  gestures.cancel();
  expect(safari('gesturechange', 1.5)).toBe(false);
  expect(zoom).toHaveBeenCalledTimes(1);
});

it('暂停期间不截获页面事件，取消时清除待吸附任务和手势状态', () => {
  const { gestures, enabled, wheel, safari, pan, settle } = setup();
  wheel(20, 0);
  gestures.cancel();
  enabled.mockReturnValue(false);
  expect(wheel(0, 8)).toBe(false);
  expect(safari('gesturestart', 1)).toBe(false);
  enabled.mockReturnValue(true);
  vi.advanceTimersByTime(200);
  expect(settle).not.toHaveBeenCalled();
  wheel(0, 8);
  expect(pan).toHaveBeenLastCalledWith(0, 8, true);
  enabled.mockReturnValue(false);
  vi.advanceTimersByTime(200);
  expect(settle).not.toHaveBeenCalled();
});
