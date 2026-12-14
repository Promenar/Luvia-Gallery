import { useState } from 'react';
import { Album, Bookmark, Brush, CheckCheck, Copy, Crosshair, Download, Ellipsis, Expand, FileArchive, Folder, FolderOpen, Folders, Heart, Plus, Trash2, X } from 'lucide-react';
import type { Album as AlbumInfo, MediaItem } from '@luvia/contracts';
import { Dialog, DialogContent, DialogTitle } from '@/components/kit/dialog';
import { Input } from '@/components/kit/input';
import { cn } from '@/lib/cn';
import type { LibraryActions, Popup } from './actions';
import { Action, badge, measurement, Picture } from './Media';
import { num, placeKey, type Place } from './model';
import type { Step } from './data';

export interface Commands {
  actions: LibraryActions;
  saved: MediaItem[];
  onStash: (item: MediaItem) => void;
  onLocate: (item: MediaItem) => void;
  reveal: (item: MediaItem) => void;
  view: (item: MediaItem, edit?: boolean) => void;
  location: (item: MediaItem) => string;
  move?: (items: MediaItem[]) => void;
  picking?: boolean;
}

function FileActions({ item, commands, menu = false }: { item: MediaItem; commands: Commands; menu?: boolean }) {
  const { actions, saved, view, onLocate, onStash, reveal, location } = commands;
  const { busy, toggleLike, downloadOne, canRepair, copy, addAlbum } = actions;
  const retained = saved.some((m) => m.id === item.id);
  const close = (run: () => void) => () => {
    if (menu) actions.setPopup(null);
    run();
  };
  const source = <Action label="在文件夹中显示" caption={menu ? '在文件夹中显示' : location(item)}
    className={menu ? 'fullBtn' : 'fullBtn infoSource'} icon={FolderOpen} onClick={close(() => reveal(item))} />;
  const locate = <Action label="跳到画布" caption="跳到画布" className="fullBtn" icon={Crosshair} onClick={close(() => onLocate(item))} />;
  const bookmark = <Action label={retained ? '移出暂存' : '暂存当前项'} caption={retained ? '移出暂存' : '暂存'}
    className="fullBtn" icon={Bookmark} onClick={close(() => onStash(item))} />;
  const clipboard = <Action label="复制文件路径" caption={menu ? '复制文件路径' : '复制路径'}
    className="fullBtn" icon={Copy} onClick={close(() => void copy(item.folder + '/' + item.name))} />;
  const repair = canRepair(item) && <Action icon={Brush} label="修复图片" caption={menu ? '修复图片' : '修复'}
    onClick={close(() => view(item, true))} className={menu ? 'fullBtn' : 'ivory'} />;
  const download = <Action label="下载文件" caption={menu ? '下载' + badge[item.mediaType] : '下载'}
    className={menu ? 'fullBtn' : 'framed'} icon={Download} onClick={close(() => downloadOne(item))} />;
  const album = <Action label="加入相册" caption={menu ? '加入相册' : undefined} icon={Album}
    className={menu ? 'fullBtn' : 'framed'} onClick={() => addAlbum([item])} />;
  const like = <Action icon={Heart} label={item.favorite ? '取消收藏' : '收藏文件'} disabled={busy} aria-pressed={item.favorite}
    caption={menu ? item.favorite ? '取消收藏' : '收藏' : undefined}
    className={cn(menu ? 'fullBtn' : 'smallIcon', item.favorite && 'lit')} onClick={close(() => toggleLike([item]))} />;
  const recycle = commands.move && <Action icon={Trash2} label="移入回收站" caption={menu ? '移入回收站' : undefined}
    className={menu ? 'fullBtn warm' : 'framed warm'} disabled={commands.picking || busy} onClick={close(() => commands.move?.([item]))} />;
  return menu ? <>{source}{locate}{repair}{download}{like}{album}{bookmark}{clipboard}{recycle}</> : (
    <>
      <div className="infoName hrow"><strong title={item.name}>{item.name}</strong>{like}</div>
      <div className="infoActions hrow">{repair}{download}{album}{recycle}</div>
      <div className="details">
        <div><span>类型</span><b>{badge[item.mediaType]}</b></div>
        <div><span>{item.mediaType === 'audio' ? '时长' : '尺寸'}</span><b>{measurement(item)}</b></div>
        <div><span>编号</span><b title={'#' + item.id}>#{item.id}</b></div>
      </div>
      <div className="infoPath">所在位置</div>
      {source}
      <div className="fileLinks">{clipboard}{locate}{bookmark}</div>
    </>
  );
}

export function Inspector({ title, commands, item, close, visible }: {
  title: string; item?: MediaItem; commands: Commands; close: () => void; visible: boolean;
}) {
  return (
    <aside className="inspector" aria-label="文件详情">
      <div className="infoTop hrow">
        <b>{item ? '文件详情' : '位置详情'}</b>
        <Action icon={X} label="收起详情" className="smallIcon" onClick={close} />
      </div>
      {item ? <>
        <button type="button" aria-label="打开查看器" className="peekFile" onClick={() => commands.view(item)}>
          <Picture item={item} preview={visible} /><em><Expand /></em>
        </button>
        <FileActions item={item} commands={commands} />
      </> : <div className="detailEmpty"><Folders /><strong>{title}</strong><p>打开一项查看内容</p></div>}
    </aside>
  );
}

export function SelectionBar({ actions, selected, selectPage, cancel, extra, move }: {
  extra?: React.ReactNode;
  move?: Commands['move'];
  actions: LibraryActions; selected: MediaItem[]; selectPage: () => void; cancel: () => void;
}) {
  const allLiked = selected.length > 0 && selected.every((m) => m.favorite);
  return (
    <div className={cn('batch hrow', selected.length && 'on', move && 'trashTools')} role="toolbar" aria-label="批量操作" inert={!selected.length}>
      <strong>已选 {num(selected.length)}</strong>
      <Action icon={CheckCheck} label="选择本页" caption="本页" onClick={selectPage} />
      <Action icon={Heart} label={allLiked ? '批量取消收藏' : '批量收藏'} caption={allLiked ? '取消收藏' : '收藏'}
        aria-pressed={allLiked} onClick={() => actions.toggleLike(selected)} disabled={actions.busy} />
      <Action icon={Album} label="批量加入相册" caption="相册" onClick={() => actions.addAlbum(selected)} disabled={actions.busy} />
      {extra}
      <Action icon={FileArchive} label="打包下载" caption="下载" onClick={() => actions.archive(selected)} disabled={actions.busy} />
      {actions.canBatch && <Action icon={Brush} label="批量修复" caption="修复" onClick={() => void actions.prepareBatch(selected)} disabled={actions.busy} />}
      {move && <>
        <Action className="warm" icon={Trash2} label="批量移入回收站" caption="删除" disabled={actions.busy} onClick={() => move(selected)} />
        <Action className="extraBatch" icon={Ellipsis} label="更多批量操作" disabled={actions.busy}
          onClick={() => actions.setPopup({ kind: 'selection', items: selected })} />
      </>}
      <Action icon={X} label="取消选择" onClick={cancel} />
    </div>
  );
}

function AlbumChooser({ items, albums, actions }: { items: MediaItem[]; albums: AlbumInfo[]; actions: LibraryActions }) {
  const [name, setName] = useState('');
  return (
    <>
      {!!items.length && albums.filter((a) => a.kind === 'manual').map((a) => (
        <Action key={a.id} label={a.name} caption={a.name + ' · ' + num(a.count)} icon={Album} className="fullBtn"
          disabled={actions.busy} onClick={() => actions.album.mutate({ items, existing: a })} />
      ))}
      <form className="hrow addAlbum" onSubmit={(e) => {
        e.preventDefault();
        if (name.trim() && !actions.busy) actions.album.mutate({ items, name });
      }}>
        <Input className="field" placeholder="新相册名称" aria-label="新相册名称" value={name} required maxLength={120}
          onChange={(e) => setName(e.target.value)} />
        <Action type="submit" icon={Plus} className="ivory" label="创建相册" caption="创建" disabled={actions.busy || !name.trim()} />
      </form>
      <p className="hint">相册只记录归类关系，原文件保持在原目录。</p>
    </>
  );
}

export function LibraryDialog({ steps, open, albums, commands }: {
  steps: Step[]; open: (place: Place) => void; albums: AlbumInfo[]; commands: Commands;
}) {
  const { actions } = commands;
  const { popup, setPopup } = actions;
  const [last, setLast] = useState<Popup | null>(null);
  if (popup && popup !== last) setLast(popup);
  const panel = popup ?? last;
  if (!panel) return null;
  const title = panel.kind === 'selection' ? '已选 ' + num(panel.items.length) + ' 项' : panel.kind === 'album' ? panel.items.length ? '加入相册' : '新建相册'
    : panel.kind === 'more' ? panel.item.name : panel.kind === 'steps' ? '前往上级目录' : '复制路径';
  const close = () => { if (!actions.album.isPending) setPopup(null); };
  return (
    <Dialog open={!!popup} onOpenChange={(v) => { if (!v) close(); }} onOpenChangeComplete={(v) => { if (!v) setLast(null); }}>
      <DialogContent showCloseButton={false} className="lv06-pop">
        <div className="popHead hrow">
          <DialogTitle title={title}>{title}</DialogTitle>
          <Action label="关闭面板" icon={X} className="smallIcon" onClick={close} />
        </div>
        <div className="popBody">
          {panel.kind === 'selection' && <>
            <Action icon={Heart} label="批量切换收藏" className="fullBtn" caption={panel.items.every(m => m.favorite) ? '取消收藏' : '收藏'}
              onClick={() => { close(); actions.toggleLike(panel.items); }} />
            <Action icon={Album} label="加入相册" className="fullBtn" caption="加入相册" onClick={() => actions.addAlbum(panel.items)} />
            <Action icon={FileArchive} label="下载所选" className="fullBtn" caption="打包下载"
              onClick={() => { close(); actions.archive(panel.items); }} />
            {actions.canBatch && <Action icon={Brush} label="修复所选" className="fullBtn" caption="批量修复"
              onClick={() => { close(); void actions.prepareBatch(panel.items); }} />}
          </>}
          {panel.kind === 'more' && <>
            <div className="moreInfo">
              <Picture item={panel.item} />
              <div>{badge[panel.item.mediaType]}　#{panel.item.id}<p>{commands.location(panel.item)}</p></div>
            </div>
            <FileActions menu commands={commands} item={panel.item} />
          </>}
          {panel.kind === 'copy' && <>
            <Input className="field" value={panel.value} readOnly onFocus={(e) => e.target.select()} aria-label="路径" />
            <p className="hint">可用系统复制快捷键复制选中的路径。</p>
          </>}
          {panel.kind === 'steps' && steps.map((step, i) =>
            <Action icon={i === steps.length - 1 ? FolderOpen : Folder} key={placeKey(step.destination)}
              className="fullBtn" style={{ paddingLeft: Math.min(i, 7) * 14 + 10 }} label={step.name} caption={step.name}
              onClick={() => { close(); open(step.destination); }} />)}
          {panel.kind === 'album' && <AlbumChooser actions={actions} albums={albums} items={panel.items} />}
        </div>
      </DialogContent>
    </Dialog>
  );
}
