import { Fragment, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { useNavigate } from '@tanstack/react-router';
import {
  ArrowLeft, ArrowUp, ArrowUpDown, ChevronDown, ChevronLeft, ChevronRight, Copy, Ellipsis, Folder,
  Grid2X2, Heart, Layers, List, PanelLeft, PanelRight, Pin, Play, Search, SquareCheck,
} from 'lucide-react';
import { thumbHashToAverageRGBA } from 'thumbhash';
import { toast } from 'sonner';
import type { MediaItem, MediaListQuery, User } from '@luvia/contracts';
import { call } from '@/lib/api';
import { cn } from '@/lib/cn';
import { BatchCreateDialog } from '@/pages/editor/BatchAutomation';
import { useFolderFavorite } from '@/pages/folders/favorite';
import { useUser } from '@/stores/session';
import type { ViewerScope } from '@/stores/viewer';
import { useActions } from './actions';
import { LibraryAccount, useLibraryData } from './data';
import { Action, badge, FileCard, FolderCard } from './Media';
import { Inspector, LibraryDialog, SelectionBar, type Commands } from './Panels';
import { AlbumTools, RemoveFromAlbum } from './AlbumTools';
import { Sidebar, usePins } from './Sidebar';
import { allowFolder, changePage, directory, initialDesk, num, PAGE_SIZE, placeKey, selectScope, SELECTION_LIMIT, visit, type Desk, type Destination, type Place } from './model';
import { TypeBar } from './TrashDialogs';
import { useTrash } from './useTrash';
import './library.css';
import './library-trash.css';

export interface LibraryProps {
  initialPath?: string;
  initialPlace?: Place;
  onMediaMoved?: (ids: Set<string>) => void;
  onMediaRestored?: () => void;
  onAlbumRemoved?: (id:string)=>void;
  target?: MediaItem;
  saved: MediaItem[];
  onStash: (m: MediaItem) => void;
  onClose: () => void;
  returnLabel: string;
  onLocate: (m: MediaItem) => void;
  onRoam: (scope: ViewerScope) => void;
  onView: (scope: ViewerScope, index: number, edit?: boolean) => void;
  onSearch: () => void;
  onPathChange?: (path: string) => void;
}

export function Library(props: LibraryProps) {
  const user = useUser();
  if (!user) return null;
  const owner = JSON.stringify([user.id, user.role, user.allowedPaths]);
  return (
    <LibraryAccount.Provider key={owner} value={owner}>
      <Browser user={user} {...props} />
    </LibraryAccount.Provider>
  );
}

function tint(hash: string | undefined | null) {
  if (!hash) return undefined;
  try {
    const { r, g, b } = thumbHashToAverageRGBA(Uint8Array.from(atob(hash), (s) => s.charCodeAt(0)));
    return { '--tone': [r, g, b].map((c) => Math.round(c * 255)).join(',') } as CSSProperties;
  } catch { return undefined; }
}

function useNarrow(width: number) {
  const [media] = useState(() => window.matchMedia?.('(max-width:' + width + 'px)'));
  const [matches, setMatches] = useState(media?.matches ?? false);
  useEffect(() => {
    const update = () => setMatches(media.matches);
    media?.addEventListener('change', update);
    return () => media?.removeEventListener('change', update);
  }, [media]);
  return matches;
}

function Browser({ user, initialPath, initialPlace, onAlbumRemoved, onMediaMoved, onMediaRestored, target, saved, onStash, onClose, returnLabel, onLocate,
  onRoam, onView, onSearch, onPathChange }: LibraryProps & { user: User }) {
  const navigate = useNavigate();
  const initial = target ? directory(target.folder) : initialPlace ?? directory(initialPath ?? '');
  const [nav, setNav] = useState(() => {
    const start=initialDesk(initial,target?.id);
    if(initial.kind==='folder' && initial.path && !target)start.now.deep=!!user.preferences?.folderIncludeSubfolders;
    return start;
  });
  // 更换排序只清理依赖排序的游标，保留当前位置、选中项和置顶目录。
  const [sort, setSort] = useState(user.preferences?.mediaSort);
  if (sort !== user.preferences?.mediaSort) {
    setSort(user.preferences?.mediaSort);
    const reset = (desk: Desk): Desk => ({ ...desk, cursors: [], scroll: 0, reverse: false });
    setNav({ past: nav.past.map(reset), now: reset(nav.now), future: nav.future.map(reset) });
  }
  const s = nav.now;
  const { place } = s;
  const path = place.kind === 'folder' ? place.path : undefined;
  const [picking, setPicking] = useState(false);
  const [marks, setMarks] = useState<Map<string, MediaItem>>(() => new Map());
  const [favorites, setFavorites] = useState<Map<string, boolean>>(() => new Map());
  const [hideTree, setHideTree] = useState(false);
  const [hideInfo, setHideInfo] = useState(false);
  const [drawer, setDrawer] = useState<'tree' | 'info' | null>(null);
  const narrow = useNarrow(820);
  const compactInfo = useNarrow(1150);
  const treeOpen = narrow && drawer === 'tree';
  const infoOpen = compactInfo && drawer === 'info';
  const { pins, togglePin } = usePins();
  const folderFavorite = useFolderFavorite();
  const files = useRef<HTMLDivElement>(null);
  const trail = useRef<HTMLDivElement>(null);
  const lib = useRef<HTMLElement>(null);
  const lastInput = useRef({ target, location: placeKey(initial) });
  const restore = useRef<'top' | 'position' | 'target' | 'media' | null>(target ? 'target' : null);
  const loadingRoam = useRef<AbortController | null>(null);
  const visibleSaved = saved.filter((m) => allowFolder(m.folder, user.allowedPaths)).map(withFavorite);
  const data = useLibraryData(s, visibleSaved, user.preferences);
  const { title, steps, up, cards, current, size, items, scope, next, neighbor } = data;
  const active = items.find((m) => m.id === s.focus) ?? items[0];
  const selected = [...marks.values()];
  const actions = useActions(user, clearSelection, updateFavorite);
  const actualPath = current?.path;
  const isRoot = path === '';
  const hasMedia = place.kind !== 'albums' && !isRoot;
  const page = s.cursors.length;
  const canFavorite = !!actualPath && allowFolder(actualPath, user.allowedPaths);
  const total = data.roots.isSuccess ? data.roots.data.nodes.reduce((sum, n) => sum + n.mediaCount, 0) : undefined;
  const albums = data.albums.isSuccess ? data.albums.data.albums : undefined;
  const count = size == null ? num(page * PAGE_SIZE + items.length) + (next ? '+' : '') : num(size);
  const location = (m: MediaItem) => current && m.folder === actualPath
    ? current.breadcrumbs.map(b => b.name).join(' / ') : m.folder.split('/').join(' / ');
  const trash = useTrash(user.role === 'admin', {
    location,
    moved: (ids, failed) => {
      setDrawer(null);
      setMarks(new Map(failed.map(m => [m.id, m])));
      setPicking(failed.length > 0);
      if (!ids.size) return;
      const remaining = items.filter(m => !ids.has(m.id));
      const position = items.findIndex(m => m.id === active?.id);
      update({
        focus: active && ids.has(active.id) ? remaining[Math.min(position, remaining.length - 1)]?.id : active?.id,
        targetId: s.targetId && ids.has(s.targetId) ? undefined : s.targetId,
      });
      onMediaMoved?.(ids);
      if (path && s.targetId && ids.has(s.targetId)) onPathChange?.(path);
    },
    restored: () => onMediaRestored?.(),
  });
  const move = user.role === 'admin' && !!actualPath && place.kind === 'folder' ? trash.ask : undefined;
  const meta = s.kind ? count + ' 项' + badge[s.kind] + '　·　' + (s.deep ? '含子目录' : '当前范围')
    : place.kind === 'albums' ? num(cards.length) + ' 个相册'
    : isRoot ? num(cards.length) + ' 个媒体库　·　共 ' + num(data.total) + ' 项'
    : current && cards.length ? num(current.directMediaCount) + ' 项在本级　·　共 ' + num(data.total) + ' 项'
    : count + ' 项';
  const previous = neighbor(-1);
  const following = neighbor(1);

  function withFavorite(m: MediaItem) {
    const favorite = favorites.get(m.id);
    return favorite === undefined ? m : { ...m, favorite };
  }
  function updateFavorite(changed: MediaItem[], value: boolean) {
    const ids = new Set(changed.map((m) => m.id));
    setFavorites((prev) => {
      const next = new Map(prev);
      ids.forEach((id) => next.set(id, value));
      return next;
    });
    setMarks((prev) => new Map([...prev].map(([id, item]) => [id, ids.has(id) ? { ...item, favorite: value } : item])));
  }
  function clearSelection() {
    setMarks(new Map());
    setPicking(false);
  }
  function cancelSelection() {
    actions.cancelPending();
    clearSelection();
  }
  function mark(entries: MediaItem[], toggle = false) {
    const next = new Map(marks);
    for (const item of entries) {
      if (toggle && next.delete(item.id)) continue;
      next.set(item.id, item);
    }
    if (next.size > SELECTION_LIMIT) { toast.error('一次最多选择 5000 项，请分批操作'); return; }
    setMarks(next);
    setPicking(true);
  }
  function update(changes: Partial<Desk>) {
    setNav((old) => ({ ...old, now: { ...old.now, ...changes } }));
  }
  function open(dest: Destination, targetId?: string) {
    const scroll = files.current?.scrollTop ?? 0;
    const next = visit(nav, scroll, dest, targetId);
    setDrawer(null);
    actions.setPopup(null);
    if (next === nav) return;
    if(typeof dest!=='string' && dest.kind==='folder' && dest.path && !targetId)
      next.now.deep=!!user.preferences?.folderIncludeSubfolders;
    cancelSelection();
    restore.current = targetId ? 'target' : typeof dest === 'string' ? 'position' : 'top';
    setNav(next);
    if (next.now.place.kind === 'folder' && next.now.place.path !== path) onPathChange?.(next.now.place.path);
  }
  function goPage(direction: -1 | 1) {
    const updated = changePage(s, direction, next);
    if (updated === s) return;
    restore.current = 'media';
    update(updated);
  }
  function filter(changes: Partial<Desk>) {
    if (marks.size && ('kind' in changes || 'deep' in changes)) toast('已清除之前的 ' + num(marks.size) + ' 项选择');
    cancelSelection();
    update({ ...changes, cursors: [], focus: undefined, targetId: undefined });
  }

  useLayoutEffect(() => {
    const old = lastInput.current;
    lastInput.current = { target, location:placeKey(initial) };
    if (target && target !== old.target) open(directory(target.folder), target.id);
    else if(old.location!==placeKey(initial)&&placeKey(place)!==placeKey(initial))open(initial);
  }, [target, initialPath, initialPlace]);

  useLayoutEffect(() => {
    if (trail.current) trail.current.scrollLeft = trail.current.scrollWidth;
  }, [title, actualPath]);
  useLayoutEffect(() => {
    const host = files.current;
    if (!host || data.loading || data.mediaLoading) return;
    const mode = restore.current;
    if (!mode) return;
    if (mode === 'target' && !data.failed && !data.lost && active?.id !== s.targetId) return;
    if (mode === 'target' || mode === 'media') {
      const anchor = host.querySelector<HTMLElement>(mode === 'target' ? '.fileCard.active' : '.fileBar');
      if (anchor) {
        const top = anchor.getBoundingClientRect().top - host.getBoundingClientRect().top + host.scrollTop;
        host.scrollTop = Math.max(0, top - (mode === 'media' ? 12 : (host.clientHeight - anchor.offsetHeight) / 2));
      }
    } else host.scrollTop = mode === 'position' ? s.scroll : 0;
    restore.current = null;
  }, [s, active?.id, data.loading, data.mediaLoading, data.failed, data.lost]);

  useEffect(() => {
    loadingRoam.current?.abort();
    return () => loadingRoam.current?.abort();
  }, [s]);
  useEffect(() => {
    if (page && !items.length && !next && !data.loading && !data.failed && !data.mediaLoading && !data.mediaFailed)
      goPage(-1);
  }, [page, items.length, next, data.loading, data.failed, data.mediaLoading, data.mediaFailed]);
  useEffect(() => {
    if (!narrow && drawer === 'tree' || !compactInfo && drawer === 'info') setDrawer(null);
  }, [narrow, compactInfo, drawer]);

  function view(item: MediaItem, edit = false) {
    const index = scope.items.findIndex((m) => m.id === item.id);
    if (index < 0) { toast.error('当前项目已不在此范围内'); return; }
    update({ focus: item.id });
    onView(scope, index, edit);
  }
  async function roam() {
    const selectedScope = selectScope(scope, selected);
    if (selectedScope.items.length && (!page || !selectedScope.query)) { onRoam(selectedScope); return; }
    const restart = page > 0 ? scope.query : undefined;
    if (!restart && (!isRoot || data.mediaFailed || data.mediaLoading || !cards.length)) {
      toast(data.mediaLoading ? '正在读取媒体，请稍候' : current && cards.length && !s.deep ? '本级没有媒体，勾选「含子目录」后可播放下级内容' : '没有可播放的媒体');
      return;
    }
    const query: MediaListQuery = restart ?? { scope: 'all', sort: s.reverse ? 'taken_asc' : 'taken_desc', limit: PAGE_SIZE };
    loadingRoam.current?.abort();
    const controller = new AbortController();
    loadingRoam.current = controller;
    try {
      const first = await call('listMedia', { query, signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!first.items.length) { toast('没有可播放的媒体'); return; }
      onRoam({ ...first, total: restart ? size : data.total, query, label: title });
    } catch {
      if (!controller.signal.aborted) toast.error('无法读取当前范围，请重试');
    }
  }
  const commands: Commands = {
    actions, saved: visibleSaved, onStash, onLocate, view, move, picking, reveal: (m) => open(directory(m.folder), m.id),
    location,
  };
  function keyDown(e: KeyboardEvent) {
    if (actions.popup || actions.batch || trash.active || e.defaultPrevented || e.isComposing) return;
    const key = e.key.toLowerCase();
    if (key === 'escape' && (drawer || picking)) {
      e.preventDefault();
      e.stopPropagation();
      if (drawer) setDrawer(null);
      else cancelSelection();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey || drawer) return;
    if (key === 'delete' && move && !e.repeat && !actions.busy) {
      const source = e.target instanceof Element ? e.target : null;
      const card = source?.closest<HTMLElement>('.fileCard');
      const item = card ? items.find(m => m.id === card.dataset.id) : source?.closest('.inspector') ? active : null;
      if (selected.length) move(selected);
      else if (item && !picking) move([item]);
      else return;
    }
    else if (key === '[' && previous) open(directory(previous));
    else if (key === ']' && following) open(directory(following));
    else if (key === 'backspace') open('back');
    else if (key === 'r') void roam();
    else return;
    e.preventDefault();
    e.stopPropagation();
  }
  // 翻页或切换目录会移除原焦点按钮，键盘事件此时落到文档。隐藏的资料库不接管快捷键。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const host = lib.current;
      if (!host || host.closest('[inert],[hidden],[aria-hidden=true]')) return;
      if (e.target !== document.body && e.target !== document && !host.contains(e.target as Node)) return;
      keyDown(e);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });
  const left = () => narrow ? setDrawer(treeOpen ? null : 'tree') : setHideTree(!hideTree);
  const right = () => compactInfo ? setDrawer(infoOpen ? null : 'info') : setHideInfo(!hideInfo);

  return (
    <section ref={lib} className={cn('lv06-library', { noTree: hideTree, noInfo: hideInfo, treeOpen, infoOpen, picking })}
      role="dialog" aria-label="文件夹和媒体库" aria-modal="true" style={tint(active?.thumbhash)}
      data-local-overlay={actions.popup || actions.batch || trash.active || drawer || picking ? '' : undefined}>
      <div className="libGlow" />
      <div className="libHead hrow">
        <div className="hrow libBrand">
          <Action icon={PanelLeft} label="切换目录树" aria-expanded={narrow ? treeOpen : !hideTree} onClick={left} />
          <strong>Luvia</strong>
        </div>
        <div className="hrow libMove">
          <Action icon={ChevronLeft} className="smallIcon" label="后退" onClick={() => open('back')} disabled={!nav.past.length} />
          <Action icon={ChevronRight} className="smallIcon" label="前进" onClick={() => open('forward')} disabled={!nav.future.length} />
        </div>
        <button type="button" className="findTrigger" onClick={onSearch}>
          <Search /><span>搜索媒体、文件夹或编号</span><kbd>⌘ K</kbd>
        </button>
        <div className="hrow libEnd">
          <Action icon={PanelRight} label="切换详情" aria-expanded={compactInfo ? infoOpen : !hideInfo} onClick={right} />
          <Action className="libExit" autoFocus icon={ArrowLeft} label={returnLabel} caption={returnLabel} onClick={onClose} />
        </div>
      </div>
      <div className="libGrid">
        <button type="button" className="shade" aria-label="收起侧栏" tabIndex={-1} onClick={() => setDrawer(null)} />
        <Sidebar user={user} open={open} place={place} pins={pins} current={actualPath} count={total}
          openTrash={() => { setDrawer(null); trash.openBin(); }} trashCount={trash.count}
          albumCount={albums?.length} savedCount={visibleSaved.length} favoriteCount={place.kind === 'favorites' && !s.kind ? size ?? undefined : undefined} />
        <div className="workspace" inert={treeOpen || infoOpen}>
          <div ref={trail} className="trail hrow">
            {up && <Action icon={ArrowUp} label="上一级" className="smallIcon up" onClick={() => open(up)} />}
            {steps.map((step, i) => <Fragment key={placeKey(step.destination)}>
              {i > 0 && <ChevronRight />}
              <button type="button" className="crumb" onClick={() => open(step.destination)}
                aria-current={i === steps.length - 1 ? 'page' : undefined}>{step.name}</button>
            </Fragment>)}
            {steps.length > 1 && <Action icon={Ellipsis} label="完整目录层级" className="smallIcon pathSteps"
              onClick={() => actions.setPopup({ kind: 'steps' })} />}
            <div className="fill" />
            {actualPath && <Action icon={Copy} label="复制文件夹路径" className="smallIcon" onClick={() => void actions.copy(actualPath)} />}
          </div>
          <div className="files" ref={files} tabIndex={-1}>
            {data.failed ? <div className="empty" role="alert">
              <Folder /><b>位置不存在或无权访问</b>
              <Action icon={Folder} label="返回媒体库" caption="返回媒体库" onClick={() => open(directory(''))} />
              <button type="button" onClick={data.retry}>重试</button>
            </div> : data.loading ? <div className="empty" aria-busy>正在读取…</div> : <>
              <div className="libTitle hrow">
                <div><h1>{title}</h1><div className="libMeta">{meta}</div></div>
                <div className="hrow headTools">
                  {actualPath && <>
                    <Action icon={ChevronLeft} label="上一个同级文件夹" className="framed bySide"
                      disabled={!previous} onClick={() => previous && open(directory(previous))} />
                    <Action icon={ChevronRight} label="下一个同级文件夹" className="framed bySide"
                      disabled={!following} onClick={() => following && open(directory(following))} />
                    <Action icon={Pin} label="置顶文件夹" className={cn('framed', pins.includes(actualPath) && 'lit')}
                      aria-pressed={pins.includes(actualPath)} onClick={() => togglePin(actualPath)} />
                    <Action icon={Heart} label="收藏文件夹" className={cn('framed', current?.favorite && 'lit')}
                      aria-pressed={!!current?.favorite} disabled={!canFavorite || folderFavorite.isPending}
                      onClick={() => folderFavorite.mutate({ path: actualPath, name: title, favorite: !current?.favorite })} />
                  </>}
                  {(place.kind === 'albums'||data.album) && <AlbumTools key={placeKey(place)} album={data.album} leave={()=>{
                    open({kind:'albums'});
                    if (place.kind==='album')onAlbumRemoved?.(place.id);
                  }}/>}
                  {place.kind !== 'albums' && <Action icon={Play} label="漫游当前范围" caption="漫游" className="ivory" onClick={() => void roam()} />}
                </div>
              </div>
              {cards.length > 0 && <>
                <div className="sectionTitle hrow">
                  {place.kind === 'albums' ? '相册' : place.kind === 'favorites' ? '收藏的文件夹' : isRoot ? '全部目录' : '子文件夹'}
                  <small>{num(cards.length)}</small>
                </div>
                <div className="folderGrid">
                  {cards.slice(0, s.shown).map((card) => <FolderCard key={placeKey(card.destination)} card={card} open={open} />)}
                </div>
                {cards.length > s.shown && <Action icon={ChevronDown} label="继续显示" className="framed more"
                  caption={place.kind === 'albums' ? '再显示 12 个相册' : '再显示 12 个文件夹'} onClick={() => update({ shown: s.shown + 12 })} />}
              </>}
              {!cards.length && !hasMedia && <div className="empty"><Folder />{isRoot ? '暂无可浏览的媒体库' : '还没有相册'}</div>}
              {data.likedFailed && <button type="button" onClick={data.retry}>重新读取收藏的文件夹</button>}
              {hasMedia && <>
                <div className="fileBar hrow">
                  <div className="sectionTitle">{s.deep ? '所有层级' : '媒体'}<small>{count}</small></div>
                  <TypeBar kind={s.kind} onKind={kind => { if (kind !== s.kind) filter({ kind }); }} />
                  <div className="hrow barActions">
                    {current && (cards.length > 0 || s.deep) && <Action icon={Layers} label="包含子文件夹" caption="含子目录"
                      aria-pressed={s.deep} className={cn('framed', s.deep && 'lit')} onClick={() => filter({ deep: !s.deep })} />}
                    <Action icon={ArrowUpDown} label={s.reverse ? '恢复正序' : '切换倒序'} className={cn('framed', s.reverse && 'lit')}
                      aria-pressed={s.reverse} onClick={() => filter({ reverse: !s.reverse })} />
                    <Action icon={s.list ? Grid2X2 : List} label={s.list ? '切换网格' : '切换列表'} onClick={() => update({ list: !s.list })} />
                    <Action icon={SquareCheck} label={picking ? '结束选择' : '批量选择'} caption={picking ? '完成' : '选择'}
                      className={cn('framed', picking && 'lit')} onClick={() => picking ? cancelSelection() : setPicking(true)} />
                  </div>
                </div>
                {data.lost && <p role="alert">定位的媒体已移动或无法访问。</p>}
                {data.mediaFailed ? <div className="empty" role="alert">无法读取媒体<button type="button" onClick={data.retry}>重试</button></div>
                  : data.mediaLoading ? <div className="empty" aria-busy>正在读取媒体…</div>
                  : items.length > 0 ? <div className={cn('fileGrid', s.list ? 'list' : 'tiles')}>
                    {items.map((m) => <FileCard showMore={!!move && !picking} item={m} key={m.id} active={active?.id === m.id} checked={marks.has(m.id)}
                      onCheck={() => mark([m], true)} onMore={() => { if (!picking) actions.setPopup({ kind: 'more', item: m }); }}
                      onSelect={(double) => {
                        if (picking) mark([m], true);
                        else if (narrow || active?.id === m.id || double) view(m);
                        else update({ focus: m.id });
                      }} />)}
                  </div> : s.kind ? <div className="empty">
                    <Folder /><b>当前范围内没有{badge[s.kind]}</b>
                    <Action icon={Grid2X2} label="显示全部类型" caption="显示全部类型" onClick={() => filter({ kind: undefined })} />
                  </div> : <div className="empty">
                    <Folder />
                    <b>{current && cards.length && !s.deep ? '媒体分布在子文件夹里' : '这个位置还没有媒体'}</b>
                    {!!current && !!cards.length && !s.deep && <Action icon={Layers} label="查看全部内容" caption="查看全部内容" onClick={() => filter({ deep: true })} />}
                  </div>}
                {(page > 0 || !!next) && <div className="pager hrow">
                  <Action icon={ChevronLeft} label="上一页" disabled={!page} onClick={() => goPage(-1)} />
                  <span>{num(page + 1)}{size !== null && ' / ' + num(Math.max(page + 1, Math.ceil(size / PAGE_SIZE)))}</span>
                  <Action icon={ChevronRight} label="下一页" disabled={!next} onClick={() => goPage(1)} />
                </div>}
              </>}
            </>}
          </div>
          <SelectionBar move={move} extra={data.album?.kind==='manual' ? <RemoveFromAlbum key={data.album.id} id={data.album.id} items={selected} clear={clearSelection}/> : null} selected={selected} actions={actions} cancel={cancelSelection} selectPage={() => mark(items)} />
        </div>
        <Inspector visible={compactInfo ? infoOpen : !hideInfo} title={title} item={active} commands={commands} close={right} />
      </div>
      {trash.controls}
      <LibraryDialog steps={steps} open={open} albums={albums ?? []} commands={commands} />
      {actions.batch && actions.canBatch && <BatchCreateDialog items={actions.batch} onClose={() => actions.setBatch(null)}
        onCreated={() => {
          actions.setBatch(null);
          clearSelection();
          void navigate({ to: '/editor', search: { tab: 'batches' } });
        }} />}
    </section>
  );
}
