import { expect, it } from 'vitest';
import {
  clearCenter,
  cellAddress,
  project,
  hit,
  spring,
  windowPosition,
  zoomAround,
  limitHistory,
  type Camera,
} from './geometry';

const camera: Camera = { x: 0, y: 0, scale: 1, depth: 1 };

it('相邻窗口之间无空格且负坐标可逆', () => {
  const keys = new Set<string>();
  for (let y = -12; y < 12; y++)
    for (let x = -18; x < 18; x++) {
      const a = cellAddress(x, y);
      expect(a.slot).toBeGreaterThanOrEqual(0);
      expect(a.slot).toBeLessThan(96);
      keys.add(a.key + ':' + a.slot);
    }
  expect(keys.size).toBe(36 * 24);
  expect(cellAddress(0, 0).slot).toBe(0);
  expect(cellAddress(-7, 0).key).not.toBe(cellAddress(-6, 0).key);
});

it('同一处分组请求可重放且拉远退回密铺', () => {
  expect(windowPosition(0.46, 0, 0)).toBe(0.46);
  expect(windowPosition(0.46, -1, 2)).toBeGreaterThanOrEqual(0);
  expect(windowPosition(0.46, -1, 2)).toBeLessThan(1);
  for (const [w, h] of [
    [1440, 744],
    [390, 606],
    [320, 332],
  ] as const) {
    const c = project(camera, w, h, 0, 0, 0.75);
    expect(hit(c, w / 2, h / 2)).toBe(true);
    expect(c.w / c.h).toBeCloseTo(0.75);
    expect(c.h).toBeLessThan(h);
    const a = project({ ...camera, scale: 0.39 }, w, h, 1, 2, 0.75);
    const b = project({ ...camera, scale: 0.39, depth: 0 }, w, h, 1, 2, 0.75);
    expect(a).toEqual(b);
  }
});
it('缩放后保持指针下目标，历史有界且保留最近操作', () => {
  const before = project(camera, 1440, 744, 1, 0, 1.5);
  const at = { x: before.x + before.w / 2, y: before.y + before.h / 2 };
  const next = zoomAround(camera, 1440, 744, 1.28, at, { x: 1, y: 0, ratio: 1.5, fx: 0.5, fy: 0.5 });
  expect(hit(project(next, 1440, 744, 1, 0, 1.5), at.x, at.y)).toBe(true);
  const items: number[] = [];
  for (let i = 0; i < 100; i++) limitHistory(items, i);
  expect(items.length).toBe(60);
  expect(items[0]).toBe(40);
  expect(spring(-2)).toBe(0);
  expect(spring(1.1)).toBe(1);
});
it('混合长宽比时相邻照片留出间隔，主照片保持原位', () => {
  const prints = Array.from({ length: 35 }, (_, i) =>
    project(camera, 1440, 744, (i % 7) - 3, Math.floor(i / 7) - 2, i === 17 ? 0.75 : i % 3 === 0 ? 1.75 : 1),
  ).sort((a, b) => a.order - b.order);
  const center = { ...prints.at(-1)! };
  clearCenter(prints, 1440);
  expect(prints.at(-1)).toEqual(center);
  for (const [i, p] of prints.entries())
    for (const q of prints.slice(i + 1)) {
      const x = Math.min(p.x + p.w, q.x + q.w) - Math.max(p.x, q.x);
      const y = Math.min(p.y + p.h, q.y + q.h) - Math.max(p.y, q.y);
      expect(Math.min(x, y)).toBeLessThanOrEqual(-3);
    }
});
