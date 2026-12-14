import { cloneElement, isValidElement, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { toast } from 'sonner';
import type { User, MediaItem } from '@luvia/contracts';
import { call } from '@/lib/api';
import { useUser } from '@/stores/session';
import { openViewer, useViewer, type ViewerScope } from '@/stores/viewer';
import { Field } from './Field';
import { Jump, type Panel } from './Jump';
import { getWindow, type WindowQuery } from './windows';
import { seed } from './engine';
import { Library } from './library/Library';
import { LibraryDialog } from './library/Panels';
import { useActions } from './library/actions';
import { LibraryAccount, useLibraryQuery } from './library/data';
import { Roam } from './roam/Roam';

type Session = { scope: ViewerScope; getMore?: (signal: AbortSignal) => Promise<MediaItem[]> };
type Origin = { path?: string; target?: MediaItem };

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
  if (!user) return null;
  const owner = JSON.stringify([user.id, user.role, user.allowedPaths]);
  return (
    <LibraryAccount.Provider key={owner} value={owner}>
      <Workspace user={user} />
    </LibraryAccount.Provider>
  );
}
function Workspace({ user }: { user: User }) {
  const { pathname, search } = useRouterState({ select: (s) => s.location });
  const direct = pathname === '/folders';
  const navigate = useNavigate();
  const viewer = useViewer((s) => s.open);
  const [origin, show] = useState<Origin | null>(direct ? { path: search.path } : null);
  const [session, play] = useState<Session | null>(null);
  const [inFront, bring] = useState(false);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [target, focus] = useState<MediaItem>();
  const [saved, save] = useState<MediaItem[]>([]);
  const stashRef = useRef(saved);
  const likes = useRef(new Map<string, boolean>());
  const actions = useActions(
    user,
    () => {},
    (items, value) => {
      items.forEach((m) => likes.current.set(m.id, value));
    },
  );
  const albums = useLibraryQuery('listAlbums', {}, actions.popup?.kind === 'album');
  const locked = viewer || !!panel || !!actions.popup;
  const libraryFront = !!origin && (!session || inFront);
  const roaming = !!session && !libraryFront;
  const id = direct ? search.target : search.focus;
  useEffect(() => {
    if (!id) return;
    const abort = new AbortController();
    void call('mediaDetail', { params: { id }, signal: abort.signal })
      .then((m) => {
        if (abort.signal.aborted) return;
        if (direct) show({ path: m.folder, target: m });
        else focus(m);
      })
      .catch(() => {
        if (!abort.signal.aborted) toast.error('媒体已移走或无法访问');
      });
    return () => abort.abort();
  }, [id, direct]);
  function library(path?: string, item?: MediaItem) {
    setPanel(null);
    show({ path, target: item ? { ...item } : undefined });
    bring(!!session);
    if (direct) void navigate({ to: '/folders', search: { path, target: item?.id }, replace: true });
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
        <Field
          paused={!!origin || !!session || locked}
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
      <Layer active={!!origin} front={libraryFront && !locked}>
        {origin && (
          <Library
            initialPath={direct ? search.path : origin.path}
            target={origin.target}
            saved={saved}
            onStash={stash}
            returnLabel={inFront ? '返回漫游' : direct ? '返回回忆' : '返回画布'}
            onClose={closeLibrary}
            onLocate={locate}
            onRoam={(scope) => {
              bring(false);
              play({ scope });
            }}
            onView={view}
            onSearch={() => setPanel('search')}
            onPathChange={(path) => {
              if (direct) void navigate({ to: '/folders', search: { path }, replace: true });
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
              if (session.getMore) show(null);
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
