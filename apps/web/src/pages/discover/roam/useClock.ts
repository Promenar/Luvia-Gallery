import { useLayoutEffect, useRef, type RefObject } from 'react';
import type { Scene } from './sequence';

/** 进度只写入进度条，不按帧更新组件。暂停、遮挡和后台都会停掉计时器。 */
export function useClock(stage: RefObject<HTMLDivElement | null>, scene: Scene, playing: boolean, reduced: boolean,
  rate: number, wide: boolean, advance: () => void) {
  const bar = useRef<HTMLDivElement>(null);
  const elapsed = useRef(0);
  useLayoutEffect(() => {
    elapsed.current = 0;
    bar.current!.style.transform = 'scaleX(0)';
  }, [scene]);

  useLayoutEffect(() => {
    if (!playing || document.hidden) return;
    let frame = 0, timer = 0, last = performance.now();
    const area = stage.current!;
    function schedule() {
      if (reduced || typeof requestAnimationFrame !== 'function') timer = window.setTimeout(() => tick(performance.now()), 160);
      else frame = requestAnimationFrame(tick);
    }
    function tick(now: number) {
      if (document.hidden) return;
      elapsed.current += Math.max(0, Math.min(now - last, 300)) * rate;
      last = now;
      const ms = elapsed.current - (wide ? 1050 : 0);
      let progress = ms / scene.ms;
      if (scene.kind === 'film' || scene.kind === 'audio' || scene.kind === 'duo') {
        const av = area.querySelector<HTMLMediaElement>('video,audio');
        if (av && !av.error) {
          if (scene.kind === 'duo') {
            if (av.ended && ms > 2300) progress = 1;
          } else if (av.ended || ms >= scene.ms + 2400) {
            progress = 1;
          } else if (av.duration > 0 && Number.isFinite(av.duration)) {
            progress = av.currentTime / Math.min(av.duration, scene.ms / 1000);
          }
          if (!av.ended && progress >= 1 && av.readyState < 2 && ms < scene.ms + 1200) progress = .99;
        }
      }
      if (progress >= 1) {
        advance();
        return;
      }
      bar.current!.style.transform = 'scaleX(' + Math.max(progress, 0) + ')';
      schedule();
    }
    schedule();
    return () => {
      if (frame) cancelAnimationFrame(frame);
      if (timer) clearTimeout(timer);
    };
  }, [stage, scene, playing, rate, wide, reduced, advance]);
  return bar;
}
