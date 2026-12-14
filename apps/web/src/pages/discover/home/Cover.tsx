import { useCallback, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { Album, ArrowLeft, ArrowRight, ArrowUpRight, FolderOpen, Heart, Pause, Play, RefreshCw, Search } from 'lucide-react';
import { BrandMark } from '@/components/BrandMark';
import { Button } from '@/components/kit/button';
import { useReducedMotion } from '@/theme/useReducedMotion';
import { Picture } from '../library/Media';
import type { Selection } from './selection';
import { Backdrop, Print } from './Scenes';
import { useCoverInput } from './useCoverInput';
import './cover.css';

interface Props {
  open: boolean;
  active: boolean;
  resume: boolean;
  groups: Selection[];
  index: number;
  status: 'loading' | 'ready' | 'empty' | 'error';
  onRetry: () => void;
  onChange: (index: number, automatic: boolean) => void;
  onEnter: (event?: Event) => void;
  onDismiss: () => void;
  onView: (index: number) => void;
  onPlay: () => void;
  onOpen: (dest: 'folders' | 'albums' | 'favorites' | 'search') => void;
}

const links = [
  ['coverFolders', 'folders', '文件夹', FolderOpen],
  ['coverAlbums', 'albums', '相册', Album],
  ['coverLiked', 'favorites', '收藏', Heart],
  ['coverSearch', 'search', '查找与跳转', Search],
] as const;
const dwell = [14200, 10800, 13900, 12300, 11700, 15200, 13900];
const pad = (n: number) => String(n).padStart(2, '0');

function Contact({ groups, index, onChange }: Pick<Props, 'groups' | 'index' | 'onChange'>) {
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = strip.current!;
    const center = () => {
      const total = el.children.length;
      const narrow = getComputedStyle(el).getPropertyValue('--strip-window').trim() === '1';
      const visible = narrow ? Math.min(total, Math.max(3, Math.floor((el.clientWidth + 3) / 47))) : total;
      const start = Math.max(0, Math.min(total - visible, index - Math.floor(visible / 2)));
      el.style.setProperty('--visible', String(visible));
      el.style.setProperty('--from', String(start));
      const buttons = el.querySelectorAll('button');
      const focused = document.activeElement;
      buttons.forEach((button, i) => {
        button.inert = i < start || i >= start + visible;
      });
      if (focused instanceof HTMLElement && el.contains(focused) && focused.inert) {
        buttons[index]?.focus({ preventScroll: true });
      }
    };
    center();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(center);
    observer.observe(el);
    return () => observer.disconnect();
  }, [groups, index]);
  return (
    <div id="contact" ref={strip} role="group" aria-label="切换选集">
      {groups.map((group, i) => (
        <Button key={group.scene} title={group.title} aria-label={'切换到' + group.title} aria-pressed={i === index}
          onClick={() => { if (i !== index) onChange(i, false); }}>
          <Picture item={group.items[0]!} />
        </Button>
      ))}
    </div>
  );
}

export function Cover(props: Props) {
  const { open, groups, index, status, onChange, onEnter, onPlay } = props;
  const root = useRef<HTMLElement>(null);
  const active = open && props.active;
  const group = status === 'ready' ? groups[index] : undefined;
  const count = group ? groups.length : 0;
  const reduced = useReducedMotion();
  const [running, setRunning] = useState(!reduced);
  const [visible, setVisible] = useState(() => !document.hidden);
  const [retained, retain] = useState(open);
  const playing = !!group && active && running && visible;
  const pause = useCallback(() => setRunning(false), []);
  const label = running ? '暂停背景与自动换组' : '播放背景与自动换组';
  const title = group?.title ?? (status === 'loading' ? '正在载入' : status === 'error' ? '读取失败' : '暂无选集');

  const step = (delta: number, automatic = false) => {
    if (count > 1) onChange((index + delta + count) % count, automatic);
  };
  const input = useCoverInput(root, {
    open, active, step, onEnter, onDismiss: props.onDismiss, onPlay: () => { if (group) onPlay(); },
  });
  useLayoutEffect(() => setRunning(!reduced), [reduced]);
  useLayoutEffect(() => {
    if (open || reduced) {
      retain(open);
      return;
    }
    const timer = setTimeout(() => retain(false), 360);
    return () => clearTimeout(timer);
  }, [open, reduced]);
  useLayoutEffect(() => {
    const sync = () => setVisible(!document.hidden);
    const hide = () => setVisible(false);
    document.addEventListener('visibilitychange', sync);
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', sync);
    return () => {
      document.removeEventListener('visibilitychange', sync);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', sync);
    };
  }, []);

  const advance = useEffectEvent(() => step(1, true));
  const scene = group?.scene;
  useLayoutEffect(() => {
    if (!playing || reduced || count < 2 || scene === undefined) return;
    const home = root.current!;
    const interval = dwell[scene] ?? 14000;
    let timer: number;
    function plan() {
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        const focused = document.activeElement;
        if (document.hidden) return;
        if ((focused !== home && focused?.matches(':focus-visible')) ||
          home.querySelector('#triptych:hover, #contact:hover')) {
          plan();
          return;
        }
        advance();
      }, interval);
    }
    const events = ['pointermove', 'pointerdown', 'keydown'];
    for (const type of events) home.addEventListener(type, plan, { passive: true });
    plan();
    return () => {
      clearTimeout(timer);
      for (const type of events) home.removeEventListener(type, plan);
    };
  }, [playing, reduced, count, index, scene]);

  const previous = useRef(index);
  useLayoutEffect(() => {
    const changed = index !== previous.current;
    previous.current = index;
    if (!changed || !open || reduced) return;
    const motion = root.current?.querySelector('#song')?.animate?.(
      [{ opacity: 0, transform: 'translateY(14px)' }, { opacity: 1, transform: 'none' }],
      { duration: 430, easing: 'cubic-bezier(.18,.74,.23,1)' },
    );
    return () => motion?.cancel();
  }, [open, reduced, index]);

  return (
    <section id="coverHome" ref={root} className="lv-cover" aria-label="选集封面" tabIndex={-1}
      data-open={open} data-reduced={reduced} inert={!active} {...input}>
      {(open || retained) && <>
        {group && <Backdrop scene={group.scene} playing={playing} reduced={reduced} onFailure={pause} />}
        <div className="veil" aria-hidden />
        <div id="homeTop">
          <div className="signature"><BrandMark size={33} />Luvia</div>
          <div className="hrow">
            {links.map(([id, dest, text, Icon]) => (
              <Button key={dest} id={id} aria-label={text} title={dest === 'search' ? text + ' ⌘K' : text}
                onClick={() => props.onOpen(dest)}>
                <Icon />{dest !== 'search' && <span>{text}</span>}
              </Button>
            ))}
          </div>
        </div>
        <div id="feature">
          <div id="introText">
            <div className="edition">
              <span>私藏选集</span><b />
              <span id="vol">{count ? pad(index + 1) : '—'}<span>{'  /  ' + pad(count)}</span></span>
            </div>
            <h1 id="song" aria-live="polite" title={title} data-long={Array.from(title).length > 5}>
              <span>{title}</span>
            </h1>
            <div id="choices">
              <Button id="diveIn" onClick={() => onEnter()}>
                <span>{props.resume ? '继续畅游' : '进入畅游'}</span><ArrowUpRight />
              </Button>
              {status === 'error' || status === 'empty' ? (
                <Button onClick={() => props.onRetry()}><RefreshCw /><span>重试</span></Button>
              ) : (
                <Button id="playSet" disabled={!group} title="从这套照片开始自动漫游" onClick={() => onPlay()}>
                  <Play /><span>漫游</span>
                </Button>
              )}
            </div>
          </div>
          <div id="triptych" role="group" aria-label="查看选集照片">
            {[1, 0, 2].map(position => {
              const item = group?.items[position];
              return item && <Print key={position} item={item} position={position} title={title}
                preview={position === 0 && active && visible} reduced={reduced} onView={props.onView} />;
            })}
          </div>
        </div>
        <div id="cut">
          <div className="controls">
            <Button id="beforeSet" disabled={count < 2} aria-label="上一组" title="上一组 ←" onClick={() => step(-1)}>
              <ArrowLeft />
            </Button>
            <Button id="afterSet" disabled={count < 2} aria-label="下一组" title="下一组 →" onClick={() => step(1)}>
              <ArrowRight />
            </Button>
          </div>
          {group && <Contact groups={groups} index={index} onChange={onChange} />}
          <div className="controls">
            <Button id="waterPlay" disabled={!group} aria-label={label} title={label}
              onClick={() => setRunning(v => !v)}>
              {running ? <Pause /> : <Play />}
            </Button>
          </div>
        </div>
      </>}
    </section>
  );
}
