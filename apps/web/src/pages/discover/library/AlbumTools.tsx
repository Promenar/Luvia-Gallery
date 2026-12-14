import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Pencil, Plus, Trash2, ListMinus } from 'lucide-react';
import type { Album, MediaItem } from '@luvia/contracts';
import { toast } from 'sonner';
import { call } from '@/lib/api';
import { queryClient } from '@/lib/query';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/kit/alert-dialog';
import { AlbumDialog, invalidateAlbum } from '@/pages/albums/AlbumDialog';
import { Action } from './Media';
import { BATCH_LIMIT } from './model';

export function AlbumTools({ album, leave }: { album?: Album; leave: () => void }) {
  const [editing, edit] = useState(false);
  const [deleting, ask] = useState(false);
  const del = useMutation({
    mutationFn: (id: string) => call('deleteAlbum', { params: { id } }),
    onSuccess: (_, id) => {
      queryClient.removeQueries({ queryKey: ['getAlbum', { id }] });
      invalidateAlbum();
      ask(false);
      leave();
      toast.success('已删除相册，原始媒体已保留');
    },
    onError: (e) => toast.error(e.message),
  });
  return (
    <>
      {album ? (
        <>
          <Action icon={Pencil} label="编辑相册" onClick={() => edit(true)} />
          <Action icon={Trash2} label="删除相册" onClick={() => ask(true)} />
        </>
      ) : (
        <Action icon={Plus} label="新建相册" caption="新建相册" className="ivory" onClick={() => edit(true)} />
      )}
      <AlbumDialog open={editing} onOpenChange={edit} album={album} />
      {album && (
        <AlertDialog open={deleting} onOpenChange={ask}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>删除相册「{album.name}」？</AlertDialogTitle>
              <AlertDialogDescription>
                只删除相册本身，照片和视频仍保留在原文件夹中。删除后无法恢复这个相册。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>保留相册</AlertDialogCancel>
              <AlertDialogAction variant="destructive" disabled={del.isPending} onClick={() => del.mutate(album.id)}>
                {del.isPending ? '正在删除…' : '删除相册'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </>
  );
}

export function RemoveFromAlbum({ id, items, clear }: { id: string; items: MediaItem[]; clear: () => void }) {
  const remove = useMutation({
    mutationFn: (ids: string[]) => call('removeAlbumItems', { params: { id }, body: { ids } }),
    onSuccess: (result, ids) => {
      invalidateAlbum();
      clear();
      toast('已从相册移除 ' + result.updated + ' 项', {
        description: '照片仍保留在原文件夹中。',
        action: {
          label: '撤销',
          onClick: () => {
            void call('addAlbumItems', { params: { id }, body: { ids } }).then(invalidateAlbum, (e: Error) =>
              toast.error(e.message),
            );
          },
        },
      });
    },
    onError: (e) => toast.error(e.message),
  });
  return (
    <Action
      icon={ListMinus}
      label="从相册移除"
      caption="移除"
      disabled={remove.isPending || !items.length}
      onClick={() => {
        if (items.length > BATCH_LIMIT) {
          toast('每次最多移除 ' + BATCH_LIMIT + ' 项');
          return;
        }
        remove.mutate(items.map((m) => m.id));
      }}
    />
  );
}
