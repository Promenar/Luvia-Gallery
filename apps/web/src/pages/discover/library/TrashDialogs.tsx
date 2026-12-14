import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import {
  AudioLines, CheckCheck, ChevronLeft, ChevronRight, Film, Grid2x2, Image, ImageOff,
  RotateCcw, RotateCw, Square, SquareCheck, Trash2, X,
} from 'lucide-react';
import type { MediaItem, MediaType } from '@luvia/contracts';
import { Button } from '@/components/kit/button';
import { Dialog, DialogClose, DialogDescription, DialogOverlay, DialogPortal, DialogTitle } from '@/components/kit/dialog';
import { cn } from '@/lib/cn';
import { Action, AudioArt, badge, Picture } from './Media';
import { num } from './model';
import './trash-dialogs.css';

const typeOptions = [
  { value: undefined, label: '全部', icon: Grid2x2 },
  { value: 'image', label: badge.image, icon: Image },
  { value: 'video', label: badge.video, icon: Film },
  { value: 'audio', label: badge.audio, icon: AudioLines },
] as const;

export function TypeBar({ kind, onKind, disabled }: {
  kind: MediaType | undefined;
  onKind: (type: MediaType | undefined) => void;
  disabled?: boolean;
}) {
  return (
    <div className="kindBar" role="group" aria-label="文件类型">
      {typeOptions.map(({ value, label, icon }) => (
        <Action key={label} icon={icon} label={label} caption={label} className={cn('kind', { current: kind === value })}
          aria-pressed={kind === value} disabled={disabled} onClick={() => onKind(value)} />
      ))}
    </div>
  );
}

function TrashPopup({ open, busy, onClose, initialFocus, label, variant, children }: {
  open: boolean;
  busy: boolean;
  onClose: () => void;
  initialFocus: RefObject<HTMLElement | null>;
  label?: string;
  variant: 'move' | 'bin';
  children: ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={(next, detail) => {
      if (next) return;
      if (busy) detail.cancel();
      else onClose();
    }}>
      <DialogPortal>
        <DialogOverlay className="library-trash-overlay" />
        <DialogPrimitive.Popup className={`library-trash-dialog library-trash-${variant}`} aria-label={label}
          initialFocus={initialFocus}>
          {children}
        </DialogPrimitive.Popup>
      </DialogPortal>
    </Dialog>
  );
}

export function MoveDialog({ items, busy, error, onClose, onConfirm, location }: {
  items: MediaItem[];
  busy: boolean;
  error: string;
  onClose: () => void;
  onConfirm: () => void;
  location: (item: MediaItem) => string;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const last = useRef({ items, error });
  const open = items.length > 0;
  useEffect(() => {
    // 退出动效期间继续展示刚关闭的确认内容。
    if (open) last.current = { items, error };
  }, [open, items, error]);
  useEffect(() => {
    if (open && error && !busy) cancel.current?.focus({ preventScroll: true });
  }, [open, error, busy]);
  const shown = open ? { items, error } : last.current;
  const { length: count } = shown.items;
  const single = shown.items[0];
  const places = new Set(shown.items.map(location));
  const samples = shown.items.slice(0, 3);
  const breakdown = typeOptions.flatMap(({ value, label }) => {
    if (!value) return [];
    const n = shown.items.filter((item) => item.mediaType === value).length;
    return n ? [label + ' ' + num(n)] : [];
  });
  const title = shown.error ? '有文件未移入' : count === 1 ? '将这个文件移入回收站？' : `将 ${num(count)} 个文件移入回收站？`;
  const confirmLabel = busy ? '正在移入…' : shown.error ? '重试未移入项' : '移入回收站';
  return (
    <TrashPopup open={open} busy={busy} onClose={onClose} initialFocus={cancel} variant="move">
      <div className="trash-ask-body">
        <div className="trash-paper-stack" aria-hidden>
          {samples.map((item, index) => (
            <div className="trash-paper" key={item.id}
              style={{ '--stack-offset': index - (samples.length - 1) / 2 } as CSSProperties}>
              <Picture item={item} />
            </div>
          ))}
        </div>
        <DialogTitle className="trash-dialog-title">{title}</DialogTitle>
        <div className="trash-move-summary">
          <b>{count === 1 ? single?.name : breakdown.join('　·　')}</b>
          {!shown.error && <div>{places.size > 1 ? `来自 ${num(places.size)} 个文件夹` : places.values().next().value}</div>}
        </div>
        <DialogDescription className="trash-ask-text" role={shown.error ? 'alert' : undefined}>
          {shown.error || `移入后，所有人的图库都会隐藏${count === 1 ? '这个文件' : '这些文件'}。文件仍占用存储空间，可从回收站还原到原目录。`}
        </DialogDescription>
      </div>
      <div className="trash-prompt-foot">
        <DialogClose disabled={busy} render={<Button ref={cancel} variant="ghost" />}>
          {shown.error ? '关闭' : '取消'}
        </DialogClose>
        <Action className="trash-confirm-move" icon={busy || shown.error ? RotateCw : Trash2}
          label={confirmLabel} caption={confirmLabel} disabled={busy || !open} onClick={onConfirm} />
      </div>
    </TrashPopup>
  );
}

export interface BinRow {
  id: string;
  name: string;
  mediaType: MediaType;
  location: string;
  removedAt: number;
  thumbnail?: string;
  problem?: string;
}

const clockFormat = new Intl.DateTimeFormat('zh-CN', { hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' });

function removalTime(timestamp: number) {
  const date = new Date(timestamp);
  return date.toDateString() === new Date().toDateString() ? '今天 ' + clockFormat.format(date) : dateFormat.format(date);
}

function BinThumbnail({ row }: { row: BinRow }) {
  const [failed, setFailed] = useState<string>();
  if (row.mediaType === 'audio') return <AudioArt className="trash-bin-thumb" name={row.name} />;
  const Fallback = row.mediaType === 'video' ? Film : ImageOff;
  return row.thumbnail && row.thumbnail !== failed ? (
    <img className="trash-bin-thumb" alt="" draggable={false} decoding="async" loading="lazy"
      src={row.thumbnail} onError={() => setFailed(row.thumbnail)} />
  ) : (
    <span className="trash-bin-thumb trash-bin-placeholder" aria-hidden><Fallback /></span>
  );
}

export function BinDialog({
  open, onClose, rows, total, loading, busy, error, message, onRetry,
  kind, onKind, onRestore, hasNext, hasPrev, onPage,
}: {
  open: boolean;
  onClose: () => void;
  rows: BinRow[];
  total: number;
  loading: boolean;
  busy: boolean;
  error: string;
  message: string;
  onRetry: () => void;
  kind: MediaType | undefined;
  onKind: (type: MediaType | undefined) => void;
  onRestore: (ids: string[]) => void;
  hasNext: boolean;
  hasPrev: boolean;
  onPage: (step: 1 | -1) => void;
}) {
  const close = useRef<HTMLButtonElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const wasBusy = useRef(false);
  const binId = useId();
  const [selection, setSelection] = useState<Set<string>>(() => new Set());
  const picked = rows.filter((row) => selection.has(row.id)).map((row) => row.id);
  const all = rows.length > 0 && picked.length === rows.length;
  const paged = hasPrev || hasNext;
  const settling = busy || loading;
  const unavailable = settling || Boolean(error);
  const EmptyIcon = typeOptions.find(({ value }) => value === kind)?.icon ?? Trash2;

  function clearSelection() {
    setSelection(new Set());
    if (scroll.current) scroll.current.scrollTop = 0;
  }
  useEffect(clearSelection, [open, kind]);

  useEffect(() => {
    if (open && wasBusy.current && !busy) {
      const next = scroll.current?.querySelector<HTMLButtonElement>('.trash-restore-one:not(:disabled)') ?? close.current;
      next?.focus({ preventScroll: true });
    }
    wasBusy.current = open && busy;
  }, [open, busy]);

  useEffect(() => {
    if (loading) return;
    const ids = new Set(rows.map(({ id }) => id));
    setSelection((previous) => {
      const remaining = [...previous].filter((id) => ids.has(id));
      return remaining.length === previous.size ? previous : new Set(remaining);
    });
  }, [loading, rows]);

  function toggle(id: string) {
    setSelection((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function page(step: 1 | -1) {
    clearSelection();
    onPage(step);
  }

  return (
    <TrashPopup open={open} busy={busy} onClose={onClose} initialFocus={close} label="回收站" variant="bin">
      <header className="trash-bin-head">
        <div>
          <DialogTitle className="trash-dialog-title">回收站</DialogTitle>
          <span className="trash-bin-total">{num(total)} 项</span>
        </div>
        <DialogClose disabled={busy} render={<Button ref={close} variant="ghost" size="icon" className="trash-bin-close"
          aria-label="关闭回收站" title="关闭回收站" />}>
          <X aria-hidden />
        </DialogClose>
      </header>
      <div className="trash-bin-bar">
        <TypeBar kind={kind} disabled={busy} onKind={(type) => {
          if (type === kind) return;
          clearSelection();
          onKind(type);
        }} />
        <Action icon={all ? CheckCheck : Square} label={all ? '取消全选' : '全选'} caption={all ? '取消全选' : '全选'}
          className="trash-bin-check-all" disabled={unavailable || !rows.length}
          onClick={() => setSelection(all ? new Set() : new Set(rows.map(({ id }) => id)))} />
      </div>
      <div className="trash-bin-list" ref={scroll} aria-busy={settling}>
        {error ? (
          <div className="trash-bin-empty">
            <b role="alert">{error}</b>
            <Action icon={RotateCw} label="重试" caption="重试" disabled={settling} onClick={onRetry} />
          </div>
        ) : rows.length ? rows.map((row, index) => {
          const checked = selection.has(row.id);
          const Mark = checked ? SquareCheck : Square;
          const noteId = `${binId}-note-${index}`;
          const locationId = `${binId}-location-${index}`;
          return (
            <div className={cn('trash-bin-line', { 'is-checked': checked })} key={row.id}>
              <Button variant="ghost" type="button" className="trash-bin-check" aria-label={'选择 ' + row.name}
                aria-describedby={`${locationId} ${noteId}`} aria-pressed={checked} disabled={unavailable} onClick={() => toggle(row.id)}>
                <Mark aria-hidden />
                <BinThumbnail row={row} />
                <span className="trash-bin-meta">
                  <b title={row.name}>{row.name}</b>
                  <small id={locationId} title={row.location}>{row.location}</small>
                  <small id={noteId} className={cn('trash-bin-when', { 'has-problem': row.problem })}>
                    {row.problem || `${badge[row.mediaType]}　·　${removalTime(row.removedAt)} 移入`}
                  </small>
                </span>
              </Button>
              <Action icon={RotateCcw} label={'还原 ' + row.name} caption="还原" className="trash-restore-one"
                aria-describedby={row.problem ? noteId : undefined} disabled={unavailable} onClick={() => onRestore([row.id])} />
            </div>
          );
        }) : (
          <div className="trash-bin-empty">
            {loading ? <b>正在读取回收站…</b> : <>
              {kind ? <EmptyIcon aria-hidden /> : <Trash2 aria-hidden />}
              <b>{kind ? `回收站内没有${badge[kind]}` : '回收站是空的'}</b>
              <span>{kind ? '切换类型查看其他文件' : '从文件夹移入的文件会显示在这里'}</span>
            </>}
          </div>
        )}
      </div>
      <footer className="trash-bin-foot">
        <div className="trash-bin-page-slot" data-visible={paged} aria-hidden={!paged} inert={!paged}>
          <nav className="trash-bin-pages" aria-label="回收站分页">
            <Action icon={ChevronLeft} label="上一页" className="trash-bin-page" disabled={unavailable || !hasPrev} onClick={() => page(-1)} />
            <Action icon={ChevronRight} label="下一页" className="trash-bin-page" disabled={unavailable || !hasNext} onClick={() => page(1)} />
          </nav>
        </div>
        <div className="trash-bin-foot-actions">
          <span role="status">{message || '文件将还原到原位置，同名文件会保留在回收站。'}</span>
          <Action icon={busy ? RotateCw : RotateCcw} label="还原所选"
            caption={'还原所选' + (picked.length ? ' ' + num(picked.length) : '')}
            className="trash-restore-some" disabled={unavailable || !picked.length} onClick={() => onRestore(picked)} />
        </div>
      </footer>
    </TrashPopup>
  );
}
