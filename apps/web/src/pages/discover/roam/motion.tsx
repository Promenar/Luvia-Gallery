import { useLayoutEffect, useRef, type RefObject } from 'react';
import { thumbHashToDataURL, thumbHashToRGBA } from 'thumbhash';
import type { MediaItem } from '@luvia/contracts';
import { slots, type Scene } from './sequence';

export function placeholder(item: MediaItem) {
  if (!item.thumbhash) return;
  try {
    const bytes = Uint8Array.from(atob(item.thumbhash), c => c.charCodeAt(0));
    if (bytes.length >= 5) return 'url(' + thumbHashToDataURL(bytes) + ')';
  } catch { /* 损坏时保留深色底图。 */ }
}

type Stage = RefObject<HTMLDivElement | null>;

/** 先记录当前像素位置，再按新画幅反向补偿。连按换幕时从未完成的动画处继续。 */
export function usePlacement(stage: Stage, scene: Scene, inspect: MediaItem | null, reduced: boolean, delay: number) {
  useLayoutEffect(() => {
    const area = stage.current!;
    const visible = inspect ? [inspect] : scene.items;
    const frames = [...area.querySelectorAll<HTMLElement>('[data-frame]')];
    function place(animate: boolean) {
      const box = area.getBoundingClientRect();
      const targets = slots(visible, box.width, box.height);
      const before = frames.map(el => el.getBoundingClientRect());
      frames.forEach((el, i) => {
        const j = visible.indexOf(scene.items[i]!);
        const target = targets[j];
        for (const anim of el.getAnimations?.() ?? []) if (anim.id === 'position') anim.cancel();
        if (!target) return;
        const fresh = !el.style.width;
        const old = before[i]!;
        const { x, y, w, h } = target;
        Object.assign(el.style, { left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px' });
        if (!animate || reduced || !el.animate || !w || !h) return;
        const start = fresh
          ? 'translate(' + (scene.seq === 0 ? 0 : j === 0 ? -48 : 58) + 'px,8px) scale(.92)'
          : 'translate(' + (old.left - box.left - x) + 'px,' + (old.top - box.top - y) + 'px) scale(' +
            old.width / w + ',' + old.height / h + ')';
        el.animate([{ transform: start, opacity: fresh ? 0 : 1 }, { transform: 'none', opacity: 1 }], {
          id: 'position', easing: 'cubic-bezier(.23,.86,.24,1)', fill: 'backwards',
          duration: scene.seq ? 950 : 1150, delay: delay + (fresh && scene.seq ? j * 105 + 45 : 0),
        });
      });
    }
    place(true);
    if (typeof ResizeObserver === 'undefined') return;
    let width = area.clientWidth, height = area.clientHeight;
    const observer = new ResizeObserver(() => {
      if (width === area.clientWidth && height === area.clientHeight) return;
      width = area.clientWidth;
      height = area.clientHeight;
      place(false);
    });
    observer.observe(area);
    return () => observer.disconnect();
  }, [stage, scene, inspect, reduced, delay]);
}

/** 离场仅保留一帧像素，媒体元素本身立即卸载。 */
export function useExit(frame: Stage, reduced: boolean) {
  const reduce = useRef(reduced);
  reduce.current = reduced;
  useLayoutEffect(() => {
    const el = frame.current!;
    const area = el.parentElement!;
    const layer = area.querySelector<HTMLElement>('[data-ghosts]');
    return () => {
      if (!layer || reduce.current || document.hidden || !el.animate || !el.style.width || el.inert) return;
      const av = el.querySelector('video');
      const img = el.querySelector('img');
      const source = av && av.readyState >= 2 ? av : img?.naturalWidth ? img : undefined;
      if (!source) return;
      const rect = el.getBoundingClientRect();
      const base = area.getBoundingClientRect();
      const ghost = document.createElement('canvas');
      ghost.width = Math.min(1400, rect.width);
      ghost.height = Math.min(1000, rect.height);
      try { ghost.getContext('2d')?.drawImage(source, 0, 0, ghost.width, ghost.height); }
      catch { return; }
      Object.assign(ghost.style, {
        position: 'absolute', left: rect.left - base.left + 'px', top: rect.top - base.top + 'px',
        width: rect.width + 'px', height: rect.height + 'px',
      });
      if (layer.childElementCount >= 3) layer.firstElementChild?.remove();
      layer.appendChild(ghost);
      const fade = ghost.animate([{ opacity: 1 }, { opacity: 0, transform: 'scale(.94) translateY(10px)' }], { duration: 550 });
      fade.onfinish = fade.oncancel = () => ghost.remove();
    };
  }, [frame]);
}

/** 远游只从已下发的摘要绘制周边，避免为过渡额外访问原盘。 */
export function Vista({ items, rate }: { items: MediaItem[]; rate: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const initial = useRef({ items, rate });
  useLayoutEffect(() => {
    const cv = canvas.current!;
    if (!cv.animate) return;
    const ctx = cv.getContext('2d');
    const tile = document.createElement('canvas');
    const pen = tile.getContext('2d');
    if (!ctx || !pen) return;
    const original = initial.current;
    const pool = original.items.filter(m => m.thumbhash);
    if (!pool.length) return;
    const w = cv.width = Math.min(1620, innerWidth);
    const h = cv.height = w / innerWidth * innerHeight;
    const size = Math.max(w / 10, h / 8);
    const cols = Math.ceil(w / size / 2), rows = Math.ceil(h / size / 2);
    let idx = 0;
    for (let j = -rows; j <= rows; j++) for (let i = -cols; i <= cols; i++) {
      const hash = pool[(i || j ? ++idx : 0) % pool.length]!.thumbhash!;
      try {
        const data = thumbHashToRGBA(Uint8Array.from(atob(hash), c => c.charCodeAt(0)));
        tile.width = data.w;
        tile.height = data.h;
        pen.putImageData(new ImageData(new Uint8ClampedArray(data.rgba), data.w, data.h), 0, 0);
        ctx.drawImage(tile, w / 2 + size * (i - .5), h / 2 + size * (j - .5), size - 5, size - 5);
      } catch { /* 单块摘要缺失时保留背景。 */ }
    }
    const motion = cv.animate([
      { opacity: 0, transform: 'scale(1.4) translateX(6%)' },
      { opacity: .8, transform: 'scale(1.02)', offset: .42 },
      { opacity: 0, transform: 'scale(1.7)' },
    ], { duration: 1920 / original.rate, easing: 'ease-in-out' });
    return () => motion.cancel();
  }, []);
  return <canvas ref={canvas} className="rm-vista" aria-hidden />;
}
