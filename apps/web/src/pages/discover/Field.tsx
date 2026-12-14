import { useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from 'react';
import { useLibraryQuery } from './library/data';
import {
  ArrowLeft,
  ArrowRight,
  AudioLines,
  Bookmark,
  CircleHelp,
  Film,
  Focus,
  FolderOpen,
  Grid2X2,
  Images,
  Layers,
  Maximize,
  Minus,
  Play,
  Plus,
  Search,
  Shuffle,
} from 'lucide-react';
import { toast } from 'sonner';
import type { MediaItem } from '@luvia/contracts';
import { BrandMark } from '@/components/BrandMark';
import { Button } from '@/components/kit/button';
import { FieldEngine, initialQuery, type FieldStatus } from './engine';
import { gestureEvents } from './gestures';
import type { MediaGroup, WindowQuery } from './windows';
import './field.css';

interface Props {
  paused: boolean;
  saved: MediaItem[];
  target?: MediaItem;
  targetGroup?: MediaGroup;
  onHome: () => void;
  inputRef: RefObject<((event: Event) => void) | null>;
  view: (g: MediaGroup, i: number) => void;
  stash: (m: MediaItem) => void;
  more: (m: MediaItem) => void;
  panel: (id: 'help' | 'search' | 'saved') => void;
  library: () => void;
  roam: (items: MediaItem[], query: WindowQuery) => void;
}
const filters = [
  ['all', '全部', Grid2X2],
  ['image', '图片', Images],
  ['video', '视频', Film],
  ['audio', '音频', AudioLines],
] as const;
export function Field(props: Props) {
  const tip = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null),
    light = useRef<HTMLCanvasElement>(null),
    strip = useRef<HTMLCanvasElement>(null),
    label = useRef<HTMLDivElement>(null);
  const engine = useRef<FieldEngine | null>(null);
  const [state, update] = useState<FieldStatus>({
    query: initialQuery,
    scale: 100,
    depth: true,
    status: 'loading',
    back: false,
    next: false,
    flying: false,
  });
  const [position, setPosition] = useState<number>();
  const [hint, setHint] = useState(true);
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });
  const roots = useLibraryQuery('folderTree', {}, !props.paused);
  const total = roots.data?.nodes.reduce((sum, node) => sum + node.mediaCount, 0);
  useLayoutEffect(() => {
    const field = new FieldEngine(canvas.current!, light.current!, strip.current!, label.current!, tip.current!, {
      view: (g, i) => latest.current.view(g, i),
      more: (m) => latest.current.more(m),
      stash: (m) => latest.current.stash(m),
      update,
    });
    engine.current = field;
    const t = setTimeout(() => setHint(false), 4800);
    const blur = () => field.cancel();
    const el = canvas.current!;
    for (const type of gestureEvents) el.addEventListener(type, field.input, { passive: false });
    window.addEventListener('pointerdown', field.interrupt, true);
    window.addEventListener('keydown', field.interrupt, true);
    window.addEventListener('blur', blur);
    window.addEventListener('pagehide', blur);
    return () => {
      field.close();
      engine.current = null;
      clearTimeout(t);
      for (const type of gestureEvents) el.removeEventListener(type, field.input);
      window.removeEventListener('pointerdown', field.interrupt, true);
      window.removeEventListener('keydown', field.interrupt, true);
      window.removeEventListener('blur', blur);
      window.removeEventListener('pagehide', blur);
    };
  }, []);
  // 封面在同一原生事件内切换前景并转交输入，定位和暂停状态须在提交时生效。
  const { inputRef } = props;
  useLayoutEffect(() => {
    inputRef.current = engine.current!.input;
    return () => {
      inputRef.current = null;
    };
  }, [inputRef]);
  useLayoutEffect(() => {
    if (!props.target) return;
    engine.current?.locate(props.target, props.targetGroup);
    const timer = setTimeout(() => {
      if (!latest.current.paused) canvas.current?.focus({ preventScroll: true });
    }, 250);
    return () => clearTimeout(timer);
  }, [props.target, props.targetGroup]);
  useLayoutEffect(() => {
    const field = engine.current!;
    const sync = () => field.pause(props.paused || document.hidden);
    sync();
    document.addEventListener('visibilitychange', sync);
    const key = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      if ((e.target as HTMLElement)?.closest('input,textarea,select,[contenteditable]')) return;
      if (
        (e.code === 'Space' || e.key === 'Enter') &&
        (e.target as HTMLElement)?.closest('button:focus-visible,a:focus-visible')
      )
        return;
      if (e.type === 'keyup') {
        if (e.code === 'Space') field.release();
        return;
      }
      switch (e.code) {
        case 'Space':
          if (!e.repeat) field.hold();
          break;
        case 'ArrowLeft':
          field.step(-1, 0);
          break;
        case 'ArrowRight':
          field.step(1, 0);
          break;
        case 'ArrowUp':
          field.step(0, -1);
          break;
        case 'ArrowDown':
          field.step(0, 1);
          break;
        case 'Backspace':
          field.history(e.shiftKey);
          break;
        case 'KeyF':
          if (!e.repeat) field.stash();
          break;
        case 'Enter':
          field.open();
          break;
        case 'Escape':
          field.cancel();
          break;
        case 'KeyR': {
          const seq = field.sequence();
          if (!e.repeat && seq.items.length) latest.current.roam(seq.items, seq.query);
          break;
        }
        case 'Digit0':
          field.resetZoom();
          break;
        case 'Minus':
          field.zoom(1 / 1.2);
          break;
        case 'Equal':
          field.zoom(1.2);
          break;
        case 'KeyH':
        case 'Slash':
          latest.current.panel('help');
          break;
        default:
          return;
      }
      e.preventDefault();
    };
    if (!props.paused) {
      window.addEventListener('keydown', key);
      window.addEventListener('keyup', key);
    }
    return () => {
      document.removeEventListener('visibilitychange', sync);
      window.removeEventListener('keydown', key);
      window.removeEventListener('keyup', key);
    };
  }, [props.paused]);
  const point = (e: { clientX: number; clientY: number }) => {
    const r = canvas.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  function start(e: PointerEvent<HTMLElement>) {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setHint(false);
    if (e.currentTarget === canvas.current) engine.current?.down(e.pointerId, point(e));
    else engine.current?.hold();
  }
  const run = () => {
    const seq = engine.current?.sequence();
    if (seq?.items.length) props.roam(seq.items, seq.query);
  };
  const full = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch {
      toast.error('浏览器未允许全屏');
    }
  };
  const pos = position ?? state.query.position;
  return (
    <main className="lv-field" inert={props.paused} aria-label="畅游">
      <div className="df-ambient" style={{ opacity: state.depth && state.status === 'ready' ? 1 : 0 }}>
        <canvas width={42} height={29} ref={light} />
      </div>
      <header>
        <section>
          <Button aria-label="选集封面" className="df-brand" variant="ghost" onClick={props.onHome}>
            <BrandMark size={33} />
            Luvia
          </Button>
          <Button aria-label="文件夹" onClick={props.library}>
            <FolderOpen />
            <span>文件夹</span>
          </Button>
          <Button
            aria-label="搜索与跳转"
            title="搜索与跳转  ⌘ K"
            className="df-find"
            onClick={() => props.panel('search')}
          >
            <Search />
          </Button>
        </section>
        <nav aria-label="媒体类型">
          {filters.map(([type, name, Icon]) => (
            <Button
              key={type}
              aria-pressed={state.query.type === type}
              onClick={() => {
                if (state.query.type !== type) engine.current?.jump({ type });
              }}
            >
              <Icon />
              {name}
            </Button>
          ))}
        </nav>
        <section>
          <Button className="df-primary df-roam" disabled={!state.item} onClick={run}>
            <Play fill="currentColor" />
            漫游
          </Button>
          <Button
            aria-label={state.depth ? '景深，切换到平铺' : '平铺，切换到景深'}
            onClick={() => engine.current?.depth()}
          >
            {state.depth ? <Focus /> : <Grid2X2 />}
            <span>{state.depth ? '景深' : '平铺'}</span>
          </Button>
          <Button aria-label={'暂存 ' + props.saved.length} onClick={() => props.panel('saved')}>
            <Bookmark fill={props.saved.length ? 'currentColor' : 'none'} />
            <span>暂存</span>
            <i>{props.saved.length}</i>
          </Button>
          <Button className="df-plain" aria-label="操作提示" onClick={() => props.panel('help')}>
            <CircleHelp />
          </Button>
          <Button className="df-plain" aria-label="切换全屏" onClick={full}>
            <Maximize />
          </Button>
        </section>
      </header>
      <div className="df-stage" onPointerLeave={() => engine.current?.leave()}>
        <canvas
          ref={canvas}
          aria-label={state.item ? '当前媒体 ' + state.item.name + '，回车查看' : '畅游媒体'}
          tabIndex={0}
          onPointerDown={start}
          onPointerMove={(e) => engine.current?.move(e.pointerId, point(e))}
          onPointerUp={(e) => engine.current?.up(e.pointerId)}
          onPointerCancel={() => engine.current?.cancel()}
          onContextMenu={(e) => {
            e.preventDefault();
            engine.current?.cancel();
            engine.current?.more(point(e));
          }}
        />
        <div className="df-tip" ref={tip} data-show={!!state.over} inert={!state.over}>
          <span>
            {state.over?.name}
            <small>{state.over?.folder.split('/').at(-1)}</small>
          </span>
          <Button
            aria-label="暂存当前项"
            aria-pressed={props.saved.some((m) => m.id === state.over?.id)}
            onClick={() => {
              if (state.over) props.stash(state.over);
            }}
          >
            <Bookmark />
          </Button>
        </div>
        <div className="df-label" ref={label}>
          <span />
          <small />
        </div>
        {state.status !== 'ready' && (
          <div className="df-status" role="status">
            {state.status === 'loading' ? (
              '正在展开…'
            ) : (
              <>
                {state.status === 'empty' ? '这次没有找到媒体' : '无法读取媒体'}
                <Button onClick={() => engine.current?.jump()}>重试</Button>
              </>
            )}
          </div>
        )}
        <div className="df-hint" data-show={state.flying || hint}>
          {state.flying ? '松开，落到选中的画面' : '长按「换一片」拉远，滑动选图'}
        </div>
      </div>
      <footer>
        <section>
          <Button disabled={!state.back} aria-label="后退" onClick={() => engine.current?.history()}>
            <ArrowLeft />
          </Button>
          <Button
            className="df-next"
            disabled={!state.next}
            aria-label="前进"
            onClick={() => engine.current?.history(true)}
          >
            <ArrowRight />
          </Button>
          <Button
            className="df-primary df-shuffle"
            onPointerDown={start}
            onPointerUp={() => engine.current?.release()}
            onPointerCancel={() => engine.current?.cancel()}
            onPointerMove={(e) => engine.current?.aimAt(point(e))}
            onContextMenu={(e) => e.preventDefault()}
            onClick={(e) => {
              if (!e.detail) engine.current?.jump();
            }}
          >
            <Shuffle />
            换一片<kbd>空格</kbd>
          </Button>
        </section>
        <div className="df-seek">
          <div>
            {total?.toLocaleString() ?? '—'}
            <small>媒体库</small>
          </div>
          <label>
            <canvas ref={strip} width={900} height={38} />
            <b style={{ left: pos * 100 + '%' }} />
            <input
              type="range"
              min={0}
              max={1000}
              value={Math.round(pos * 1000)}
              aria-label="跳转到抽样位置"
              onChange={(e) => {
                const value = Number(e.target.value) / 1000;
                setPosition(value);
              }}
              onPointerCancel={() => setPosition(undefined)}
              onPointerUp={(e) => {
                engine.current?.jump({ position: Number(e.currentTarget.value) / 1000 });
                setPosition(undefined);
              }}
              onKeyUp={(e) => {
                if (position !== undefined) {
                  engine.current?.jump({ position: Number(e.currentTarget.value) / 1000 });
                  setPosition(undefined);
                }
              }}
            />
          </label>
        </div>
        <section>
          <Button aria-label="一套一格" aria-pressed={state.query.pack} onClick={() => engine.current?.togglePack()}>
            <Layers />
            <span>{state.query.pack ? '一套一格' : '逐张浏览'}</span>
          </Button>
          <div className="df-zoom">
            <Button disabled={state.scale <= 34} aria-label="缩小" onClick={() => engine.current?.zoom(1 / 1.2)}>
              <Minus />
            </Button>
            <Button className="df-reset" aria-label="还原缩放" onClick={() => engine.current?.resetZoom()}>
              {state.scale}%
            </Button>
            <Button disabled={state.scale >= 220} aria-label="放大" onClick={() => engine.current?.zoom(1.2)}>
              <Plus />
            </Button>
          </div>
        </section>
      </footer>
    </main>
  );
}
