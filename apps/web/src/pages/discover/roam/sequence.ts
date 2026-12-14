import { mediaUrls, type MediaItem } from '@luvia/contracts';
import { thumbHashToAverageRGBA } from 'thumbhash';

export const captions = {
  solo: '单幅', film: '视频', audio: '音频', set: '同套三联',
  mixed: '照片与视频', duo: '双片并映', pair: '双幅', after: '照片与视频',
};

export interface Scene {
  kind: keyof typeof captions;
  items: MediaItem[];
  ms: number;
  seq: number;
  wide: boolean;
}

export function firstScene(item: MediaItem, seq = 0, wide = false): Scene {
  const kind = item.mediaType === 'audio' ? 'audio' : item.mediaType === 'video' ? 'film' : 'solo';
  return { items: [item], seq, wide, kind, ms: kind === 'audio' ? 9600 : kind === 'film' ? 8000 : seq ? 3700 : 2750 };
}

function color(item: MediaItem) {
  if (!item.thumbhash) return;
  try {
    const bytes = Uint8Array.from(atob(item.thumbhash), c => c.charCodeAt(0));
    if (bytes.length >= 5) return thumbHashToAverageRGBA(bytes);
  } catch { /* 缩略图摘要损坏时仍可按目录和最近浏览记录编排。 */ }
}

/** 限定范围遵从用户所见排序，遇到音频单独成幕。 */
function ordered(prev: Scene, pool: MediaItem[], single: boolean): Scene {
  const lead = prev.items[0]!;
  const expand = !single && !prev.seq && lead.mediaType === 'image' &&
    pool[0]?.mediaType === 'image' && pool[0].id !== lead.id && pool[0].folder === lead.folder;
  const a = expand ? lead : pool[0]!;
  const b = pool[expand ? 0 : 1], c = pool[expand ? 1 : 2];
  const seq = prev.seq + 1;
  if (single || a.mediaType === 'audio' || !b || b.mediaType === 'audio' ||
    (prev.kind === 'set' && a.id === lead.id)) return firstScene(a, seq);
  const videos = Number(a.mediaType === 'video') + Number(b.mediaType === 'video');
  if (!videos && a.folder === b.folder && c?.mediaType === 'image' && c.folder === a.folder) {
    return { items: [a, b, c], kind: 'set', seq, wide: false, ms: 5050 };
  }
  return { items: [a, b], kind: videos === 2 ? 'duo' : videos ? 'mixed' : 'pair', seq, wide: false, ms: 4800 };
}

/** 候选来自调用方已限定的元数据窗口。每个新选项会从窗口中移走，跨幕保留项直接沿用。 */
export function compose(history: Scene[], pool: MediaItem[], single: boolean, shuffle: boolean): Scene {
  const prev = history.at(-1)!;
  const lead = prev.items.at(-1)!;
  const seq = prev.seq + 1;
  if (!pool.length) return firstScene(lead, seq);
  if (!shuffle) return ordered(prev, pool, single);

  const recent = new Set(history.slice(-7).flatMap(s => s.items.map(m => m.id)));
  const anchor = prev.kind === 'set' ? prev.items[1]! : lead;
  const rgb = color(anchor);
  const ranked = pool.filter(m => m.id !== anchor.id).map(m => {
    const c = rgb && color(m);
    const delta = c && rgb ? Math.hypot(c.r - rgb.r, c.g - rgb.g, c.b - rgb.b) : 1;
    const score = delta + (recent.has(m.id) ? 4 : 0) + (m.folder !== anchor.folder ? .1 : 0);
    return { m, score };
  }).sort((a, b) => a.score - b.score).map(x => x.m);
  const next = ranked[0] ?? pool[0]!;
  if (single) return firstScene(next, seq, seq % 5 === 0);
  const photos = ranked.filter(m => m.mediaType === 'image');
  const video = ranked.find(m => m.mediaType === 'video');
  const photo = photos[0];
  const make = (kind: Scene['kind'], items: MediaItem[], ms: number): Scene => ({ kind, items, ms, seq, wide: false });
  if (prev.kind === 'solo') {
    const album = photos.filter(m => m.folder === lead.folder);
    if (album.length >= 2) return make('set', [lead, ...album.slice(0, 2)], 5050);
    if (photo && (!video || seq % 2 === 1)) return make('pair', [lead, photo], 3980);
  }
  if (['solo', 'pair', 'set'].includes(prev.kind) && video) {
    return make('mixed', [anchor, video], video.hasPreview ? 2960 : 3740);
  }
  if (prev.kind === 'mixed' || prev.kind === 'film') {
    if (video) return make('duo', [lead, video], 4650);
    if (photo) return make('after', [lead, photo], 3350);
  }
  if (prev.kind === 'duo' && photo) return make('after', [lead, photo], 3350);
  const audio = ranked.find(m => m.mediaType === 'audio');
  return firstScene(audio && seq % 5 === 0 ? audio : photo ?? next, seq, !!photo);
}

export interface Source { src?: string; audible: boolean }

/** 服务端短预览为无声 MP4。仅为有直放能力的一路启用原片，另一条缺预览时显示封面。 */
export function sourcePlan(items: MediaItem[], sound: boolean): Source[] {
  const direct = items.filter(m => m.mediaType === 'audio' || m.playability === 'direct');
  const original = sound ? direct[0] : direct.find(m => !m.hasPreview);
  return items.map(m => {
    if (m === original) return { src: mediaUrls.original(m.id), audible: sound };
    if (m.mediaType === 'video' && m.hasPreview) return { src: mediaUrls.preview(m.id), audible: false };
    return { audible: false };
  });
}

export interface Slot { x: number; y: number; w: number; h: number }

/** 横屏等高排布，窄屏把第二行留给双片中的后片或三联中的后两张。 */
export function slots(items: MediaItem[], width: number, height: number): Slot[] {
  const ratios = items.map(m => m.width && m.height ? m.width / m.height : m.mediaType === 'video' ? 16 / 9 : 1);
  const gap = Math.min(18, Math.max(width * .009, 7));
  function row(rs: number[], y: number, room: number, cap = 1) {
    const gaps = gap * (rs.length - 1);
    const sum = rs.reduce((a, b) => a + b, 0);
    const h = Math.max(0, Math.min(room, (width * cap - gaps) / sum));
    let x = (width - sum * h - gaps) / 2;
    return rs.map(r => {
      const rect = { x, y: y + (room - h) / 2, w: r * h, h };
      x += rect.w + gap;
      return rect;
    });
  }
  if (items.length <= 1 || width / height >= 1.12) return row(ratios, 0, height, items.length === 1 ? .978 : .982);
  const a = ratios[0]!, b = ratios[1]!, c = ratios[2];
  const fraction = c ? .625 : Math.max(.38, Math.min(.62, b / (a + b)));
  const top = Math.min((height - gap) * fraction, width / a);
  const bottom = Math.min(height - top - gap, c ? (width - gap) / (b + c) : width / b);
  const y = (height - top - bottom - gap) / 2;
  return [...row([a], y, top), ...row(ratios.slice(1), y + top + gap, bottom)];
}
