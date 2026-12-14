import { useLayoutEffect, useRef, useState } from 'react';
import type { MediaItem } from '@luvia/contracts';
import { Button } from '@/components/kit/button';
import { Picture } from '../library/Media';

const shade = [0.1, 0.11, 0.14, 0.22, 0.22, 0.17, 0.19];

// 保留上一层的 DOM 和停帧。连续换组只保留最新两层，过渡结束立即回收。
function useLayers<T>(id: string | number, value: T, duration: number) {
  const [layers, setLayers] = useState([{ id, value, initial: true }]);
  const last = layers.at(-1)!;
  if (last.id !== id) {
    const next = { id, value, initial: false };
    setLayers(duration ? [last, next] : [next]);
  } else if (!duration && layers.length > 1) {
    setLayers([last]);
  }
  useLayoutEffect(() => {
    if (layers.length === 1) return;
    const timer = setTimeout(() => setLayers([last]), duration);
    return () => clearTimeout(timer);
  }, [layers, last, duration]);
  return layers;
}

interface FilmProps {
  scene: number;
  playing: boolean;
  current: boolean;
  onFailure: () => void;
}

function Film({ scene, current, playing, onFailure }: FilmProps) {
  const ref = useRef<HTMLVideoElement>(null);
  useLayoutEffect(() => {
    const film = ref.current!;
    film.defaultMuted = film.muted = true;
    return () => {
      if (film.hasAttribute('src')) {
        film.pause();
        film.removeAttribute('src');
        film.load();
      }
    };
  }, []);
  useLayoutEffect(() => {
    if (!current || !playing) return;
    const film = ref.current!;
    let cancelled = false;
    // 先显示本片首帧，略过快速滑动时途经的选集。
    const timer = setTimeout(() => {
      if (document.hidden) return;
      if (!film.hasAttribute('src')) film.src = '/home/scene-' + scene + '.mp4';
      void film.play().catch((e: unknown) => {
        if (!cancelled && !(e instanceof DOMException && e.name === 'AbortError')) onFailure();
      });
    }, film.hasAttribute('src') ? 0 : 92);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      film.pause();
    };
  }, [scene, current, playing, onFailure]);
  return (
    <div className="backLayer" data-index={scene}>
      <video id={current ? 'water' : undefined} ref={ref} loop muted playsInline preload="none"
        poster={'/home/scene-' + scene + '.jpg'} onError={current && playing ? onFailure : undefined} />
      <div className="scene-shade" style={{ opacity: scene === 3 ? 1 : shade[scene] }} />
    </div>
  );
}

export function Backdrop({ reduced, ...props }: Omit<FilmProps, 'current'> & { reduced: boolean }) {
  const layers = useLayers(props.scene, props.scene, reduced ? 0 : 900);
  return (
    <div id="backdrop" aria-hidden data-playing={props.playing}>
      {layers.map(({ id, value }) => <Film key={id} {...props} scene={value} current={value === props.scene} />)}
    </div>
  );
}

interface PrintProps {
  item: MediaItem;
  title: string;
  position: number;
  preview: boolean;
  reduced: boolean;
  onView: (position: number) => void;
}

export function Print({ item, title, position, preview, reduced, onView }: PrintProps) {
  const layers = useLayers(item.id + ':' + item.thumbVersion, item, reduced ? 0 : 320);
  return (
    <Button data-position={position} aria-label={'查看' + title + '，第' + (position + 1) + '张'}
      onClick={() => onView(position)}>
      {layers.map(({ id, value, initial }, i) => {
        const current = i === layers.length - 1;
        return (
          <span key={id} className="cover-print" data-initial={initial} data-leaving={!current} aria-hidden>
            <Picture item={current ? item : value} preview={current && preview} />
          </span>
        );
      })}
    </Button>
  );
}
