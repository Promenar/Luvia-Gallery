import {
  cloneElement,
  isValidElement,
  useEffect,
  useLayoutEffect,
  useMemo,
  useContext,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { flushSync } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useRouterState, useParams } from '@tanstack/react-router';
import { toast } from 'sonner';
import type { User, MediaItem } from '@luvia/contracts';
import { call } from '@/lib/api';
import { useUser } from '@/stores/session';
import { openViewer, useViewer, type ViewerScope } from '@/stores/viewer';
import { Cover } from './home/Cover';
import { createSelections, nextOpening, sequenceFrom, sampleSelection, type Selection } from './home/selection';
import { useStudio } from '@/shell/overlays';
import type { Place } from './library/model';
import { Field } from './Field';
import { Jump, type Panel } from './Jump';
import { getWindow, type WindowQuery } from './windows';
import { seed } from './engine';
import { Library } from './library/Library';
import { LibraryDialog } from './library/Panels';
import { useActions } from './library/actions';
import { LibraryAccount, useLibraryQuery } from './library/data';
import { Roam } from './roam/Roam';

type Session = { scope: ViewerScope; fromLibrary?: boolean; getMore?: (signal: AbortSignal) => Promise<MediaItem[]> };
type Origin = { path?: string; target?: MediaItem; place?: Place };

// 退出过渡期间保留上一帧，但立即让出焦点和键盘控制。
function Layer({ active, front, children }: { active: boolean; front: boolean; children: ReactNode }) {
  const [mounted, mount] = useState(active);
  const last = useRef(children);
  useLayoutEffect(() => {
    if (active)
      last.current =
        isValidElement<{ suspended: boolean }>(children) && children.type === Roam
          ? cloneElement(children, { suspended: true })
          : children;
  }, [active, children]);
  useLayoutEffect(() => {
    if (active) {
      mount(true);
      return;
    }
    const id = setTimeout(() => mount(false), matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 230);
    return () => clearTimeout(id);
  }, [active]);
  if (!mounted && !active) return null;
  return (
    <div className="lv-layer" data-active={active} style={{ zIndex: front ? 30 : 20 }} inert={!front || !active}>
      {active ? children : last.current}
    </div>
  );
}

export default function DiscoverPage() {
  const user = useUser();
  const route = useRouterState({ select: (s) => s.location.pathname });
  if (!user) return null;
  const owner = JSON.stringify([user.id, user.role, user.allowedPaths]);
  return (
    <LibraryAccount.Provider key={owner} value={owner}>
      {/* 多个地址复用此组件，切换入口时清除上一路由的覆盖层，目录内翻页仍保留。 */}
      <Workspace key={route} user={user} />
    </LibraryAccount.Provider>
  );
}
function Workspace({ user }: { user: User }) {
  const { pathname, search } = useRouterState({ select: (s) => s.location });
  const folderRoute = pathname === '/folders';
  const direct = folderRoute || pathname === '/favorites' || pathname === '/albums' || pathname.startsWith('/albums/');
  const { albumId } = useParams({ strict: false });
  const initialPlace: Place | undefined = folderRoute
    ? undefined
    : pathname === '/favorites'
      ? { kind: 'favorites' }
      : albumId
        ? { kind: 'album', id: albumId }
        : { kind: 'albums' };
  const navigate = useNavigate();
  const viewer = useViewer((s) => s.open);
  const [origin, show] = useState<Origin | null>(direct ? { path: search.path } : null);
  const [session, play] = useState<Session | null>(null);
  const [inFront, bring] = useState(false);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [target, focus] = useState<MediaItem>();
  const [targetGroup, pin] = useState<Selection>();
  const [cover, setCover] = useState(pathname === '/');
  const [hasField, setHasField] = useState(!cover);
  const [chosen, choose] = useState(false);
  const [index, setIndex] = useState(0);
  const inputRef = useRef<((event: Event) => void) | null>(null);
  const studio = useStudio((s) => s.open);
  const owner = useContext(LibraryAccount);
  const prefs = user.preferences.home;
  const opening = useRef<number | null>(null);
  const [scene, setScene] = useState(0);
  useEffect(() => {
    if (cover && opening.current === null) {
      opening.current = nextOpening();
      setScene(opening.current);
    }
  }, [cover]);
  const candidates = useQuery({
    // 与资料库共用接口失效前缀，收藏变化后会在返回封面时重新抽取。
    queryKey: [
      'listMedia',
      null,
      { scope: prefs.heroSource === 'favorites' ? 'favorites' : 'all' },
      'home-selection',
      owner,
      prefs.heroSource,
      prefs.heroFolder,
    ],
    queryFn: ({ signal }) => sampleSelection(prefs, signal),
    enabled: cover && !studio && !origin && !viewer && !session,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });
  const groups = useMemo(
    () => createSelections(candidates.isError ? [] : (candidates.data ?? []), scene),
    [candidates.isError, candidates.data, scene],
  );
  const slot = index < groups.length ? index : 0;
  const current = groups[slot];
  const resume = hasField && !chosen;
  const [saved, save] = useState<MediaItem[]>([]);
  const stashRef = useRef(saved);
  // 画布保有独立的抽样窗口。文件移入回收站后淘汰旧窗口，暂停中的漫游也不能再引用它。
  const [fieldRevision, resetField] = useState(0);
  function removeLocalMedia(ids: Set<string>) {
    stashRef.current = stashRef.current.filter(m => !ids.has(m.id));
    save(stashRef.current);
    if (target && ids.has(target.id)) focus(undefined);
    if (targetGroup?.items.some(m => ids.has(m.id))) pin(undefined);
    if (origin?.target && ids.has(origin.target.id)) show({ path: origin.target.folder });
    if (session) { play(null); bring(false); }
    resetField(n => n + 1);
  }
  const likes = useRef(new Map<string, boolean>());
  const actions = useActions(
    user,
    () => {},
    (items, value) => {
      items.forEach((m) => likes.current.set(m.id, value));
    },
  );
  const albums = useLibraryQuery('listAlbums', {}, actions.popup?.kind === 'album');
  const locked = viewer || !!panel || !!actions.popup || studio;
  const libraryFront = !!origin && (!session || inFront);
  const roaming = !!session && !libraryFront;
  const id = folderRoute ? search.target : pathname === '/explore' ? search.focus : undefined;
  useEffect(() => {
    if (!id) return;
    const abort = new AbortController();
    void call('mediaDetail', { params: { id }, signal: abort.signal })
      .then((m) => {
        if (abort.signal.aborted) return;
        if (direct) show({ path: m.folder, target: m });
        else {
          pin(undefined);
          focus(m);
        }
      })
      .catch(() => {
        if (!abort.signal.aborted) toast.error('媒体已移走或无法访问');
      });
    return () => abort.abort();
  }, [id, direct]);
  function library(path?: string, item?: MediaItem) {
    setPanel(null);
    if (direct && !folderRoute && !session) {
      void navigate({ to: '/folders', search: { path, target: item?.id } });
      return;
    }
    show({ path, target: item ? { ...item } : undefined });
    bring(!!session);
    if (folderRoute) void navigate({ to: '/folders', search: { path, target: item?.id }, replace: true });
  }
  function destination(to: string, album?: string) {
    if (direct) return false;
    if (to === '/' || to === '/explore') {
      play(null);
      show(null);
      bring(false);
      if (to === '/') openCover();
      else enter();
      return true;
    }
    if (to === '/albums' || to === '/favorites') {
      show({ place: album ? { kind: 'album', id: album } : { kind: to === '/albums' ? 'albums' : 'favorites' } });
      bring(!!session);
      return true;
    }
    return false;
  }
  function openCover() {
    choose(false);
    setCover(true);
  }
  function enter(event?: Event, dismiss = false) {
    if (event && (direct || locked || origin || session)) return;
    const step = () => {
      if (cover && !resume && current && (!dismiss || !hasField)) {
        pin(current);
        focus({ ...current.items[0]! });
      }
      setHasField(true);
      setCover(false);
    };
    if (event) {
      // 先解除画布暂停态，再交接本次手势的第一帧及仍在封面上的惯性事件。
      if (cover) flushSync(step);
      inputRef.current?.(event);
    } else step();
  }
  function reveal(m: MediaItem) {
    library(m.folder, m);
  }
  function closeLibrary() {
    if (roaming || inFront) {
      bring(false);
      return;
    }
    if (direct) {
      void navigate({ to: '/' });
      return;
    }
    show(null);
  }
  function locate(m: MediaItem) {
    setPanel(null);
    play(null);
    bring(false);
    if (direct) {
      void navigate({ to: '/explore', search: { focus: m.id } });
      return;
    }
    show(null);
    pin(undefined);
    setHasField(true);
    setCover(false);
    focus({ ...m });
  }
  function stash(m: MediaItem) {
    const previous = stashRef.current;
    const exists = previous.some((i) => i.id === m.id);
    const items = exists ? previous.filter((i) => i.id !== m.id) : [m, ...previous];
    stashRef.current = items;
    save(items);
    if (!useViewer.getState().open) toast(exists ? '已移出暂存' : '已暂存 ' + m.name, { duration: 1400 });
  }
  function view(scope: ViewerScope, index: number, edit = false) {
    openViewer(scope, index, {
      discover: { edit, reveal, stash, saved: (m) => stashRef.current.some((i) => i.id === m.id), locate },
    });
  }
  function more(m: MediaItem) {
    actions.setPopup({ kind: 'more', item: { ...m, favorite: likes.current.get(m.id) ?? m.favorite } });
  }
  function globalRoam(items: MediaItem[], query: WindowQuery) {
    bring(false);
    play({
      scope: { label: '畅游', items },
      getMore: async (signal) => {
        const groups = await getWindow({ ...query, seed: seed(), position: Math.random() }, signal);
        return groups.flatMap((g) => g.items);
      },
    });
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (
        locked ||
        e.defaultPrevented ||
        e.isComposing ||
        document.querySelector('[data-slot="dialog-content"],.lv06-library[data-local-overlay]:not([inert] *)')
      )
        return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPanel('search');
      } else if (e.key === 'Escape' && libraryFront) {
        e.preventDefault();
        closeLibrary();
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  return (
    <>
      {!direct && (
        <Field key={fieldRevision}
          paused={cover || !!origin || !!session || locked}
          onHome={openCover}
          inputRef={inputRef}
          targetGroup={targetGroup}
          saved={saved}
          target={target}
          stash={stash}
          more={more}
          view={(g, i) => view({ label: '畅游', items: g.items }, i)}
          panel={setPanel}
          library={() => library()}
          roam={globalRoam}
        />
      )}
      {!direct && (
        <Cover
          open={cover}
          active={cover && !locked && !origin && !session}
          resume={resume}
          groups={groups}
          index={slot}
          status={candidates.isError ? 'error' : candidates.isPending ? 'loading' : groups.length ? 'ready' : 'empty'}
          onRetry={() => void candidates.refetch()}
          onChange={(i, auto) => {
            setIndex(i);
            if (!auto) choose(true);
          }}
          onEnter={enter}
          onDismiss={() => enter(undefined, true)}
          onView={(i) => {
            if (current) view({ label: current.title, items: current.items }, i);
          }}
          onPlay={() => {
            if (!current) return;
            const items = sequenceFrom(groups, slot);
            if (prefs.heroSource === 'favorites' || prefs.heroSource === 'folder')
              play({ scope: { label: current.title, items } });
            else globalRoam(items, { type: 'all', seed: seed(), pack: true, position: Math.random() });
          }}
          onOpen={(dest) => {
            if (dest === 'search') setPanel('search');
            else if (dest === 'folders') library(current?.items[0]?.folder, current?.items[0]);
            else destination('/' + dest);
          }}
        />
      )}
      <Layer active={!!origin} front={libraryFront && !locked}>
        {origin && (
          <Library
            initialPath={folderRoute ? search.path : origin.path}
            initialPlace={direct ? initialPlace : origin.place}
            target={origin.target}
            saved={saved}
            onStash={stash}
            returnLabel={inFront ? '返回漫游' : direct || cover ? '返回封面' : '返回畅游'}
            onClose={closeLibrary}
            onMediaMoved={removeLocalMedia}
            onMediaRestored={() => resetField(n => n + 1)}
            onAlbumRemoved={(id) => {
              if (id === albumId) void navigate({ to: '/albums', replace: true });
            }}
            onLocate={locate}
            onRoam={(scope) => {
              bring(false);
              play({ scope, fromLibrary: true });
            }}
            onView={view}
            onSearch={() => setPanel('search')}
            onPathChange={(path) => {
              if (folderRoute) void navigate({ to: '/folders', search: { path }, replace: true });
            }}
          />
        )}
      </Layer>
      <Layer active={!!session} front={roaming && !locked}>
        {session && (
          <Roam
            {...session}
            suspended={!roaming || locked}
            saved={saved}
            onStash={stash}
            onClose={() => {
              if (!session.fromLibrary) show(null);
              play(null);
              bring(false);
            }}
            onLocate={locate}
            onReveal={reveal}
            onMore={more}
          />
        )}
      </Layer>
      <Jump
        onDestination={destination}
        panel={panel}
        close={() => setPanel(null)}
        saved={saved}
        locate={locate}
        stash={stash}
        reveal={reveal}
        folder={(path) => library(path)}
      />
      <LibraryDialog
        steps={[]}
        open={() => {}}
        albums={albums.data?.albums ?? []}
        commands={{
          actions,
          saved,
          onStash: stash,
          onLocate: locate,
          reveal,
          view: (m, edit) => view({ label: '畅游', items: [m] }, 0, edit),
          location: (m) => m.folder,
        }}
      />
    </>
  );
}
