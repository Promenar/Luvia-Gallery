import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Columns2, Crosshair, Ellipsis, FolderOpen, Image as ImageIcon, Maximize, Minimize, Pause,
  Play, SkipBack, SkipForward, Volume2, VolumeX, X,
} from 'lucide-react';
import { toast } from 'sonner';
import { mediaUrls, type MediaItem } from '@luvia/contracts';
import { Button } from '@/components/kit/button';
import type { ViewerScope } from '@/stores/viewer';
import { useReducedMotion } from '@/theme/useReducedMotion';
import { Frame } from './Frame';
import { placeholder, usePlacement, Vista } from './motion';
import { captions, sourcePlan, type Scene } from './sequence';
import { useClock } from './useClock';
import { useDeck, type GetMore } from './useDeck';
import './roam.css';

interface Props {
  scope: ViewerScope;
  suspended: boolean;
  saved: MediaItem[];
  onStash: (m: MediaItem) => void;
  onClose: () => void;
  onLocate: (m: MediaItem) => void;
  onReveal: (m: MediaItem) => void;
  onMore: (m: MediaItem) => void;
  getMore?: GetMore;
}

const tempos = [
  { name: '自然', rate: 1 },
  { name: '轻快', rate: 1.45 },
  { name: '舒缓', rate: .72 },
];

export function Roam(props: Props) {
  const { scope } = props;
  // 两次勾选可能起点相同，范围变化时整体丢弃上一轮历史和在途请求。
  const scopeKey = useMemo(() => JSON.stringify([
    scope.label, scope.query, scope.nextCursor, scope.items.map(item => item.id), !!props.getMore,
  ]), [scope, !!props.getMore]);
  if (!scope.items.length) return null;
  return <Playback key={scopeKey} {...props} />;
}

function Glow({ item }: { item: MediaItem }) {
  const layer = useRef<HTMLDivElement>(null);
  const index = useRef(0);
  useLayoutEffect(() => {
    const panes = layer.current!.children;
    (panes[index.current] as HTMLElement).style.opacity = '0';
    index.current = 1 - index.current;
    const next = panes[index.current] as HTMLElement;
    next.style.backgroundImage = placeholder(item) ?? (item.mediaType === 'audio' ? 'none' :
      'url(' + mediaUrls.thumb(item.id, item.mediaType === 'video' ? 'm' : 'l', item.thumbVersion) + ')');
    next.style.opacity = '1';
  }, [item]);
  return <div className="rm-glow" ref={layer} aria-hidden><div /><div /></div>;
}

function Playback({ scope, getMore, saved, suspended, onClose, onReveal, onMore, onLocate, onStash }: Props) {
  const root = useRef<HTMLElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const playButton = useRef<HTMLButtonElement>(null);
  const { deck, scene, send } = useDeck(scope, getMore, suspended);
  const reduced = useReducedMotion();
  const [running, setRunning] = useState(() => !suspended && !document.hidden);
  const [inspect, setInspect] = useState<MediaItem | null>(null);
  const active = useRef(scene.items[0]!);
  const [sound, setSound] = useState(false);
  const [tempo, setTempo] = useState(0);
  const [resting, setResting] = useState(false);
  const [full, setFull] = useState(!!document.fullscreenElement);
  const [skipVista, setSkipVista] = useState<Scene | null>(null);
  const { name, rate } = tempos[tempo]!;
  const playing = running && !suspended;
  const first = scene.items[0]!;
  const focal = inspect ?? first;
  const wide = scene.wide && !deck.manual && !reduced && playing && scene !== skipVista &&
    !!first.thumbhash && typeof Element.prototype.animate === 'function';
  const sources = sourcePlan(scene.items, sound);
  const title = inspect ? inspect.name : [...new Set(scene.items.map(m => m.name))].join('　／　');
  const target = () => inspect ?? active.current;
  const auto = useCallback(() => send({ type: 'next', manual: false }), [send]);
  const mute = useCallback(() => setSound(false), []);
  const bar = useClock(stage, scene, playing, reduced, rate, wide, auto);
  usePlacement(stage, scene, inspect, reduced, wide ? 1050 / rate : 0);

  const restTimer = useRef(0);
  const wake = useCallback(() => {
    clearTimeout(restTimer.current);
    setResting(false);
    if (playing && !reduced) restTimer.current = window.setTimeout(() => setResting(true), 2900);
  }, [playing, reduced]);

  useEffect(() => {
    wake();
    return () => clearTimeout(restTimer.current);
  }, [wake]);
  useLayoutEffect(() => {
    active.current = scene.items[0]!;
  }, [scene]);
  useLayoutEffect(() => {
    if (suspended) setRunning(false);
    else playButton.current?.focus({ preventScroll: true });
  }, [suspended]);
  useLayoutEffect(() => {
    if (!playing || reduced) setSkipVista(scene);
  }, [scene, playing, reduced]);

  useEffect(() => {
    if (deck.failures === 3) toast.error('后续项目暂时不可用，继续播放已载入的内容');
  }, [deck.failures]);

  useEffect(() => {
    const pause = () => setRunning(false);
    const visibility = () => { if (document.hidden) pause(); };
    const fullscreen = () => setFull(!!document.fullscreenElement);
    document.addEventListener('visibilitychange', visibility);
    document.addEventListener('fullscreenchange', fullscreen);
    window.addEventListener('pagehide', pause);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      document.removeEventListener('fullscreenchange', fullscreen);
      window.removeEventListener('pagehide', pause);
    };
  }, []);

  function togglePlay() {
    setInspect(null);
    setRunning(!playing);
  }
  function move(forward: boolean) {
    if (!forward && !deck.pos) return;
    setInspect(null);
    send(forward ? { type: 'next', manual: true } : { type: 'back' });
  }
  function toggleMode() {
    send({ type: 'mode', item: target() });
    setInspect(null);
    toast(deck.single ? '合映 · 最多两路视频' : '单片播放 · 每次一项');
  }
  async function fullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch { toast.error('此处无法全屏'); }
  }
  function show(open: Props['onMore']) {
    setRunning(false);
    open(target());
  }

  useLayoutEffect(() => {
    if (suspended) return;
    function keys(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === 'tab') {
        const buttons = [...root.current!.querySelectorAll<HTMLButtonElement>('button:enabled')]
          .filter(el => !el.closest('[inert]') && el.getClientRects().length && getComputedStyle(el).visibility === 'visible');
        const from = event.shiftKey ? buttons[0] : buttons.at(-1);
        if (document.activeElement === from || !root.current!.contains(document.activeElement)) {
          event.preventDefault();
          (event.shiftKey ? buttons.at(-1) : buttons[0])?.focus();
        }
        return;
      }
      if (!['escape', 'r', ' ', 'arrowleft', 'arrowright', 'f', 'm'].includes(key)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat) return;
      wake();
      if (key === 'escape' && inspect) setInspect(null);
      else if (key === 'escape' || key === 'r') onClose();
      else if (key === ' ') togglePlay();
      else if (key === 'f') onStash(target());
      else if (key === 'm') setSound(v => !v);
      else move(key === 'arrowright');
    }
    window.addEventListener('keydown', keys, true);
    return () => window.removeEventListener('keydown', keys, true);
  });

  const toggleTitle = playing ? '暂停' : '继续播放';
  const muteTitle = sound ? '静音' : '开启声音';
  const modeTitle = deck.single ? '切换到多幅合映' : '切换到单片播放';
  const audioOnly = first.mediaType === 'audio' && deck.pool.every(m => m.mediaType === 'audio');
  return (
    <section ref={root} className="lv-roam" role="dialog" aria-modal="true" aria-label="自动漫游" inert={suspended}
      data-playing={playing} data-resting={resting} data-reduced={reduced}
      onPointerMove={wake} onPointerDown={wake} onFocus={wake}>
      <Glow item={focal} />
      {wide && <Vista key={scene.seq} items={[first, ...deck.pool, ...deck.history.flatMap(s => s.items)]} rate={rate} />}

      <div className="rm-top">
        <div className="rm-mark"><span>Luvia</span>自动漫游</div>
        <div className="rm-tools">
          <Button variant="ghost" aria-label="当前项目操作" title="当前项目操作" onClick={() => show(onMore)}><Ellipsis /></Button>
          <Button variant="ghost" aria-label="在文件夹中显示" title="在文件夹中显示" onClick={() => show(onReveal)}><FolderOpen /></Button>
          <Button variant="ghost" className="rm-here" aria-label="结束漫游，定位到当前项目" title="结束漫游，定位到当前项目"
            onClick={() => onLocate(target())}><Crosshair /><span>留在这里</span></Button>
          {document.fullscreenEnabled && <Button variant="ghost" className="rm-full" aria-label="切换全屏" title="切换全屏"
            onClick={fullscreen}>{full ? <Minimize /> : <Maximize />}</Button>}
          <Button variant="ghost" aria-label="退出漫游，回到原处" title="退出漫游，回到原处 Esc" onClick={onClose}><X /></Button>
        </div>
      </div>

      <div ref={stage} className="rm-stage">
        <div data-ghosts aria-hidden />
        {scene.items.map((m, i) => <Frame key={m.id} item={m} scene={scene} source={sources[i]!} playing={playing}
          inspect={inspect} reduced={reduced} rate={rate} saved={saved.some(s => s.id === m.id)}
          onActivate={() => { if (!inspect) active.current = m; }}
          onInspect={() => {
            if (inspect) togglePlay();
            else { active.current = m; setInspect(m); setRunning(false); }
          }}
          onMute={mute} onStash={() => onStash(m)} />)}
      </div>

      <div className="rm-deck">
        <div className="rm-info">
          <div className="rm-title" title={title}>{title}</div>
          <div className="rm-credit"><span>{String(scene.seq + 1).padStart(3, '0')}</span>
            <span>{inspect ? '细看 · 已暂停' : captions[scene.kind]}</span></div>
        </div>
        <div className="rm-move">
          <Button variant="ghost" disabled={!deck.pos} aria-label="上一幕" title="上一幕 ←" onClick={() => move(false)}><SkipBack /></Button>
          <Button variant="ghost" ref={playButton} className="rm-play" aria-label={toggleTitle} title={toggleTitle + ' 空格'}
            onClick={togglePlay}>{playing ? <Pause /> : <Play />}</Button>
          <Button variant="ghost" aria-label="下一幕" title="下一幕 →" onClick={() => move(true)}><SkipForward /></Button>
        </div>
        <div className="rm-tools">
          <Button variant="ghost" aria-label={muteTitle} title={muteTitle} aria-pressed={sound}
            onClick={() => setSound(!sound)}>{sound ? <Volume2 /> : <VolumeX />}</Button>
          <Button variant="ghost" className="rm-rate" aria-label={'切换节奏，当前' + name}
            title={'切换节奏，当前' + name} onClick={() => setTempo((tempo + 1) % tempos.length)}>{name}</Button>
          <Button variant="ghost" className="rm-mix" aria-label={modeTitle} title={modeTitle} aria-pressed={!deck.single}
            disabled={audioOnly} onClick={toggleMode}>{deck.single ? <ImageIcon /> : <Columns2 />}<span>{deck.single ? '单片' : '合映'}</span></Button>
        </div>
        <div className="rm-time" aria-hidden><div ref={bar} /></div>
      </div>
    </section>
  );
}
