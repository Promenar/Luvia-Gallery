/** 整数格是稳定的位置地址。视角、景深和密度只改变投影，便于返回同一张。 */
export interface Point {
  x: number;
  y: number;
}
export interface Camera extends Point {
  scale: number;
  depth: number;
}
export interface Print extends Point {
  w: number;
  h: number;
  level: number;
  depth: number;
  distance: number;
  fade: number;
  order: number;
}
export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
export const mix = (a: number, b: number, u: number) => a + (b - a) * u;
export const spring = (u: number) => {
  const k = clamp(u, 0, 1);
  return k * k * (3 - 2 * k);
};
export function hash(n: number) {
  n = Math.imul(n ^ (n >>> 16), 0x7feb352d);
  n = Math.imul(n ^ (n >>> 15), 0x846ca68b);
  return (n ^ (n >>> 16)) >>> 0;
}
export function limitHistory<T>(list: T[], item: T) {
  if (list.length >= 60) list.shift();
  list.push(item);
}
export const windowSize = 96;
// 每个窗口先填中心，偏小或稀疏的库也能直接点中首项。
export const slots = Array.from({ length: windowSize }, (_, i) => ({ x: (i % 12) - 6, y: Math.floor(i / 12) - 4 })).sort(
  (a, b) => a.x * a.x + a.y * a.y - b.x * b.x - b.y * b.y,
);
const indices = new Uint8Array(windowSize);
slots.forEach(({ x, y }, i) => {
  indices[(y + 4) * 12 + x + 6] = i;
});
export function cellAddress(x: number, y: number) {
  const col = Math.floor((x + 6) / 12),
    row = Math.floor((y + 4) / 8);
  return { col, row, key: col + ',' + row, slot: indices[(y - row * 8 + 4) * 12 + x - col * 12 + 6]! };
}
export function windowPosition(position: number, col: number, row: number) {
  if (!col && !row) return position;
  const x = position + row * 0.009831 + col * 0.000173;
  return x - Math.floor(x);
}
export function metrics(c: Camera, w: number, h: number) {
  const mobile = w / h < 1.06;
  let base = Math.max(w < 680 ? 112 : 138, Math.min(w < 680 ? 170 : 272, w / (w < 680 ? 3.13 : 7.55)));
  if (w >= 900 && h > 475 && h / w < 0.51) base = Math.min(base, h * 0.254);
  const size = base * c.scale;
  const dx = Math.max(85, Math.min(w * (mobile ? 0.406 : 0.182), h * 0.386)) * c.scale;
  const dy = Math.max(85, Math.min(h * (mobile ? 0.263 : 0.309), w * 0.472)) * c.scale;
  const amount = spring((c.scale - 0.43) / 0.53) * c.depth;
  return { mobile, size, amount, dx, dy, sx: mix(size, dx, amount), sy: mix(size, dy, amount) };
}
export function project(
  c: Camera,
  w: number,
  h: number,
  col: number,
  row: number,
  ratio: number,
  parallax: Point = { x: 0, y: 0 },
): Print {
  const { mobile, size, amount, dx: sx, dy: sy } = metrics(c, w, h);
  const dx = col - c.x,
    dy = row - c.y;
  const d = Math.hypot(dx, dy * 1.28),
    center = Math.exp(-d * d * 2.48),
    near = Math.exp(-d * d * 0.38);
  const seed = hash(Math.imul(col, 73133) + Math.imul(row, 9613) + 2701),
    a = (seed % 100) / 99,
    b = ((seed >>> 12) % 100) / 99,
    k = ((seed >>> 21) % 100) / 99;
  const edge = 1 - center;
  const parX = (0.857 + 0.143 * Math.exp(-0.55 * (dx * dx - 1))) * dx;
  const parY = (0.9 + 0.1 * Math.exp(-0.6 * (dy * dy - 1))) * dy;
  let x =
    w * 0.5 + sx * (parX + edge * ((a - 0.5) * 0.155 + Math.sin(1.51 * dy) * 0.081)) + parallax.x * edge * (0.52 + k) * 12;
  let y =
    h * 0.465 + sy * (parY + edge * ((b - 0.5) * 0.29 - 0.12 * Math.sin(dx * 1.8))) + parallax.y * edge * (0.52 + k) * 9;
  const f = clamp(1.15 - 0.14 * d, 0.65, 1);
  const side = (mobile ? 0.565 + 0.127 * k + 0.036 * near : 0.619 + 0.152 * k + 0.036 * near) * f;
  const heroW = Math.min(w * (mobile ? 0.48 : 0.238), h * 0.535 * ratio) * c.scale;
  const depthW = mix(Math.min(sx * side, sy * side * 1.22 * ratio), heroW, center);
  const spread = spring((d - 0.4) * 2.5),
    cw = 1 - spring((Math.abs(dx) - 0.14) / 0.73),
    rw = 1 - spring((Math.abs(dy) - 0.1) / 0.9);
  x += Math.sign(dx) * spread * rw * w * (mobile ? 0.031 : 0.008);
  y += Math.sign(dy) * spread * (cw * h * (mobile ? 0.021 : 0.014) - (1 - cw) * sy * (dy < 0 ? 0.08 : -0.06));
  const inner = size - clamp(size * 0.026, 2, 7);
  const iw = mix(inner, depthW, amount),
    ih = mix(inner, depthW / ratio, amount);
  return {
    x: mix(w / 2 + dx * size, x, amount) - iw / 2,
    y: mix(h / 2 + dy * size, y, amount) - ih / 2,
    w: iw,
    h: ih,
    level: center,
    depth: amount,
    distance: d,
    fade: mix(1, mix(clamp(0.405 + 0.49 * near + 0.225 * k, 0.39, 0.93), 1, center), amount),
    order: (center * 10 + near + k * 0.35) * amount,
  };
}
export function hit(p: Print, x: number, y: number) {
  return x >= p.x && x < p.x + p.w && y >= p.y && y < p.y + p.h;
}

/** 仅推开会压住中心标题和主体的邻片。 */
export function clearCenter(prints: Print[], width: number) {
  const hero = prints.at(-1);
  if (!hero || !hero.depth) return;
  const amount = spring((hero.level - 0.42) / 0.55) * hero.depth;
  const pad = Math.min(width * 0.028, 19);
  for (const p of prints) {
    if (p === hero) continue;
    const dx = p.x + p.w / 2 - hero.x - hero.w / 2,
      dy = p.y + p.h / 2 - hero.y - hero.h / 2;
    const overlapX = (p.w + hero.w) / 2 + pad - Math.abs(dx);
    const overlapY = (p.h + hero.h) / 2 + pad + (dy > 0 ? 42 : 0) - Math.abs(dy);
    if (overlapX <= 0 || overlapY <= 0) continue;
    const k = spring(0.5 + (overlapY - overlapX) / 38);
    p.x += k * Math.sign(dx) * overlapX * amount;
    p.y += (1 - k) * Math.sign(dy) * overlapY * amount;
  }

  // 近景优先保留位置。只在景深展开后调整相邻照片，平铺不做两两计算。
  if (amount <= 0.01 || prints.length > 90) return;
  const gap = clamp(width * 0.012, 7, 15);
  for (let i = prints.length - 2; i >= 0; i--) {
    const p = prints[i]!;
    for (let j = prints.length - 1; j > i; j--) {
      const q = prints[j]!;
      const dx = p.x + p.w / 2 - q.x - q.w / 2,
        dy = p.y + p.h / 2 - q.y - q.h / 2;
      const ox = (p.w + q.w) / 2 + gap - Math.abs(dx);
      const oy = (p.h + q.h) / 2 + gap - Math.abs(dy);
      if (ox <= 0 || oy <= 0) continue;
      const x = ox < oy;
      const move = (x ? ox : oy) * amount;
      if (x) p.x += Math.sign(dx) * move;
      else p.y += Math.sign(dy) * move;
    }
  }
}
export interface ZoomAnchor extends Point {
  ratio: number;
  fx: number;
  fy: number;
}
export function zoomAround(c: Camera, w: number, h: number, z: number, at: Point, target?: ZoomAnchor): Camera {
  const out = { ...c, scale: z };
  const { sx, sy } = metrics(out, w, h);
  if (!target) {
    const prev = metrics(c, w, h);
    out.x += (at.x - w / 2) * (1 / prev.sx - 1 / sx);
    out.y += (at.y - h / 2) * (1 / prev.sy - 1 / sy);
    return out;
  }
  for (let i = 0; i < 6; i++) {
    const p = project(out, w, h, target.x, target.y, target.ratio);
    out.x += ((p.x + p.w * target.fx - at.x) / sx) * 0.78;
    out.y += ((p.y + p.h * target.fy - at.y) / sy) * 0.78;
  }
  return out;
}
