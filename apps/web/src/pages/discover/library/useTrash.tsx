import { useEffect, useRef, useState } from 'react';
import { CircleCheck, Trash2, Undo2, X } from 'lucide-react';
import type { MediaItem, MediaType } from '@luvia/contracts';
import { toast } from 'sonner';
import { call } from '@/lib/api';
import { invalidate } from '@/lib/query';
import { createOperationId } from '@/lib/operation-id';
import { BinDialog, MoveDialog, type BinRow } from './TrashDialogs';
import { useLibraryQuery } from './data';
import { Action } from './Media';
import { runBatches } from './trash';

interface Callbacks {
  moved: (ids: Set<string>, failed: MediaItem[]) => void;
  restored: () => void;
  location: (m: MediaItem) => string;
}
interface Notice { text: string; undo?: string[] }
interface Pending { item: MediaItem; operationId: string }
const refresh = () => invalidate('listTrash', 'listMedia', 'mediaDetail', 'folders', 'folderTree', 'favoriteFolders',
  'listAlbums', 'getAlbum', 'buckets', 'facets', 'memories', 'discoverMedia', 'adminOverview', 'suggest');

export function useTrash(admin: boolean, callbacks: Callbacks) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<Pending[]>([]);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const completed = useRef<string[]>([]);
  const [error, setError] = useState('');
  const [kind, setKind] = useState<MediaType>();
  const [cursors, setCursors] = useState<string[]>([]);
  const [message, setMessage] = useState('');
  const [issues, setIssues] = useState(new Map<string, string>());
  const [notice, setNotice] = useState<Notice>();
  const [visible, setVisible] = useState(false);
  const summary = useLibraryQuery('listTrash', { query: { limit: 1 } }, admin);
  const page = useLibraryQuery('listTrash', { query: { limit: 48, cursor: cursors.at(-1), type: kind } }, admin && open);
  const next = page.data?.nextCursor;
  const rows: BinRow[] = (page.data?.items ?? []).map(entry => ({
    id: entry.id, name: entry.name, mediaType: entry.type, removedAt: entry.trashedAt,
    location: [entry.libraryName, ...entry.originalPath.split('/').slice(0, -1)].join(' / '),
    thumbnail: entry.thumbnailUrl ?? undefined, problem: issues.get(entry.id),
  }));

  useEffect(() => {
    if (open && cursors.length && page.isSuccess && !page.isFetching && !rows.length)
      setCursors(previous => previous.slice(0, -1));
  }, [open, cursors.length, rows.length, page.isSuccess, page.isFetching]);
  useEffect(() => {
    if (!notice || !visible) return;
    const timer = window.setTimeout(() => setVisible(false), notice.undo ? 8500 : 3100);
    return () => window.clearTimeout(timer);
  }, [notice, visible]);

  function notify(text: string, undo?: string[]) {
    setNotice({ text, undo });
    setVisible(true);
  }
  function openBin() {
    if (!admin || lock.current) return;
    setVisible(false);
    setMessage('');
    setCursors([]);
    setKind(undefined);
    setOpen(true);
  }
  function ask(items: MediaItem[]) {
    if (!admin || lock.current || !items.length) return;
    if (items.some(m => !m.source)) {
      toast.error('部分文件缺少源版本，请刷新文件夹后重试');
      return;
    }
    setVisible(false);
    setError('');
    completed.current = [];
    setPending(items.map(item => ({ item, operationId: createOperationId() })));
  }
  async function move() {
    if (!admin || lock.current || !pending.length) return;
    lock.current = true;
    setBusy(true);
    try {
      const requests = new Map(pending.map(({ item, operationId }) =>
        [operationId, { mediaId: item.id, operationId, source: item.source! }]));
      const { done, problems } = await runBatches([...requests.keys()], 'trashed', group =>
        call('trashMedia', { body: { confirm: true, items: group.map(id => requests.get(id)!) } }));
      const remaining = pending.filter(p => problems.has(p.operationId));
      // 保留原请求编号和源版本，重试不会误移入同名新文件。
      setPending(remaining);
      const moved = new Set(done.map(row => requests.get(row.id)!.mediaId));
      callbacks.moved(moved, remaining.map(p => p.item));
      completed.current.push(...done.map(row => row.id));
      if (remaining.length) {
        const count = completed.current.length ? '已移入 ' + completed.current.length + ' 项，' : '';
        setError(count + remaining.length + ' 项未确认。' + problems.values().next().value);
      } else notify('已移入回收站 · ' + completed.current.length + ' 项', completed.current);
      void refresh();
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function restore(ids: string[], undo = false) {
    if (!admin || lock.current || !ids.length) return;
    lock.current = true;
    setBusy(true);
    setVisible(false);
    try {
      const { done, problems } = await runBatches(ids, 'restored', batch =>
        call('restoreTrash', { body: { ids: batch } }));
      const text = (done.length ? '已还原 ' + done.length + ' 项' : '') +
        (problems.size ? (done.length ? '，' : '') + problems.size + ' 项未还原。' + problems.values().next().value : '');
      if (done.length) callbacks.restored();
      setIssues(previous => {
        const updated = new Map(previous);
        for (const id of ids) updated.delete(id);
        for (const [id, problem] of problems) updated.set(id, problem);
        return updated;
      });
      if (undo && !problems.size) notify(text);
      else {
        if (undo) { setKind(undefined); setCursors([]); setOpen(true); }
        setMessage(text);
      }
      await refresh();
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const controls = admin && <>
    <MoveDialog items={pending.map(row => row.item)} busy={busy} location={callbacks.location} error={error}
      onClose={() => { if (!lock.current) setPending([]); }} onConfirm={() => void move()} />
    <BinDialog open={open} rows={rows} busy={busy} loading={page.isPending} total={summary.data?.total ?? page.data?.total ?? 0}
      error={page.isError ? '无法读取回收站，请稍后重试' : ''} message={message}
      onClose={() => { if (!lock.current) setOpen(false); }} onRetry={() => void page.refetch()}
      kind={kind} onKind={type => { setKind(type); setCursors([]); setMessage(''); }}
      onRestore={ids => void restore(ids)} hasNext={!!next} hasPrev={!!cursors.length}
      onPage={step => {
        setMessage('');
        if (step < 0) setCursors(old => old.slice(0, -1));
        else if (next) setCursors(old => [...old, next]);
      }} />
    <div role="status" className={'trashNotice' + (visible ? ' on' : '')} inert={!visible}>
      <CircleCheck /><span>{notice?.text}</span>
      {notice?.undo && <>
        <Action icon={Undo2} label="撤销" caption="撤销" className="noticeUndo" onClick={() => void restore(notice.undo!, true)} />
        <Action icon={Trash2} label="查看回收站" caption="查看" className="noticeOpen" onClick={openBin} />
      </>}
      <Action icon={X} label="关闭通知" className="noticeHide" onClick={() => setVisible(false)} />
    </div>
  </>;
  return { controls, ask, openBin, count: summary.data?.total, active: open || !!pending.length || busy };
}
