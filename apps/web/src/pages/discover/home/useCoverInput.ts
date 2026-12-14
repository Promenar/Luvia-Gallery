import { useEffectEvent, useLayoutEffect, useRef, type PointerEvent, type RefObject } from 'react';
import { gestureEvents } from '../gestures';

interface Input {
  open: boolean;
  active: boolean;
  onEnter: (event?: Event) => void;
  onDismiss: () => void;
  onPlay: () => void;
  step: (delta: number) => void;
}

export function useCoverInput(root: RefObject<HTMLElement | null>, input: Input) {
  const { open, active } = input;
  const focus = useRef<HTMLElement | null>(null);
  const touch = useRef<{ id: number; x: number; y: number } | null>(null);
  const blockClick = useRef(0);
  const wheelUntil = useRef(-Infinity);
  const pinching = useRef(false);
  useLayoutEffect(() => {
    if (!open) focus.current = null;
    if (!active) touch.current = null;
    if (open) {
      wheelUntil.current = -Infinity;
      pinching.current = false;
    }
    if (!active) return;
    const el = focus.current;
    const dest = el?.isConnected && !el.closest('[inert],:disabled') ? el : root.current;
    dest?.focus({ preventScroll: true });
  }, [open, active, root]);

  const key = useEffectEvent((e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented || e.isComposing) return;
    const target = e.target;
    if (target instanceof Element && target !== document.body && target !== document.documentElement &&
      !root.current?.contains(target)) return;
    const k = e.key.toLowerCase();
    if (k === 'escape') input.onDismiss();
    else if (k === 'arrowright' || k === 'arrowleft') input.step(k === 'arrowright' ? 1 : -1);
    else if (k === 'r' && !e.repeat) input.onPlay();
    else if ((k === 'enter' || k === ' ') && !(target instanceof Element && target.closest('button'))) input.onEnter();
    else return;
    e.preventDefault();
    e.stopImmediatePropagation();
  });
  useLayoutEffect(() => {
    if (!active) return;
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [active]);

  // 浏览器可能把惯性尾部继续发给首帧命中的元素。只在原封面接手该序列，画布自己处理已转移目标的事件。
  const forward = useEffectEvent((e: Event) => {
    if (document.hidden || (open && !active)) return;
    if (e.type === 'wheel') {
      const now = performance.now();
      if (!active && now > wheelUntil.current) return;
      wheelUntil.current = now + 165;
    } else if (e.type === 'gesturestart') {
      if (!active) return;
      pinching.current = true;
      touch.current = null;
    } else {
      if (!pinching.current) return;
      if (e.type === 'gestureend') pinching.current = false;
    }
    input.onEnter(e);
    e.preventDefault();
  });
  useLayoutEffect(() => {
    const home = root.current!;
    for (const type of gestureEvents) home.addEventListener(type, forward, { passive: false });
    return () => { for (const type of gestureEvents) home.removeEventListener(type, forward); };
  }, [root]);

  return {
    onFocusCapture: (e: React.FocusEvent<HTMLElement>) => { focus.current = e.target; },
    onPointerDown: (e: PointerEvent) => {
      if (!active || e.pointerType !== 'touch') return;
      touch.current = e.isPrimary ? { id: e.pointerId, x: e.clientX, y: e.clientY } : null;
    },
    onPointerCancel: () => { touch.current = null; },
    onPointerUp: (e: PointerEvent) => {
      const start = touch.current;
      if (!active || !start || start.id !== e.pointerId) return;
      touch.current = null;
      const x = e.clientX - start.x, y = e.clientY - start.y;
      if (Math.max(Math.abs(x), Math.abs(y)) < 38) return;
      blockClick.current = performance.now() + 300;
      if (Math.abs(x) > Math.abs(y)) input.step(x < 0 ? 1 : -1);
      else if (y < 0) input.onEnter();
    },
    onClickCapture: (e: React.MouseEvent) => {
      if (!active || (e.detail && performance.now() < blockClick.current)) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
  };
}
