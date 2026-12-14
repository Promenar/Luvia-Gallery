import type { MediaItem } from '@luvia/contracts';
import { formatDuration } from '@/components/media/Thumb';
import { WindowBank, type WindowQuery, type MediaGroup } from './windows';
import {
  type Point,
  type Camera,
  type Print,
  metrics,
  cellAddress,
  clearCenter,
  clamp,
  hit,
  hash,
  limitHistory,
  mix,
  project,
  spring,
  zoomAround,
} from './geometry';
import { Textures } from './textures';
import { FieldGestures } from './gestures';

type Tile = Print & { col: number; row: number; group: MediaGroup; item: MediaItem };
type RecordPoint = { query: WindowQuery; camera: Camera; pin?: MediaGroup; item?: MediaItem };
type Drag = { start: Point; at: Point; time: number; velocity: Point; moved: boolean; target?: Tile };
const initialCamera = { x: 0, y: 0, scale: 1, depth: 1 };
export const initialQuery: WindowQuery = { type: 'all', seed: 0, position: 0.5, pack: true };
export const seed = () => Math.floor(Math.random() * 2147483648);
export interface FieldStatus {
  query: WindowQuery;
  scale: number;
  depth: boolean;
  back: boolean;
  next: boolean;
  status: WindowBank['status'];
  item?: MediaItem;
  over?: MediaItem;
  flying: boolean;
}
export interface Actions {
  view: (group: MediaGroup, index: number) => void;
  stash: (item: MediaItem) => void;
  more: (item: MediaItem) => void;
  update: (state: FieldStatus) => void;
}
const ratio = (m: MediaItem) => (m.width && m.height ? clamp(m.width / m.height, 0.55, 1.95) : 1);
const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const zero = () => ({ x: 0, y: 0 });

export class FieldEngine {
  private q = { ...initialQuery, seed: seed() };
  private c = { ...initialCamera };
  private tween?: { from: Camera; to: Camera; time: number; duration: number };
  private back: RecordPoint[] = [];
  private next: RecordPoint[] = [];
  private pin?: MediaGroup;
  private tiles: Tile[] = [];
  private frames = new WeakMap<MediaGroup, number>();
  private drag?: Drag;
  private pointers = new Map<number, Point>();
  private lastPinch = 0;
  private press?: number;
  private lift?: RecordPoint;
  private aim?: Point;
  private hover?: Point;
  private look = zero();
  private suspended = true;
  private tick = 0;
  private timer = 0;
  private stillAt = 0;
  private motion = matchMedia('(prefers-reduced-motion: reduce)');
  private bank = new WindowBank(() => this.wake());
  private textures = new Textures(() => this.wake());
  private root: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private light: HTMLCanvasElement;
  private strip: HTMLCanvasElement;
  private label: HTMLDivElement;
  private lastLight?: CanvasImageSource;
  private reveal = false;
  private intro?: number;
  private tip: HTMLDivElement;
  private fade?: Animation;
  private pendingSnap = false;
  private gestures = new FieldGestures({
    enabled: () => !this.suspended && !document.hidden && !this.lift && this.press === undefined && !this.pointers.size,
    bounds: () => this.root.getBoundingClientRect(),
    scale: () => this.c.scale,
    pan: (dx, dy, first) => {
      if (first) this.push(this.state(), true);
      this.pan(dx, dy);
    },
    zoom: (scale, at) => this.zoomAt(scale, at),
    settle: () => {
      if (!this.tween && metrics(this.c, this.width, this.height).amount >= 0.55) {
        this.pendingSnap = true;
      }
      // 平铺不吸附，也需要在惯性结束后确认当前窗口仍有可见内容。
      this.wake();
    },
  });
  private snapshot = '';
  private actions: Actions;
  private width = 0;
  private height = 0;
  private resize = new ResizeObserver(() => this.measure());
  constructor(
    canvas: HTMLCanvasElement,
    light: HTMLCanvasElement,
    strip: HTMLCanvasElement,
    label: HTMLDivElement,
    tip: HTMLDivElement,
    actions: Actions,
  ) {
    this.tip = tip;
    this.root = canvas;
    this.ctx = canvas.getContext('2d')!;
    this.light = light;
    this.strip = strip;
    this.label = label;
    this.actions = actions;
    this.bank.reset(this.q);
    this.resize.observe(canvas);
    this.resize.observe(strip);
  }
  private measure() {
    this.width = this.root.clientWidth;
    this.height = this.root.clientHeight;
    const dpr = Math.min(devicePixelRatio || 1, 2);
    this.root.width = Math.round(this.width * dpr);
    this.root.height = Math.round(this.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.wake();
  }
  pause(value: boolean) {
    this.suspended = value;
    if (value) {
      this.hover = undefined;
      cancelAnimationFrame(this.tick);
      this.tick = 0;
      clearTimeout(this.timer);
      this.stillAt = 0;
      this.cancel();
      this.bank.need([]);
      this.textures.request([]);
    } else {
      // 同一帧可能收到封面转交的捏合，此时 ResizeObserver 尚未回调。
      if (!this.width || !this.height) this.measure();
      this.wake();
    }
  }
  close() {
    this.pause(true);
    this.resize.disconnect();
    this.bank.close();
    this.textures.close();
  }
  private wake() {
    if (!this.tick && !this.suspended) this.tick = requestAnimationFrame((t) => this.draw(t));
  }
  private moving() {
    this.stillAt = performance.now() + 95;
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.wake(), 110);
    this.wake();
  }
  private animate(part: Partial<Camera>, duration = 380) {
    this.tween = {
      from: { ...this.c },
      to: { ...this.c, ...part },
      time: performance.now(),
      duration: this.motion.matches ? 0 : duration,
    };
    this.wake();
  }
  private get focus() {
    return this.tiles.reduce<Tile | undefined>((a, b) => (!a || a.distance > b.distance ? b : a), undefined);
  }
  private find(p?: Point) {
    if (p) for (let i = this.tiles.length - 1; i >= 0; i--) if (hit(this.tiles[i]!, p.x, p.y)) return this.tiles[i];
  }
  private state(): RecordPoint {
    return { query: this.q, camera: { ...this.c }, pin: this.pin, item: this.focus?.item };
  }
  private push(point = this.state(), saveCamera = false) {
    // 首屏窗口在途时也保留滑动起点，后退可直接恢复相机和固定组。
    if (point.item || saveCamera) limitHistory(this.back, point);
    this.next = [];
  }
  history(forward = false) {
    const point = (forward ? this.next : this.back).pop();
    if (!point) return;
    limitHistory(forward ? this.back : this.next, this.state());
    this.restore(point);
  }
  private restore(point: RecordPoint) {
    this.cancel();
    this.tween = undefined;
    this.hover = undefined;
    if (this.q !== point.query) {
      this.reveal = !!this.tiles.length;
      this.q = point.query;
      this.pin = point.pin;
      this.bank.reset(this.q, this.pin);
      this.tiles = [];
    }
    this.c = point.camera;
    this.returnId = point.item?.id;
    this.wake();
  }
  private returnId?: string;
  locate(item: MediaItem, group?: MediaGroup) {
    if (!group?.items.length) {
      this.jump({}, item);
      return;
    }
    this.push();
    this.restore({
      query: { ...initialQuery, seed: seed(), position: Math.random() },
      camera: { ...initialCamera, depth: this.c.depth },
      pin: group,
      item: group.items[0],
    });
    this.reveal = false;
    if (!this.motion.matches) this.intro = -1;
  }
  jump(patch: Partial<WindowQuery> = {}, item?: MediaItem) {
    this.push();
    const query = { ...this.q, seed: seed(), position: Math.random(), ...patch };
    if (item && query.type !== 'all' && query.type !== item.mediaType) query.type = 'all';
    this.restore({
      query,
      camera: { ...this.c, x: 0, y: 0, scale: this.lift?.camera.scale ?? this.c.scale },
      pin: item ? { items: [item] } : undefined,
    });
  }
  togglePack() {
    this.jump({ pack: !this.q.pack, position: this.q.position }, this.focus?.item);
  }
  depth() {
    this.animate({ depth: (this.tween?.to.depth ?? this.c.depth) > 0.5 ? 0 : 1 }, 490);
  }
  resetZoom() {
    this.animate({ scale: 1 });
  }
  zoom(factor: number) {
    const base = this.tween?.to ?? this.c;
    const z = clamp(base.scale * factor, 0.34, 2.2);
    this.animate({ ...base, scale: z }, 190);
  }
  private zoomAt(scale: number, at: Point) {
    const z = clamp(scale, 0.34, 2.2);
    if (z === this.c.scale) return;
    const t = this.find(at);
    const target = t
      ? { x: t.col, y: t.row, ratio: ratio(t.item), fx: (at.x - t.x) / t.w, fy: (at.y - t.y) / t.h }
      : undefined;
    this.c = zoomAround(this.c, this.width, this.height, z, at, target);
    this.moving();
  }
  private pan(dx: number, dy: number) {
    const { sx, sy } = metrics(this.c, this.width, this.height);
    const delta = { x: dx / sx, y: dy / sy };
    this.c.x += delta.x;
    this.c.y += delta.y;
    this.moving();
    return delta;
  }
  private land(tile: Tile, scale = this.c.scale) {
    this.animate({ x: tile.col, y: tile.row, scale }, 405);
  }
  step(x: number, y: number) {
    const t = this.focus;
    if (!t) return;
    const col = t.col + x,
      row = t.row + y;
    if (this.bank.at(col, row)) {
      this.push();
      this.hover = undefined;
      this.animate({ x: col, y: row });
    }
  }
  open(tile = this.find(this.hover) ?? this.focus) {
    if (!tile) return;
    if (tile.group.items.length > 1) {
      this.actions.view(tile.group, tile.group.items.indexOf(tile.item));
      return;
    }
    const items = [...this.tiles].sort((a, b) => a.row - b.row || a.col - b.col).map((t) => t.item);
    this.actions.view({ items }, items.indexOf(tile.item));
  }
  stash() {
    const tile = this.find(this.hover) ?? this.focus;
    if (tile) this.actions.stash(tile.item);
  }
  more(at?: Point) {
    const t = at ? this.find(at) : this.focus;
    if (t) this.actions.more(t.item);
  }
  sequence() {
    const m = this.focus?.item;
    const items = [...this.tiles].sort((a, b) => a.distance - b.distance).flatMap((t) => t.group.items);
    return { items: m ? [m, ...items.filter((i) => i.id !== m.id)] : items, query: this.q };
  }
  hold(at?: Point) {
    if (this.press !== undefined || this.lift) return;
    this.aim = at ?? this.hover;
    this.press = window.setTimeout(() => {
      this.press = undefined;
      this.lift = this.state();
      this.animate({ scale: 0.39 }, 360);
    }, 225);
  }
  aimAt(p: Point) {
    if (this.press !== undefined || this.lift) {
      this.aim = p;
      this.wake();
    }
  }
  release() {
    if (this.press !== undefined) {
      clearTimeout(this.press);
      this.press = undefined;
      this.jump();
      return;
    }
    const before = this.lift;
    if (!before) return;
    const target = this.find(this.aim) ?? this.focus;
    this.lift = undefined;
    this.aim = undefined;
    this.hover = undefined;
    if (target) {
      this.push(before);
      this.land(target, before.camera.scale);
    } else this.animate(before.camera);
  }
  private stopReveal() {
    this.reveal = false;
    this.intro = undefined;
    this.fade?.cancel();
    this.fade = undefined;
  }
  interrupt = () => {
    this.stopReveal();
    this.gestures.cancel();
    this.pendingSnap = false;
  };
  input = (event: Event) => {
    if (this.suspended || document.hidden || this.lift || this.press !== undefined) return;
    if (this.pointers.size) {
      // 触屏由指针事件处理，避免同时触发浏览器页面缩放。
      event.preventDefault();
      return;
    }
    if (event.type === 'wheel' || event.type === 'gesturestart') {
      this.stopReveal();
      this.pendingSnap = false;
      this.tween = undefined;
      this.hover = undefined;
    }
    this.gestures.input(event);
  };
  cancel() {
    this.interrupt();
    clearTimeout(this.press);
    this.press = undefined;
    this.aim = undefined;
    if (this.lift) {
      this.c = this.lift.camera;
      this.tween = undefined;
      this.lift = undefined;
    }
    this.drag = undefined;
    this.pointers.clear();
    this.lastPinch = 0;
    this.wake();
  }
  down(id: number, at: Point) {
    this.pointers.set(id, at);
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      this.lastPinch = dist(a!, b!);
      this.drag = undefined;
      return;
    }
    this.tween = undefined;
    this.drag = { start: at, at, time: performance.now(), velocity: zero(), moved: false, target: this.find(at) };
  }
  move(id: number, p: Point) {
    if (this.pointers.has(id)) this.pointers.set(id, p);
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      const d = dist(a!, b!);
      if (this.lastPinch > 0) {
        this.c = zoomAround(this.c, this.width, this.height, clamp((this.c.scale * d) / this.lastPinch, 0.34, 2.2), {
          x: (a!.x + b!.x) / 2,
          y: (a!.y + b!.y) / 2,
        });
        this.moving();
      }
      this.lastPinch = d;
      return;
    }
    if (this.lift || this.press !== undefined) {
      this.aimAt(p);
      return;
    }
    const d = this.drag;
    if (!d) {
      if (this.gestures.active || this.intro !== undefined) return;
      this.hover = p;
      const tile = this.find(p);
      this.root.style.cursor = tile ? 'pointer' : 'grab';
      if (tile && tile.group.items.length > 1) {
        this.frames.set(
          tile.group,
          clamp(Math.floor(((p.x - tile.x) / tile.w) * tile.group.items.length), 0, tile.group.items.length - 1),
        );
      }
      this.wake();
      return;
    }
    if (!d.moved && dist(p, d.start) < 5) return;
    if (!d.moved) this.push();
    d.moved = true;
    this.hover = undefined;
    const delta = this.pan(d.at.x - p.x, d.at.y - p.y);
    const time = performance.now(),
      dt = Math.max(time - d.time, 10);
    d.velocity = { x: delta.x / dt, y: delta.y / dt };
    d.at = p;
    d.time = time;
  }
  leave() {
    this.hover = undefined;
    this.wake();
  }
  up(id: number) {
    this.pointers.delete(id);
    const d = this.drag;
    this.drag = undefined;
    if (!d || this.lift) return;
    if (!d.moved) {
      const t = d.target;
      if (!t) return;
      if (t.depth < 0.4 || t.distance < 0.35) this.open(t);
      else {
        this.push();
        this.land(t);
      }
    } else {
      const glide = !this.motion.matches && performance.now() - d.time < 80 ? 130 : 0;
      const endX = this.c.x + clamp(d.velocity.x * glide, -3, 3);
      const endY = this.c.y + clamp(d.velocity.y * glide, -3, 3);
      if (metrics(this.c, this.width, this.height).amount < 0.55) {
        if (glide) this.animate({ x: endX, y: endY }, 410);
        return;
      }
      const x = Math.round(endX),
        y = Math.round(endY);
      if (this.bank.at(x, y)) this.animate({ x, y }, 410);
      else if (this.focus) this.land(this.focus);
      else this.animate({ x: 0, y: 0 });
    }
  }
  private layout(time: number) {
    const w = this.width,
      h = this.height;
    const t = this.tween;
    if (t) {
      const u = t.duration ? spring((time - t.time) / t.duration) : 1;
      for (const k of ['x', 'y', 'scale', 'depth'] as const) this.c[k] = mix(t.from[k], t.to[k], u);
      if (u >= 1) this.tween = undefined;
      else this.wake();
    }
    const still = !this.tween && !this.drag?.moved && time >= this.stillAt;
    const p = this.hover;
    for (const k of ['x', 'y'] as const) {
      const aim = p && !this.motion.matches && this.c.depth > 0.5 ? p[k] / (k === 'x' ? w : h) - 0.5 : 0;
      const delta = aim - this.look[k];
      this.look[k] += Math.abs(delta) < 0.002 ? delta : delta * 0.16;
      if (Math.abs(delta) > 0.002) this.wake();
    }
    const { sx, sy } = metrics(this.c, w, h);
    const nx = Math.ceil((0.63 * w) / sx) + 1,
      ny = Math.ceil((0.68 * h) / sy) + 1;
    const grid = new Map<string, [number, number]>(),
      tiles: Tile[] = [];
    for (let i = -nx; i <= nx; i++)
      for (let j = -ny; j <= ny; j++) {
        const col = Math.round(this.c.x) + i,
          row = Math.round(this.c.y) + j;
        const address = cellAddress(col, row),
          group = this.bank.at(col, row);
        if (!group) {
          if (Math.abs(i) * sx <= w * 0.6 + sx * 0.5 && Math.abs(j) * sy <= h * 0.6 + sy * 0.5)
            grid.set(address.key, [address.col, address.row]);
          continue;
        }
        if (this.returnId) {
          const pos = group.items.findIndex((m) => m.id === this.returnId);
          if (pos !== -1) {
            this.frames.set(group, pos);
            this.returnId = undefined;
          }
        }
        const item = group.items[this.frames.get(group) ?? 0]!;
        const print = project(this.c, w, h, col, row, ratio(item), this.look);
        if (print.x + print.w < 0 || print.y + print.h < 0 || print.x > w || print.y > h) continue;
        tiles.push({ ...print, item, group, col, row });
      }
    const distance = ([x, y]: number[]) => Math.hypot(x! * 12 - this.c.x, y! * 8 - this.c.y);
    if (this.bank.status === 'loading') this.bank.need([[0, 0]]);
    else if (still && this.bank.status === 'ready')
      this.bank.need([...grid.values()].sort((a, b) => distance(a) - distance(b)));
    this.tiles = tiles.sort((a, b) => a.order - b.order);
    clearCenter(this.tiles, w);
    // 小库或受限账号可能在滑出首屏后只抽到重复项，等窗口都返回再复位。
    if (!tiles.length && still && !this.gestures.active && !this.drag && !this.bank.pending && this.bank.at(0, 0)) {
      this.pendingSnap = false;
      this.animate({ x: 0, y: 0 }, 300);
    }
    // 等目标所在窗口可用再吸附，避免慢请求期间把首段平移拉回原点。
    if (this.pendingSnap && still && this.bank.status !== 'loading') {
      const focus = this.focus;
      if (!this.bank.pending || this.bank.at(Math.round(this.c.x), Math.round(this.c.y))) {
        this.pendingSnap = false;
        if (focus && focus.distance > 0.001) this.land(focus);
      }
    }
    return still;
  }

  private enter(time: number, focus: Tile) {
    if (this.intro === undefined) return;
    if (this.intro < 0) this.intro = time;
    const ms = time - this.intro;
    if (this.motion.matches || ms >= 980) {
      this.intro = undefined;
      return;
    }
    // 只调整本帧投影，保持相机和历史位置。中心先显影，周边按距中心的距离展开。
    for (const t of this.tiles) {
      const x = t.x + t.w / 2 - this.width / 2;
      const y = t.y + t.h / 2 - this.height / 2;
      const radius = Math.min(1, Math.hypot(x / this.width, y / this.height) * 1.45);
      const front = t === focus;
      const u = clamp(front ? ms / 920 : (ms - 60 - radius * 270) / 640, 0, 1);
      const v = (1 - u) ** 3;
      const k = front ? 1 + v * 0.23 : 1 - v * 0.19;
      t.w *= k;
      t.h *= k;
      t.x = this.width / 2 + x * (1 - v * 0.13) - t.w / 2;
      t.y = this.height / 2 + y * (1 - v * 0.13) - t.h / 2 + v * 10;
      t.fade *= front ? 0.33 + 0.67 * spring(u * 2.6) : spring(u * 1.3);
    }
    this.wake();
  }
  private paint(t: Tile, active: boolean, focus: boolean) {
    const ctx = this.ctx,
      m = t.item;
    let { x, y, w, h } = t;
    if (active && this.lift) {
      const z = Math.min(2.15, 205 / w, 245 / h);
      x = clamp(x - (w * z - w) / 2, 3, this.width - w * z - 3);
      y = clamp(y - (h * z - h) / 2, 3, this.height - h * z - 3);
      w *= z;
      h *= z;
    }
    ctx.save();
    ctx.globalAlpha = active ? 1 : t.fade;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, 2);
    if (t.level > 0.55 || active) {
      ctx.shadowColor = '#0008';
      ctx.shadowBlur = 26;
    }
    ctx.fillStyle = '#1c2029';
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.clip();
    const image = this.textures.get(m, focus || active);
    if (image) {
      const z = Math.max(w / image.width, h / image.height);
      ctx.drawImage(
        image,
        x + (w - image.width * z) / 2,
        y + (h - image.height * z) / 2,
        image.width * z,
        image.height * z,
      );
    } else if (m.mediaType === 'audio') {
      const tint = (hash(m.name.charCodeAt(0) + m.name.length) % 140) + 186,
        g = ctx.createLinearGradient(x, y, x + w, y + h);
      g.addColorStop(0, 'hsl(' + tint + ' 36% 21%)');
      g.addColorStop(1, 'hsl(' + (tint + 45) + ' 30% 47%)');
      ctx.fillStyle = g;
      ctx.fillRect(x, y, w, h);
      ctx.fillStyle = '#e0f0ff';
      ctx.font = '500 ' + clamp(w * 0.077, 10, 26) + 'px system-ui';
      ctx.fillText(m.name, x + w * 0.1, y + h * 0.27, w * 0.8);
      for (let i = 0; i < 70; i++) {
        const l = ((hash(tint + i) % 101) / 100 + 0.08) * h * 0.38;
        ctx.fillStyle = '#caefffa0';
        ctx.fillRect(x + w * (0.066 + i * 0.0125), y + h * 0.64 - l / 2, 1, l);
      }
    }
    ctx.lineWidth = active ? 3 : 1;
    ctx.strokeStyle = active ? '#fff' : '#ffffff29';
    ctx.stroke();
    if (m.mediaType !== 'image' && w > 71 && !active) {
      ctx.fillStyle = '#090b10aa';
      ctx.beginPath();
      ctx.roundRect(x + w - 65, y + h - 27, 59, 21, 7);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.font = '11px system-ui';
      ctx.fillText((m.mediaType === 'audio' ? '♫  ' : '▶  ') + formatDuration(m.durationSec), x + w - 58, y + h - 13, 49);
    }
    if (active && t.group.items.length > 1) {
      const part = (w - 12) / t.group.items.length;
      t.group.items.forEach((item, i) => {
        ctx.fillStyle = m === item ? '#fff' : '#ffffff69';
        ctx.fillRect(x + 7 + i * part, y + 8, part - 2, 3);
      });
    }
    ctx.restore();
    if (focus && image && this.lastLight !== image && t.level > 0.65) {
      this.lastLight = image;
      this.light.getContext('2d')!.drawImage(image, 0, 0, 42, 29);
    }
  }
  private draw(time: number) {
    this.tick = 0;
    if (!this.width || !this.height || this.suspended) return;
    const still = this.layout(time),
      focus = this.focus;
    if (focus) this.enter(time, focus);
    const active = this.find(this.lift ? this.aim : this.hover);
    if (this.reveal && this.bank.status === 'ready') {
      this.reveal = false;
      this.fade?.cancel();
      if (!this.motion.matches)
        this.fade = this.root.animate(
          [
            { opacity: 0.34, transform: 'scale(.96)' },
            { opacity: 1, transform: 'scale(1)' },
          ],
          { duration: 390, easing: 'cubic-bezier(.2,.72,.24,1)' },
        );
    }
    this.ctx.clearRect(0, 0, this.width, this.height);
    const order = [...this.tiles].sort((a, b) => a.distance - b.distance);
    if (still) {
      const queue = order.map((t) => t.item);
      if (active) queue.unshift(active.item);
      this.textures.request(queue, !this.lift && focus?.depth && focus.level > 0.5 ? focus.item : undefined);
    }
    for (const t of this.tiles) if (t !== active) this.paint(t, false, t === focus);
    if (active) this.paint(active, true, active === focus);
    const over =
      active && !this.lift && active.w >= 105 && active.h > 78 && !this.drag?.moved && !this.tween ? active : undefined;
    if (over) {
      this.tip.style.transform = 'translate(' + over.x + 'px,' + (over.y + over.h) + 'px) translateY(-100%)';
      this.tip.style.width = over.w + 'px';
    }
    const show =
      !over &&
      !!focus &&
      focus.level > 0.6 &&
      focus.y + focus.h + 47 < this.height &&
      !this.lift &&
      !this.drag?.moved &&
      !this.tween &&
      focus.depth > 0.75;
    this.label.style.opacity = show ? '1' : '0';
    if (show && focus) {
      const name = focus.item.name.replace(/\.[^.]+$/, '');
      const count = focus.group.items.length;
      const index = focus.group.items.indexOf(focus.item) + 1;
      const detail = count > 1 ? '0' + index + ' / 0' + count : focus.item.takenAt.slice(0, 10);
      if (this.label.firstElementChild!.textContent !== name) this.label.firstElementChild!.textContent = name;
      if (this.label.lastElementChild!.textContent !== detail) this.label.lastElementChild!.textContent = detail;
      this.label.style.left = focus.x + focus.w / 2 + 'px';
      this.label.style.top = focus.y + focus.h + 13 + 'px';
    }
    if (still) {
      const sc = this.strip.getContext('2d')!,
        n = Math.min(38, Math.round(this.strip.clientWidth / 24));
      sc.clearRect(0, 0, 900, 38);
      for (let i = 0; i < n; i++) {
        const tile = order[i];
        if (!tile) break;
        const image = this.textures.get(tile.item);
        sc.fillStyle = '#ffffff1c';
        sc.fillRect((i * 900) / n, 0, 900 / n - 2, 38);
        if (image) sc.drawImage(image, (i * 900) / n, 0, 900 / n - 2, 38);
      }
    }
    const state: FieldStatus = {
      query: this.q,
      scale: Math.round(this.c.scale * 100),
      depth: this.c.depth > 0.5,
      back: !!this.back.length,
      next: !!this.next.length,
      status: this.bank.status,
      item: focus?.item,
      over: over?.item,
      flying: !!this.lift,
    };
    const snapshot = JSON.stringify({ ...state, item: state.item?.id, over: state.over?.id });
    if (snapshot !== this.snapshot) {
      this.snapshot = snapshot;
      this.actions.update(state);
    }
  }
}
