import { useSyncExternalStore } from 'react';
import { usePreferences } from '@/stores/session';

function useMedia(query: string, fallback: boolean) {
  return useSyncExternalStore(
    (cb) => {
      if (typeof matchMedia !== 'function') return () => {};
      const m = matchMedia(query);
      m.addEventListener('change', cb);
      return () => m.removeEventListener('change', cb);
    },
    () => (typeof matchMedia === 'function' ? matchMedia(query).matches : fallback),
    () => fallback,
  );
}

/** 是否减少动态：与 ThemeProvider 写入 data-reduce-motion 的规则一致。 */
export function useReducedMotion() {
  const pref = usePreferences().reduceMotion;
  const sys = useMedia('(prefers-reduced-motion: reduce)', false);
  return pref === 'on' || (pref === 'system' && sys);
}
