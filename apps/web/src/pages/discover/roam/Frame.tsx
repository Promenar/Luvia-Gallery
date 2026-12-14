import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Bookmark, ImageOff, Music2, Volume2, VolumeX } from 'lucide-react';
import { mediaUrls, type MediaItem } from '@luvia/contracts';
import { Button } from '@/components/kit/button';
import { placeholder, useExit } from './motion';
import type { Scene, Source } from './sequence';

interface FrameProps {
  item: MediaItem;
  source: Source;
  scene: Scene;
  playing: boolean;
  rate: number;
  reduced: boolean;
  inspect: MediaItem | null;
  saved: boolean;
  onMute: () => void;
  onActivate: () => void;
  onInspect: () => void;
  onStash: () => void;
}

export function Frame({ item, source, scene, playing, rate, reduced, inspect, saved,
  onMute, onActivate, onInspect, onStash }: FrameProps) {
  const frame = useRef<HTMLDivElement>(null);
  const media = useRef<HTMLMediaElement | null>(null);
  const resumeAt = useRef(0);
  const [state, setState] = useState<'idle' | 'live' | 'failed' | 'ended'>('idle');
  const [poster, setPoster] = useState<'loading' | 'loaded' | 'failed'>('loading');
  const [fallback, setFallback] = useState(false);
  const isVideo = item.mediaType === 'video';
  const isAudio = item.mediaType === 'audio';
  const src = fallback ? mediaUrls.preview(item.id) : source.src;
  const audible = source.audible && !fallback;
  const preview = isVideo && src === mediaUrls.preview(item.id);
  const backgroundImage = useMemo(() => placeholder(item), [item]);
  useExit(frame, reduced);

  // 换源和离场均同步释放，保证不会同时挂载两条原片。
  useLayoutEffect(() => {
    const av = media.current;
    if (!av || !src) return;
    const fail = () => {
      av.muted = true;
      if (item.hasPreview && !preview) setFallback(true);
      else setState('failed');
    };
    setState('idle');
    av.muted = true;
    av.src = src;
    av.onloadedmetadata = () => {
      if (resumeAt.current > 0 && Number.isFinite(av.duration) && av.duration > 0) {
        av.currentTime = resumeAt.current % av.duration;
      }
      resumeAt.current = 0;
    };
    av.onerror = fail;
    av.onplaying = () => setState('live');
    av.onended = () => setState('ended');
    return () => {
      resumeAt.current = av.ended ? 0 : av.currentTime;
      av.onerror = av.onplaying = av.onended = av.onloadedmetadata = null;
      av.muted = true;
      av.pause();
      av.removeAttribute('src');
      av.load();
    };
  }, [src, item.hasPreview, preview]);

  useLayoutEffect(() => {
    const av = media.current;
    if (!av || !src) return;
    av.defaultPlaybackRate = av.playbackRate = rate;
    av.muted = !audible;
    if (!playing || document.hidden) {
      av.pause();
      return;
    }
    if (av.ended) av.currentTime = 0;
    let disposed = false;
    const failed = () => {
      if (disposed) return;
      if (item.hasPreview && !preview) setFallback(true);
      else setState('failed');
    };
    if (av.paused && !av.error) void av.play().catch((e: unknown) => {
      if (disposed || (e instanceof DOMException && e.name === 'AbortError')) return;
      if (!audible) return failed();
      av.muted = true;
      onMute();
      void av.play().catch(failed);
    });
    return () => { disposed = true; };
  }, [src, playing, rate, audible, item.hasPreview, preview, scene, onMute]);

  const hidden = !!inspect && inspect !== item;
  const showBadge = isVideo || isAudio;
  const badge = !src || state === 'failed' ? '预览不可用' : state === 'ended' ? '片尾' :
    !playing ? '暂停' : preview ? '静音预览' : isVideo ? '视频' : '音频';
  const showPlayer = !!src && (state === 'live' || state === 'ended');
  return (
    <div ref={frame} className="rm-frame" data-frame={item.id} inert={hidden} onPointerEnter={onActivate} onFocus={onActivate}>
      <Button variant="ghost" className="rm-open" onClick={onInspect} aria-label={inspect ? '返回漫游' : '暂停并细看' + item.name}>
        <span className="rm-media" style={{ backgroundImage }}>
          {isAudio ? <Music2 aria-hidden /> : <>
            {poster === 'failed' && <ImageOff aria-hidden />}
            <img alt="" draggable={false} decoding="async" data-live={poster === 'loaded'} data-still={!isVideo}
              src={mediaUrls.thumb(item.id, isVideo ? 'm' : 'l', item.thumbVersion)}
              onLoad={() => setPoster('loaded')} onError={() => setPoster('failed')} />
          </>}
          {src && (isAudio
            ? <audio ref={el => { media.current = el; }} preload="none" />
            : <video ref={el => { media.current = el; }} playsInline preload="none" data-live={showPlayer}
                loop={preview && (scene.kind === 'mixed' || scene.kind === 'after' || (scene.kind === 'duo' && item !== scene.items[0]))} />)}
        </span>
      </Button>
      {showBadge && <span className="rm-badge">{audible && state !== 'failed' ? <Volume2 /> : <VolumeX />}{badge}</span>}
      <Button variant="ghost" className="rm-stash" onClick={onStash} aria-pressed={saved}
        aria-label={(saved ? '取消暂存' : '暂存') + item.name}><Bookmark /></Button>
    </div>
  );
}
