import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { Album, Bookmark, Brush, ChevronRight, Ellipsis, Eye, Folder, FolderOpen, HardDrive, Heart, Images, Pin, Trash2, type LucideIcon } from 'lucide-react';
import type { User } from '@luvia/contracts';
import { ancestorsOf, parentPath } from '@/pages/folders/paths';
import { cn } from '@/lib/cn';
import { LibraryAccount, useLibraryQuery } from './data';
import { Action } from './Media';
import { compact, directory, placeKey, type Place } from './model';

interface RowProps {
  icon: LucideIcon;
  name: string;
  selected?: boolean;
  tail?: ReactNode;
  onClick: () => void;
}

function Row({ icon: Icon, name, selected, tail, onClick }: RowProps) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!selected || !ref.current?.closest('.branch')) return;
    const timer = setTimeout(() => {
      const button = ref.current;
      const scroller = button?.closest('.treeScroll');
      if (!button || !scroller) return;
      const item = button.getBoundingClientRect();
      const visible = scroller.getBoundingClientRect();
      if (item.top < visible.top || item.bottom > visible.bottom) {
        scroller.scrollTop += item.top - visible.top + (item.height - visible.height) / 2;
      }
    }, 270);
    return () => clearTimeout(timer);
  }, [selected]);
  return (
    <button type="button" ref={ref} className={cn('navBranch', selected && 'chosen')} title={name}
      aria-current={selected ? 'page' : undefined} onClick={onClick}>
      <Icon /><span>{name}</span><small>{tail}</small>
    </button>
  );
}

interface BranchProps {
  current?: string;
  expanded: Set<string>;
  toggle: (path: string) => void;
  open: (dest: Place) => void;
}

function Branches({ parent, level, tree }: { parent?: string; level: number; tree: BranchProps }) {
  const [limit, setLimit] = useState(60);
  const [full, setFull] = useState(false);
  const children = useLibraryQuery('folderTree', parent ? { query: { path: parent } } : {});
  if (children.isPending) return <div className="treeHint" aria-busy>正在读取…</div>;
  if (children.isError) return <button type="button" onClick={() => void children.refetch()}>重新读取目录</button>;
  const nodes = children.data.nodes;
  const active = nodes.find((node) => tree.current === node.path || tree.current?.startsWith(node.path + '/'));
  const compacted = parent && active && nodes.length > 6 && !full;
  const shown = compacted && active ? [active] : nodes.slice(0, limit);
  if (active && !shown.includes(active)) shown.push(active);
  return (
    <>
      {shown.map((node) => {
        const expanded = tree.expanded.has(node.path);
        const selected = node.path === tree.current;
        return (
          <div key={node.path}>
            <div className="branch hrow" style={{ paddingLeft: Math.min(7, level) * 12 }}>
              {node.childCount ?
                <Action icon={ChevronRight} label={(expanded ? '收起 ' : '展开 ') + node.name} className="disclose"
                  aria-expanded={expanded} onClick={() => tree.toggle(node.path)} /> : <span className="tw" />}
              <Row icon={level === 0 ? HardDrive : expanded ? FolderOpen : Folder}
                name={node.name} selected={selected} tail={compact(node.mediaCount)} onClick={() => tree.open(directory(node.path))} />
            </div>
            {node.childCount > 0 && <Subtree expanded={expanded} path={node.path} level={level + 1} tree={tree} />}
          </div>
        );
      })}
      {shown.length < nodes.length &&
        <button type="button" className="moreBranches" style={{ marginLeft: Math.min(7, level) * 12 + 24 }}
          onClick={() => compacted ? setFull(true) : setLimit((n) => n + 60)}>
          <Ellipsis />其他目录 · {compact(nodes.length - shown.length)}
        </button>}
    </>
  );
}

function Subtree({ path, level, expanded, tree }: { path: string; level: number; expanded: boolean; tree: BranchProps }) {
  const [mounted, setMounted] = useState(expanded);
  useEffect(() => {
    if (expanded) { setMounted(true); return; }
    if (!mounted) return;
    const timer = setTimeout(() => setMounted(false), 260);
    return () => clearTimeout(timer);
  }, [expanded, mounted]);
  return (
    <div inert={!expanded} className={cn('subTree', expanded && 'open')}>
      <div>{mounted && <Branches parent={path} level={level} tree={tree} />}</div>
    </div>
  );
}

// 置顶仅驻留当前页面会话，按账号和权限分区。展示名称只取自本次可见的同级列表。
const pinnedByAccount = new Map<string, string[]>();
export function usePins() {
  const owner = useContext(LibraryAccount);
  const [pins, setPins] = useState(() => pinnedByAccount.get(owner) ?? []);
  function togglePin(path: string) {
    const next = pins.includes(path) ? pins.filter((p) => p !== path) : [...pins, path];
    pinnedByAccount.set(owner, next);
    setPins(next);
  }
  return { pins, togglePin };
}

function Pinned({ path, current, open }: Pick<BranchProps, 'current' | 'open'> & { path: string }) {
  const parent = parentPath(path);
  const siblings = useLibraryQuery('folderTree', parent ? { query: { path: parent } } : {});
  const pin = siblings.isSuccess && siblings.data.nodes.find((n) => n.path === path);
  return pin ? <Row icon={Pin} name={pin.name} selected={current === path} onClick={() => open(directory(path))} /> : null;
}

interface SidebarProps {
  place: Place;
  current?: string;
  open: (dest: Place) => void;
  pins: string[];
  user: User;
  count?: number;
  albumCount?: number;
  savedCount: number;
  trashCount?: number;
  openTrash: () => void;
  favoriteCount?: number;
}

export function Sidebar({ place, current, open, pins, user, count, albumCount, savedCount, favoriteCount, trashCount, openTrash }: SidebarProps) {
  const navigate = useNavigate();
  const [expanded, setExpanded] = useState(() => new Set(current ? ancestorsOf(current) : []));
  useEffect(() => {
    if (current) setExpanded((prev) => new Set([...prev, ...ancestorsOf(current)]));
  }, [current]);
  function toggle(path: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  }
  const shortcut = (destination: Place, icon: LucideIcon, name: string, total?: number) =>
    <Row name={name} icon={icon} selected={placeKey(place) === placeKey(destination)}
      tail={total !== undefined ? compact(total) : null} onClick={() => open(destination)} />;
  return (
    <aside className="sidebar" aria-label="目录和导航">
      <div className="treeScroll">
        <div className="quickNav">
          {shortcut({ kind: 'all' }, Images, '所有媒体', count)}
          {shortcut({ kind: 'albums' }, Album, '相册', albumCount)}
          {shortcut({ kind: 'favorites' }, Heart, '收藏', favoriteCount)}
          {shortcut({ kind: 'saved' }, Bookmark, '暂存', savedCount)}
          {user.role === 'admin' && <Row name="修复" icon={Brush} onClick={() => void navigate({ to: '/editor', search: { tab: 'batches' } })} />}
          {user.role === 'admin' && <Row name="回收站" icon={Trash2} onClick={openTrash}
            tail={trashCount !== undefined ? compact(trashCount) : undefined} />}
        </div>
        {pins.length > 0 && <div className="pins">
          <div className="treeLabel">置顶位置</div>
          {pins.map((path) => <Pinned key={path} path={path} current={current} open={open} />)}
        </div>}
        <div className="treeLabel"><button type="button" onClick={() => open(directory(''))}>媒体库</button></div>
        <Branches level={0} tree={{ current, expanded, toggle, open }} />
      </div>
      <div className="account"><Eye />{user.role === 'admin' ? '管理员' : '用户'}</div>
    </aside>
  );
}
