import { useContext, useEffect, useRef, useState, type ComponentProps } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Album, AudioLines, Check, Folder, ImageOff, Play, Square, type LucideIcon } from 'lucide-react';
import { mediaUrls, type MediaItem, type MediaListQuery } from '@luvia/contracts';
import { Button } from '@/components/kit/button';
import { formatDuration, thumbhashUrl } from '@/components/media/Thumb';
import { call } from '@/lib/api';
import { cn } from '@/lib/cn';
import { LibraryAccount, type Card } from './data';
import { num, type Place } from './model';

export function Action({ icon: Icon, label, caption, className = 'framed', ...props }: {
  icon: LucideIcon;
  label: string;
  caption?: string;
  className?: string;
} & Omit<ComponentProps<typeof Button>, 'className'>) {
  return (
    <Button type="button" variant="ghost" aria-label={label} title={label} className={className} {...props}>
      <Icon aria-hidden />{caption && <span>{caption}</span>}
    </Button>
  );
}

export const badge = { image: '图片', video: '视频', audio: '音频' };
export const measurement = (m: MediaItem) => m.mediaType === 'audio' ? formatDuration(m.durationSec) || '—'
  : m.width && m.height ? m.width + ' × ' + m.height : '—';

export function Picture({ item, preview = false }: { item: MediaItem; preview?: boolean }) {
  const [failed, setFailed] = useState('');
  const [clear, setClear] = useState('');
  const small = mediaUrls.thumb(item.id, 's', item.thumbVersion);
  const medium = mediaUrls.thumb(item.id, 'm', item.thumbVersion);
  useEffect(() => {
    if (!preview || item.mediaType === 'audio') return;
    const timer = setTimeout(() => setClear(medium), 240);
    return () => clearTimeout(timer);
  }, [medium, item.mediaType, preview]);
  if (item.mediaType === 'audio') return <div className="picture missing"><AudioLines /></div>;
  const src = preview && clear === medium && failed !== medium ? medium : small;
  const placeholder = thumbhashUrl(item);
  return failed === small ? <div className="picture missing"><ImageOff /></div> : (
    <img className="picture" alt="" draggable={false} decoding="async" loading="lazy"
      style={{ backgroundImage: placeholder ? 'url(' + placeholder + ')' : undefined }}
      src={src} onError={() => setFailed(src)} />
  );
}

// 覆盖视口内静止的卡片才补图，等待队列和正在读取的请求都随组件卸载取消。
let active = 0;
const waiting = new Set<() => void>();
async function readCover(query: MediaListQuery, signal: AbortSignal) {
  signal.throwIfAborted();
  if (active >= 2) await new Promise<void>((resolve, reject) => {
    const start = () => { waiting.delete(start); signal.removeEventListener('abort', abort); resolve(); };
    const abort = () => { waiting.delete(start); reject(signal.reason); };
    waiting.add(start);
    signal.addEventListener('abort', abort, { once: true });
  });
  active++;
  try {
    signal.throwIfAborted();
    return (await call('listMedia', { query, signal })).items;
  } finally {
    active--;
    waiting.values().next().value?.();
  }
}

function VisibleCover({ card }: { card: Card }) {
  const owner = useContext(LibraryAccount);
  const p = card.destination;
  const query: MediaListQuery = p.kind === 'album' ? { scope: 'album', albumId: p.id, limit: 3 }
    : { scope: 'folder', folder: p.kind === 'folder' ? p.path : '', recursive: true, limit: 3 };
  const extra = useQuery({
    queryKey: ['listMedia', null, query, 'cover', owner],
    queryFn: ({ signal }) => readCover(query, signal),
    retry: false, staleTime: 90_000, gcTime: 180_000,
  });
  const images = extra.isSuccess ? extra.data.filter((m) =>
    m.id !== card.cover?.id && m.mediaType !== 'audio' && (m.thumbVersion > 0 || m.thumbhash)).slice(0, card.cover ? 2 : 3) : [];
  if (!card.cover && !images.length) return <div className="picture missing"><Folder /></div>;
  return images.map((m) => <Picture key={m.id} item={m} />);
}

export function FolderCard({ card, open }: { card: Card; open: (dest: Place) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const album = card.destination.kind === 'album';
  const Icon = album ? Album : Folder;
  const more = card.count > (card.cover ? 1 : 0);
  useEffect(() => {
    if (!host.current || !more || typeof IntersectionObserver === 'undefined') return;
    let timer: number | undefined;
    const observer = new IntersectionObserver(([entry]) => {
      window.clearTimeout(timer);
      if (entry?.isIntersecting) timer = window.setTimeout(() => setVisible(true), 180);
      else setVisible(false);
    });
    observer.observe(host.current);
    return () => { observer.disconnect(); window.clearTimeout(timer); };
  }, [more]);

  return (
    <button type="button" className="folderCard" aria-label={(album ? '打开相册 ' : '打开文件夹 ') + card.name}
      onClick={() => open(card.destination)}>
      <div className="coverGrid" ref={host}>
        {card.cover && <Picture item={card.cover} />}
        {visible && more ? <VisibleCover card={card} /> : !card.cover && <div className="picture missing"><Icon /></div>}
      </div>
      <div className="coverText"><Icon /><b>{card.name}</b><small>{num(card.count)}</small></div>
    </button>
  );
}

interface FileProps {
  item: MediaItem;
  active: boolean;
  checked: boolean;
  onCheck: () => void;
  onSelect: (double: boolean) => void;
  onMore: () => void;
}

export function FileCard({ item, active, checked, onCheck, onSelect, onMore }: FileProps) {
  return (
    <div className={cn('fileCard', { active, checked })} data-id={item.id}
      onContextMenu={(e) => { e.preventDefault(); onMore(); }}>
      <button type="button" className="mediaFile" title={item.name} aria-label={item.name}
        onClick={(e) => onSelect(e.detail === 2)}>
        <div className="shot">
          <Picture item={item} />
          {item.mediaType === 'video' && <em><Play /></em>}
        </div>
        <span>{item.name}</span><small>{badge[item.mediaType]}</small><small>{measurement(item)}</small>
      </button>
      <Action className="selectOne" icon={checked ? Check : Square} label={(checked ? '取消选择 ' : '选择 ') + item.name}
        aria-pressed={checked} onClick={onCheck} />
    </div>
  );
}
