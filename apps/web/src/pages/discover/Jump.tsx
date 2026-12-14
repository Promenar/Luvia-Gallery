import { useState, useEffect } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { ArrowUpRight, BookmarkMinus, FolderOpen, Search, X, Album } from 'lucide-react';
import type { MediaItem, SearchSuggest } from '@luvia/contracts';
import { call, ApiError } from '@/lib/api';
import { useIsAdmin } from '@/stores/session';
import { ADMIN_NAV, EDITOR_NAV, PRIMARY_NAV, AppearanceIcon } from '@/shell/nav';
import { Button } from '@/components/kit/button';
import { Input } from '@/components/kit/input';
import { Dialog, DialogContent, DialogTitle } from '@/components/kit/dialog';
import { useStudio } from '@/shell/overlays';
import './field.css';
import { Picture } from './library/Media';

export type Panel = 'search' | 'saved' | 'help';
const empty: SearchSuggest = { folders: [], albums: [], cameras: [], media: [] };
export async function lookup(value: string, signal: AbortSignal): Promise<SearchSuggest> {
  if (value.startsWith('#')) {
    const m = await call('mediaDetail', { params: { id: value.slice(1) }, signal });
    return { ...empty, media: [m] };
  }
  const slash = value.lastIndexOf('/');
  if (slash > 0) {
    if (!value.endsWith('/')) {
      try {
        const exact = await call('resolveMedia', { query: { path: value }, signal });
        return { ...empty, media: [exact] };
      } catch (e) {
        if (!(e instanceof ApiError) || e.status !== 404 || signal.aborted) throw e;
      }
    }
    const path = value.replace(/\/+$/, '');
    const result = await call('folders', { query: { path }, signal });
    return { ...empty, folders: [{ name: path.split('/').at(-1)!, path, mediaCount: result.directMediaCount }] };
  }
  return call('suggest', { query: { q: value.slice(0, 200) }, signal });
}
interface Props {
  panel: Panel | null;
  close: () => void;
  saved: MediaItem[];
  locate: (m: MediaItem) => void;
  stash?: (m: MediaItem) => void;
  onDestination?: (to: string, albumId?: string) => boolean;
  reveal: (m: MediaItem) => void;
  folder: (path: string) => void;
}
export function Jump({ panel, close, saved, locate, stash, reveal, folder, onDestination }: Props) {
  const navigate = useNavigate(),
    admin = useIsAdmin();
  const [last, setLast] = useState<Panel>('search');
  const mode = panel ?? last;
  const [text, set] = useState('');
  const value = text.trim();
  const [result, update] = useState<SearchSuggest>(empty);
  const [pending, wait] = useState(false);
  useEffect(() => {
    if (panel) setLast(panel);
    else set('');
  }, [panel]);
  useEffect(() => {
    update(empty);
    if (!value || panel !== 'search') {
      wait(false);
      return;
    }
    const controller = new AbortController();
    wait(true);
    const id = setTimeout(() => {
      void lookup(value, controller.signal)
        .then((r) => {
          if (!controller.signal.aborted) update(r);
        })
        .catch(() => {})
        .finally(() => {
          if (!controller.signal.aborted) wait(false);
        });
    }, 235);
    return () => {
      clearTimeout(id);
      controller.abort();
    };
  }, [value, panel]);
  const results = mode === 'saved' ? saved : result.media;
  function searchPhotos() {
    close();
    void navigate({ to: '/photos', search: { q: value.slice(0, 200) } });
  }
  function submit() {
    if (results[0]) locate(results[0]);
    else if (result.folders[0]) folder(result.folders[0].path);
    else if (value && !value.startsWith('#') && !value.includes('/')) searchPhotos();
  }
  return (
    <Dialog
      open={!!panel}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent showCloseButton={false} className="df-palette">
        <div className="df-row">
          <DialogTitle>
            {mode === 'search' ? '搜索与跳转' : mode === 'saved' ? '暂存 · ' + saved.length : '畅游操作'}
          </DialogTitle>
          <Button aria-label="关闭" onClick={close}>
            <X />
          </Button>
        </div>
        {mode === 'search' && (
          <Input
            autoFocus
            aria-label="搜索与跳转"
            placeholder="文件名、文件夹、路径或 #媒体 ID"
            value={text}
            onChange={(e) => set(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && !pending) submit();
            }}
          />
        )}
        <div className="df-list">
          {mode === 'help' ? (
            <>
              {[
                ['拖动画布', '平移，松开后聚焦'],
                ['空格 / 换一片', '轻按随机，长按拉远后选图'],
                ['方向键 / 回车', '移动焦点 / 查看原片'],
                ['双指滑动', '横向、纵向或斜向平移'],
                ['滚轮 / 双指捏合', '围绕指针缩放'],
                ['左上角 Luvia', '打开选集封面'],
                ['F / 右键', '暂存 / 更多操作'],
                ['R / 0', '自动漫游 / 还原缩放'],
                ['⌘ K / Ctrl K', '搜索与跳转'],
                ['退格 / ⇧ 退格', '后退 / 前进'],
              ].map(([a, b]) => (
                <div className="df-row" key={a}>
                  <b>{a}</b>
                  {b}
                </div>
              ))}
            </>
          ) : (
            <>
              {mode === 'search' &&
                !value &&
                [...PRIMARY_NAV, ...(admin ? [EDITOR_NAV, ADMIN_NAV] : [])].map(({ icon: Icon, to, label }) => (
                  <Button
                    key={to}
                    onClick={() => {
                      close();
                      if (onDestination?.(to)) return;
                      if (to === '/folders') folder('');
                      else void navigate({ to });
                    }}
                  >
                    <Icon />
                    {label}
                    <ArrowUpRight />
                  </Button>
                ))}
              {mode === 'search' && !value && (
                <Button
                  onClick={() => {
                    close();
                    useStudio.getState().setOpen(true);
                  }}
                >
                  <AppearanceIcon />
                  外观工坊
                  <ArrowUpRight />
                </Button>
              )}
              {mode === 'search' && value && pending && <p>查找中…</p>}
              {mode === 'search' &&
                value &&
                !pending &&
                !results.length &&
                !result.folders.length &&
                !result.albums.length && <p>未找到可访问的项目，请检查名称或路径。</p>}
              {mode === 'saved' && !saved.length && <p>浏览时按 F 或在更多操作里暂存，离开畅游后清空。</p>}
              {mode === 'search' &&
                result.folders.map((f) => (
                  <Button key={f.path} onClick={() => folder(f.path)}>
                    <FolderOpen />
                    <span>
                      {f.name}
                      <small>{f.path}</small>
                    </span>
                  </Button>
                ))}
              {results.map((m) => (
                <div className="df-row" key={m.id}>
                  <Button onClick={() => locate(m)}>
                    <Picture item={m} />
                    <span>
                      {m.name}
                      <small>{m.folder}</small>
                    </span>
                  </Button>
                  <Button aria-label="在文件夹中显示" onClick={() => reveal(m)}>
                    <FolderOpen />
                  </Button>
                  {mode === 'saved' && (
                    <Button aria-label="移出暂存" onClick={() => stash?.(m)}>
                      <BookmarkMinus />
                    </Button>
                  )}
                </div>
              ))}
              {mode === 'search' &&
                result.albums.map((a) => (
                  <Button
                    key={a.id}
                    onClick={() => {
                      close();
                      if (!onDestination?.('/albums', a.id))
                        void navigate({ to: '/albums/$albumId', params: { albumId: a.id } });
                    }}
                  >
                    <Album />
                    {a.name}
                  </Button>
                ))}
              {mode === 'search' && value && !value.startsWith('#') && !value.includes('/') && (
                <Button onClick={searchPhotos}>
                  <Search />
                  在全部照片中搜索
                </Button>
              )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
