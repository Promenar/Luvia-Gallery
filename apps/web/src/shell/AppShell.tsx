import { Suspense, useEffect } from 'react';
import { Link, Outlet, useNavigate, useRouterState } from '@tanstack/react-router';
import { ArrowLeft, Palette, Search } from 'lucide-react';
import { startEvents, stopEvents } from '@/lib/events';
import { useUser } from '@/stores/session';
import { useViewer } from '@/stores/viewer';
import { Button } from '@/components/kit/button';
import { Viewer } from '@/viewer/Viewer';
import { AppearanceStudio } from '@/pages/appearance/AppearanceStudio';
import { thumbMemory } from '@/components/media/thumb-memory';
import { Jump } from '@/pages/discover/Jump';
import { useCommandPalette, useStudio } from './overlays';

// 时间线、修复工作台与控制台共用资料库的搜索入口，保留各自的工具栏。
function Tools() {
  const navigate = useNavigate();
  const viewer = useViewer((s) => s.open);
  const { open, setOpen } = useCommandPalette();
  const studio = useStudio();
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!viewer && !studio.open && !e.defaultPrevented && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen(!open);
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [viewer, studio.open, open, setOpen]);
  useEffect(() => () => setOpen(false), [setOpen]);
  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-bg text-fg">
      <header className="flex shrink-0 items-center gap-2 border-b border-line bg-raised px-4 py-2 sm:px-7">
        <Link
          to="/"
          className="inline-flex h-10 items-center gap-2 rounded-[10px] border border-line-2 px-3 text-[13px] hover:bg-accent-soft"
        >
          <ArrowLeft className="size-4" />
          返回封面
        </Link>
        <Button
          variant="outline"
          className="ml-auto h-10 rounded-[10px]"
          onClick={() => setOpen(true)}
          aria-label="搜索与跳转"
        >
          <Search />
          搜索
        </Button>
        <Button
          variant="outline"
          className="size-10 rounded-[10px]"
          onClick={() => studio.setOpen(true)}
          aria-label="外观工坊"
        >
          <Palette />
        </Button>
      </header>
      <main className="luvia-page relative min-h-0 flex-1 overflow-hidden">
        <Outlet />
      </main>
      <Jump
        panel={open ? 'search' : null}
        close={() => setOpen(false)}
        saved={[]}
        locate={(m) => void navigate({ to: '/explore', search: { focus: m.id } })}
        reveal={(m) => void navigate({ to: '/folders', search: { path: m.folder, target: m.id } })}
        folder={(path) => void navigate({ to: '/folders', search: { path } })}
      />
    </div>
  );
}

export function AppShell() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const user = useUser();
  const viewerOpen = useViewer((s) => s.open);
  useEffect(() => {
    startEvents();
    return stopEvents;
  }, []);
  useEffect(
    () => () => {
      thumbMemory.clear();
    },
    [user?.id],
  );
  const tools = ['/photos', '/admin', '/editor'].includes(pathname);
  return (
    <>
      <Suspense fallback={<div className="fixed inset-0 bg-[#090c11]" />}>{tools ? <Tools /> : <Outlet />}</Suspense>
      <AppearanceStudio />
      {viewerOpen && <Viewer />}
    </>
  );
}
