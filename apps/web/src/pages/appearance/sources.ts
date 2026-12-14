import type { Preferences } from '@luvia/contracts';

export type HeroSource = Preferences['home']['heroSource'];
export type HomePrefs = Preferences['home'];

/** 选集来源选项（沿用账号已有偏好）。 */
export const HERO_OPTIONS: { value: HeroSource; label: string; hint: string }[] = [
  { value: 'memories', label: '那年今日', hint: '往年同一时间拍的照片' },
  { value: 'favorites', label: '收藏', hint: '收藏的照片和收藏文件夹里的内容，随机挑选' },
  { value: 'library', label: '整个媒体库', hint: '从全部照片和视频里随机挑选' },
  { value: 'folder', label: '指定文件夹', hint: '只从一个文件夹及其子文件夹里随机挑选' },
];

/** 路径的所有祖先（不含自身），用于展开目录树到当前选择。 */
export function ancestorsOf(path: string | null): string[] {
  if (!path) return [];
  const parts = path.split('/');
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
}
