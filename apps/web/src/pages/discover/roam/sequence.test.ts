import { describe, expect, it } from 'vitest';
import { rgbaToThumbHash } from 'thumbhash';
import { mediaUrls, type MediaItem } from '@luvia/contracts';
import { compose, firstScene, sourcePlan, slots } from './sequence';

function item(id: string, mediaType: MediaItem['mediaType'] = 'image', folder = '库/甲'): MediaItem {
  return {
    id, mediaType, name: id, mime: 'application/octet-stream', folder, size: 1,
    width: 800, height: 500, durationSec: mediaType === 'image' ? null : 24,
    takenAt: '2020-11-11T00:00:00Z', takenAtSource: 'metadata', modifiedAt: 0,
    favorite: false, thumbhash: null, thumbVersion: 1, hasLocation: false,
    playability: mediaType === 'video' ? 'direct' : null, hasPreview: mediaType === 'video',
  };
}

const a = item('a'), b = item('b'), c = item('c'), d = item('d', 'image', '库/乙');
const film = item('月', 'video'), other = item('日', 'video'), track = item('声', 'audio');
const start = firstScene(a);
const rgb = (r: number, g: number, b: number) => btoa(String.fromCharCode(...rgbaToThumbHash(1, 1, [r, g, b, 255])));

describe('漫游编排', () => {
  it('从当前画面展开同目录三联，跨幕交接两条视频', () => {
    const set = compose([start], [d, b, c, film, other], false, true);
    expect(set.items).toEqual([a, b, c]);
    const mixed = compose([start, set], [film, other, d], false, true);
    expect(mixed.items).toEqual([b, film]);
    const duo = compose([mixed], [other, d], false, true);
    expect(duo.items).toEqual([film, other]);
    const after = compose([duo], [d], false, true);
    expect(after.items).toEqual([other, d]);
    expect(compose([after], [a], false, true).wide).toBe(true);
  });

  it('取真实 ThumbHash 近色，忽略损坏值，优先近期未出现的项', () => {
    const red = { ...a, thumbhash: rgb(245, 3, 0) };
    const warm = { ...b, thumbhash: rgb(240, 10, 10) };
    const cool = { ...c, thumbhash: rgb(22, 11, 244) };
    const pool = [cool, { ...d, thumbhash: '!!' }, warm];
    expect(compose([firstScene(red)], pool, true, true).items).toEqual([warm]);
    expect(compose([firstScene(warm), firstScene(red)], [cool, warm], true, true).items).toEqual([cool]);
  });

  it('限定范围保留顺序，音频单独播放，单片始终只有一项', () => {
    expect(compose([start], [d, b, c], false, false).items).toEqual([d, b]);
    expect(compose([start], [track, film], false, false).items).toEqual([track]);
    expect(compose([start], [film, other], true, false).items).toEqual([film]);
    expect(compose([start], [], false, true).items).toEqual([a]);
    expect(compose([firstScene(film)], [other], false, true).items).toEqual([film, other]);
  });
});

describe('资源和排版边界', () => {
  it('优先静音短预览，开启声音仅一路原片，缺预览时保留第二路封面', () => {
    expect(sourcePlan([film, other], false)).toEqual([
      { src: mediaUrls.preview(film.id), audible: false },
      { src: mediaUrls.preview(other.id), audible: false },
    ]);
    expect(sourcePlan([film, other], true)).toEqual([
      { src: mediaUrls.original(film.id), audible: true },
      { src: mediaUrls.preview(other.id), audible: false },
    ]);
    const direct = { ...film, hasPreview: false };
    expect(sourcePlan([direct, { ...other, hasPreview: false }], false)[1]?.src).toBeUndefined();
    expect(sourcePlan([{ ...direct, playability: 'transcode' }], true)[0]?.src).toBeUndefined();
    expect(sourcePlan([track], true)[0]).toEqual({ src: mediaUrls.original(track.id), audible: true });
  });

  it('移动端双片上下居中，桌面三联等高，两种尺寸不越界', () => {
    const [top, bottom] = slots([film, other], 362, 640);
    expect(top!.h).toBeCloseTo(226.25);
    expect(bottom!.y - top!.y - top!.h).toBeCloseTo(7);
    const row = slots([a, { ...b, width: 333 }, c], 1342, 704);
    expect(row.every(r => r.h === row[0]!.h && r.x >= 0 && r.x + r.w <= 1342)).toBe(true);
    const col = slots([a, b, c], 292, 364);
    expect(col[1]!.y).toEqual(col[2]!.y);
    expect(col[0]!.y + col[0]!.h).toBeLessThan(col[1]!.y);
  });
});
