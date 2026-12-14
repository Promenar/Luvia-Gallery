import { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { Album, MediaItem, User } from '@luvia/contracts';
import { mediaUrls } from '@luvia/contracts';
import { toast } from 'sonner';
import { ApiError, call } from '@/lib/api';
import { invalidate } from '@/lib/query';
import { invalidateAlbum } from '@/pages/albums/AlbumDialog';
import { copyTextToClipboard, triggerDownload } from '@/viewer/clipboard';
import { useLibraryQuery } from './data';
import { BATCH_LIMIT } from './model';

export type Popup =
  | { kind: 'steps' }
  | { kind: 'selection'; items: MediaItem[] }
  | { kind: 'more'; item: MediaItem }
  | { kind: 'album'; items: MediaItem[] }
  | { kind: 'copy'; value: string };

const errorText = (error: unknown, fallback: string) => error instanceof ApiError ? error.message : fallback;

async function batchImages(items: MediaItem[], signal: AbortSignal) {
  const images = items.filter((item) => item.mediaType === 'image');
  const result: MediaItem[] = [];
  for (let i = 0; i < images.length; i += 8) {
    signal.throwIfAborted();
    const group = await Promise.all(images.slice(i, i + 8).map((item) =>
      item.source ? item : call('mediaDetail', { params: { id: item.id }, signal })));
    result.push(...group);
  }
  return result;
}

export function useActions(user: User, clear: () => void, patch: (items: MediaItem[], favorite: boolean) => void) {
  const [popup, setPopup] = useState<Popup | null>(null);
  const [batch, setBatch] = useState<MediaItem[] | null>(null);
  const [resolving, setResolving] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const admin = user.role === 'admin';
  const caps = useLibraryQuery('editorCapabilities', {}, admin);
  const models = admin && caps.isSuccess ? caps.data.models.filter((m) => m.available) : [];
  const canBatch = !!caps.data?.write.available && models.some((m) => m.id === 'slbr' && m.features.includes('detect'));
  const canRepair = (item: MediaItem) => item.mediaType === 'image' && !!item.source && models.length > 0;
  const favorite = useMutation({
    mutationFn: ({ items, value }: { items: MediaItem[]; value: boolean }) =>
      call('setFavorite', { body: { ids: items.map((m) => m.id), favorite: value } }),
    onSuccess: ({ updated }, { items, value }) => {
      patch(items, value);
      toast.success((value ? '已收藏 ' : '已取消收藏 ') + updated + ' 项');
    },
    onError: (e) => toast.error(errorText(e, '未能保存收藏，请重试')),
    onSettled: () => { void invalidate('listMedia', 'mediaDetail', 'buckets', 'facets', 'memories'); },
  });
  const album = useMutation({
    mutationFn: async ({ items, name, existing }: { items: MediaItem[]; name?: string; existing?: Album }) => {
      const ids = items.map((m) => m.id);
      if (!existing) return call('createAlbum', { body: { name: name!.trim(), kind: 'manual', ids } });
      await call('addAlbumItems', { params: { id: existing.id }, body: { ids } });
      return existing;
    },
    onSuccess: (result) => {
      invalidateAlbum();
      toast.success('已保存到「' + result.name + '」');
      setPopup(null);
      clear();
    },
    onError: (e) => toast.error(errorText(e, '未能保存相册，请重试')),
  });
  const download = useMutation({
    mutationFn: (items: MediaItem[]) => call('createDownload', { body: { ids: items.map((m) => m.id) } }),
    onSuccess: (ticket) => {
      const link = document.createElement('a');
      link.href = ticket.url;
      link.rel = 'noopener';
      link.download = ticket.fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      toast.success('正在下载 ' + ticket.fileName);
    },
    onError: (e) => toast.error(errorText(e, '打包下载没有开始，请重试')),
  });
  async function prepareBatch(items: MediaItem[]) {
    if (!canBatch || resolving) return;
    if (items.length > BATCH_LIMIT) { toast.error('一次最多选择 1000 项，请减少选择后重试'); return; }
    const controller = new AbortController();
    pending.current = controller;
    setResolving(true);
    try {
      const images = await batchImages(items, controller.signal);
      if (controller.signal.aborted) return;
      if (!images.length) { toast.error('请选择图片'); return; }
      if (images.some((m) => !m.source || m.mediaType !== 'image')) { toast.error('部分图片缺少源版本，请刷新后重试'); return; }
      if (items.length > images.length) toast.info('已跳过 ' + (items.length - images.length) + ' 项非图片媒体');
      setBatch(images);
    } catch (e) {
      if (!controller.signal.aborted) toast.error(errorText(e, '无法读取所选图片，请重试'));
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setResolving(false);
      }
    }
  }
  async function copy(value: string) {
    if (await copyTextToClipboard(value, null)) toast.success('已复制路径');
    else setPopup({ kind: 'copy', value });
  }
  function cancelPending() {
    pending.current?.abort();
    setResolving(false);
  }
  return {
    popup, setPopup, batch, setBatch, canBatch, canRepair, prepareBatch, cancelPending, copy, album,
    busy: favorite.isPending || download.isPending || resolving || album.isPending,
    toggleLike: (items: MediaItem[]) => favorite.mutate({ items, value: !items.every((m) => m.favorite) }),
    addAlbum: (items: MediaItem[]) => setPopup({ kind: 'album', items }),
    downloadOne: (item: MediaItem) => triggerDownload(mediaUrls.download(item.id), null),
    archive: (items: MediaItem[]) => download.mutate(items),
  };
}

export type LibraryActions = ReturnType<typeof useActions>;
