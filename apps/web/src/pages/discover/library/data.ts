import { createContext, useContext } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Album, Folder, MediaItem, MediaListQuery, Preferences } from '@luvia/contracts';
import type { ViewerScope } from '@/stores/viewer';
import { call, type CallOptions, type EndpointName } from '@/lib/api';
import { noRetryOnMissing } from '@/pages/folders/favorite';
import { sortFolders } from '@/pages/folders/sortFolders';
import { parentPath } from '@/pages/folders/paths';
import { directory, mediaQuery, PAGE_SIZE, pageItems, type Desk, type Place } from './model';

export const LibraryAccount = createContext('');

// 保留现有的接口失效前缀，另按用户与权限隔离所有目录和媒体的缓存。
export function useLibraryQuery<N extends EndpointName>(name: N, opts: CallOptions<N>, enabled = true) {
  const owner = useContext(LibraryAccount);
  return useQuery({
    queryKey: [name, opts.params ?? null, opts.query ?? null, 'library', owner],
    queryFn: ({ signal }) => call(name, { ...opts, signal }),
    retry: noRetryOnMissing,
    enabled: !!owner && enabled,
  });
}

export interface Card {
  name: string;
  destination: Place;
  count: number;
  cover: MediaItem | null;
}

const directoryCard = (folder: Folder): Card => ({
  destination: directory(folder.path), name: folder.name, count: folder.mediaCount, cover: folder.cover,
});
const albumCard = (album: Album): Card => ({
  destination: { kind: 'album', id: album.id }, name: album.name, count: album.count, cover: album.cover,
});

export interface Step { name: string; destination: Place }

const titles = { all: '所有媒体', saved: '暂存', favorites: '我的收藏', albums: '相册' };
export function useLibraryData(desk: Desk, saved: MediaItem[], prefs?: Preferences) {
  const { place, cursors } = desk;
  const path = place.kind === 'folder' ? place.path : undefined;
  const roots = useLibraryQuery('folderTree', {});
  const parent = parentPath(path ?? '');
  const siblings = useLibraryQuery('folderTree', { query: { path: parent } }, !!parent);
  const levels = (parent ? siblings : roots);
  const peers = levels.isSuccess ? levels.data.nodes : [];
  const index = peers.findIndex((folder) => folder.path === path);
  const neighbor = (direction: -1 | 1) => index === -1 ? undefined : peers[index + direction]?.path;

  const listing = useLibraryQuery('folders', { query: { path: path || undefined } }, path !== undefined);
  const current = path !== undefined && listing.isSuccess ? listing.data : undefined;
  const albums = useLibraryQuery('listAlbums', {});
  const album = place.kind === 'album' && albums.isSuccess ? albums.data.albums.find((a) => a.id === place.id) : undefined;
  const liked = useLibraryQuery('favoriteFolders', {}, place.kind === 'favorites');
  const cards = current ? sortFolders(current.folders, prefs?.folderSort ?? 'modified_desc').map(directoryCard)
    : place.kind === 'albums' && albums.isSuccess ? albums.data.albums.map(albumCard)
    : place.kind === 'favorites' && liked.isSuccess ? liked.data.folders.map(directoryCard) : [];
  if (desk.reverse) cards.reverse();

  const title = place.kind === 'folder' ? current?.breadcrumbs.at(-1)?.name ?? '媒体库'
    : place.kind === 'album' ? album?.name ?? '相册' : titles[place.kind];
  const steps: Step[] = current
    ? current.breadcrumbs.map((b) => ({ name: b.name, destination: directory(b.path) }))
    : place.kind === 'album' ? [{ name: '相册', destination: { kind: 'albums' } }, { name: title, destination: place }]
    : [{ name: title, destination: place }];
  if (current && !steps.length) steps.push({ name: '媒体库', destination: directory('') });
  const up = steps.at(-2)?.destination ?? (path ? directory('') : undefined);
  const total = (current?.directMediaCount ?? 0) + cards.reduce((sum, card) => sum + card.count, 0);
  const page = cursors.length;
  const query = mediaQuery(desk, prefs?.mediaSort);
  const canLoad = (path === undefined || !!current) && (place.kind !== 'album' || !!album);
  const media = useLibraryQuery('listMedia', { query: { ...query, cursor: cursors.at(-1) } }, canLoad && !!query);
  const target = useLibraryQuery('mediaDetail', { params: { id: desk.targetId ?? '' } }, !!current && !!desk.targetId && !page);
  const located = desk.targetId && !page && target.isSuccess ? target.data : undefined;
  const lost = !!desk.targetId && !page && (target.isError || (target.isSuccess && target.data.folder !== path));
  const matching = place.kind === 'saved' ? (desk.kind ? saved.filter((m) => m.mediaType === desk.kind) : saved) : [];
  const savedItems = desk.reverse ? [...matching].reverse() : matching;
  const response = query && canLoad && media.isSuccess ? media.data : undefined;
  const from = page * PAGE_SIZE;
  const entries = response?.items ?? savedItems.slice(from, from + PAGE_SIZE);
  const items = pageItems(desk, entries, located);
  const next = response?.nextCursor ?? (savedItems.length > from + PAGE_SIZE ? String(page + 1) : null);
  // 类型筛选的范围以查询结果为准，不能借用未筛选时的文件夹总数。
  const filteredSize = response?.total ?? (response && !next ? from + entries.length : null);
  const size = desk.kind && query ? filteredSize : current ? desk.deep ? total : current.directMediaCount : album?.count ??
    (place.kind === 'saved' ? savedItems.length : place.kind === 'all' && roots.isSuccess
      ? roots.data.nodes.reduce((sum, row) => sum + row.mediaCount, 0)
      : filteredSize);
  const scope: ViewerScope = place.kind === 'saved' ? { label: title, items: savedItems, total: savedItems.length }
    : { label: title, items, query, nextCursor: next, total: size };
  const loading = path !== undefined && listing.isPending ||
    (place.kind === 'albums' || place.kind === 'album') && albums.isPending;
  const failed = path !== undefined && listing.isError ||
    (place.kind === 'albums' || place.kind === 'album') && albums.isError ||
    place.kind === 'album' && albums.isSuccess && !album;
  return {
    title, steps, up, cards, current, album, albums, roots, neighbor, total, size, items, scope, next, lost, loading, failed,
    mediaLoading: !!query && canLoad && media.isPending,
    mediaFailed: !!query && media.isError,
    likedFailed: place.kind === 'favorites' && liked.isError,
    retry: () => {
      if (path !== undefined) void listing.refetch();
      if (place.kind === 'albums' || place.kind === 'album') void albums.refetch();
      if (place.kind === 'favorites') void liked.refetch();
      if (query && canLoad) void media.refetch();
    },
  };
}
