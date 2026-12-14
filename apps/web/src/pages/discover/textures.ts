import { mediaUrls, type MediaItem } from '@luvia/contracts';
import { thumbHashToRGBA } from 'thumbhash';

type Texture = HTMLImageElement | HTMLCanvasElement;
type Sample = { url: string; image: Texture | null; bytes: number };
const budget = 64 * 1024 * 1024;

/** 限制的是解码后的像素，不依赖浏览器是否命中 HTTP 缓存。 */
export class Textures {
  private resident = new Map<string, Sample>();
  private pending = new Map<string, HTMLImageElement>();
  private bytes = 0;
  private redraw: () => void;
  constructor(redraw: () => void) {
    this.redraw = redraw;
  }
  private save(url: string, image: Texture | null) {
    const bytes = image ? image.width * image.height * 4 : 0;
    this.resident.set(url, { url, image, bytes });
    this.bytes += bytes;
    while (this.bytes > budget || this.resident.size > 440) {
      const first = this.resident.values().next().value!;
      this.bytes -= first.bytes;
      this.resident.delete(first.url);
    }
  }
  private read(url: string) {
    const entry = this.resident.get(url);
    if (entry) {
      this.resident.delete(url);
      this.resident.set(url, entry);
    }
    return entry?.image;
  }
  get(m: MediaItem, focus = false) {
    const image =
      (focus && this.read(mediaUrls.thumb(m.id, 'm', m.thumbVersion))) ||
      this.read(mediaUrls.thumb(m.id, 's', m.thumbVersion));
    if (image || !m.thumbhash) return image;
    const key = m.thumbhash;
    if (this.resident.has(key)) return this.read(key);
    try {
      const { w, h, rgba } = thumbHashToRGBA(Uint8Array.from(atob(key), (s) => s.charCodeAt(0)));
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d')!,
        data = ctx.createImageData(w, h);
      data.data.set(rgba);
      ctx.putImageData(data, 0, 0);
      this.save(key, c);
      return c;
    } catch {
      this.save(key, null);
      return null;
    }
  }
  request(items: MediaItem[], focus?: MediaItem) {
    const urls = new Set<string>();
    const add = (m: MediaItem, size: 's' | 'm') => {
      if (m.mediaType !== 'audio') urls.add(mediaUrls.thumb(m.id, size, m.thumbVersion));
    };
    if (focus) {
      add(focus, 's');
      add(focus, 'm');
    }
    for (const m of items.slice(0, 112)) add(m, 's');
    for (const [url, img] of this.pending)
      if (!urls.has(url)) {
        this.pending.delete(url);
        img.onload = img.onerror = null;
        img.removeAttribute('src');
      }
    for (const url of urls) {
      if (this.pending.size >= 5) break;
      if (this.resident.has(url) || this.pending.has(url)) continue;
      const image = new Image();
      this.pending.set(url, image);
      const finish = (value: HTMLImageElement | null) => {
        if (this.pending.get(url) !== image) return;
        this.pending.delete(url);
        this.save(url, value);
        this.redraw();
      };
      image.decoding = 'async';
      image.onload = () => finish(image);
      image.onerror = () => finish(null);
      image.src = url;
    }
  }
  close() {
    this.request([]);
    this.resident.clear();
    this.bytes = 0;
  }
}
