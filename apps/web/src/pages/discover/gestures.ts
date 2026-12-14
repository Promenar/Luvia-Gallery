import { clamp, type Point } from './geometry';

export const gestureEvents = ['wheel', 'gesturestart', 'gesturechange', 'gestureend'] as const;
const quiet = 165;
type Mode = 'pan' | 'pinch' | 'wheel';
type SafariGesture = Event & { clientX: number; clientY: number; scale: number };
type Bounds = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>;
interface Controls {
  enabled: () => boolean;
  bounds: () => Bounds;
  scale: () => number;
  pan: (dx: number, dy: number, first: boolean) => void;
  zoom: (scale: number, at: Point) => void;
  settle: () => void;
}

function wheelMode(e: WheelEvent & { wheelDeltaY?: number }, previous?: Mode): Mode {
  if (e.ctrlKey) return 'pinch';
  if (e.deltaMode !== 0) return 'wheel';
  if (e.deltaX || previous === 'pan') return 'pan';
  // 像素流默认平移。独立鼠标常同时给出 120 的整格刻度和对应的像素步长。
  const ticks = Math.abs(e.wheelDeltaY || 0) / 120;
  const dy = Math.abs(e.deltaY);
  if (Number.isInteger(ticks) && ticks > 0 && [100, 120, 160 / 3].some((step) => Math.abs(dy - step * ticks) < 0.01))
    return 'wheel';
  return 'pan';
}
function anchor(e: WheelEvent | SafariGesture, bounds: Bounds): Point {
  const x = e.clientX - bounds.left;
  const y = e.clientY - bounds.top;
  return {
    x: x >= 0 && x <= bounds.width ? x : bounds.width / 2,
    y: y >= 0 && y <= bounds.height ? y : bounds.height / 2,
  };
}

/** 封面转交和画布直接收到的事件共享同一段惯性、原生捏合与结束计时。 */
export class FieldGestures {
  private controls: Controls;
  private mode?: Mode;
  private lastAt = -Infinity;
  private timer?: ReturnType<typeof setTimeout>;
  private safari?: { scale: number; at: Point };
  private guard = -Infinity;
  constructor(controls: Controls) {
    this.controls = controls;
  }
  get active() {
    return !!this.mode || !!this.safari;
  }
  cancel() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.mode = undefined;
    this.lastAt = -Infinity;
    this.safari = undefined;
    this.guard = -Infinity;
  }
  input(event: Event) {
    const controls = this.controls;
    if (!controls.enabled()) return;
    if (event.type === 'wheel') {
      event.preventDefault();
      this.wheel(event as WheelEvent);
      return;
    }
    const e = event as SafariGesture;
    if (event.type === 'gesturestart') {
      e.preventDefault();
      this.cancel();
      this.safari = { scale: controls.scale(), at: anchor(e, controls.bounds()) };
    } else if (this.safari && event.type === 'gesturechange') {
      e.preventDefault();
      if (Number.isFinite(e.scale) && e.scale > 0) controls.zoom(this.safari.scale * e.scale, this.safari.at);
    } else if (this.safari && event.type === 'gestureend') {
      e.preventDefault();
      this.safari = undefined;
      this.guard = performance.now() + 75;
    }
  }
  private wheel(e: WheelEvent) {
    const now = performance.now();
    if (this.safari || (e.ctrlKey && now < this.guard) || (!e.deltaX && !e.deltaY)) return;
    if (now - this.lastAt > quiet) this.mode = undefined;
    const next = wheelMode(e, this.mode);
    const controls = this.controls;
    if (next === 'pan') {
      controls.pan(e.deltaX, e.deltaY, this.mode !== 'pan');
    } else {
      const bounds = controls.bounds();
      const unit = e.deltaMode === 1 ? 18 : e.deltaMode === 2 ? bounds.height : 1;
      const change = clamp(-e.deltaY * unit * (next === 'pinch' ? 0.009 : 0.002), -0.28, 0.28);
      controls.zoom(controls.scale() * Math.exp(change), anchor(e, bounds));
    }
    this.mode = next;
    this.lastAt = now;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.mode = undefined;
      this.timer = undefined;
      if (next === 'pan' && controls.enabled()) controls.settle();
    }, quiet);
  }
}
