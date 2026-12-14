import { Album, Compass, Brush, Folder, Gauge, Heart, GalleryHorizontal, Image, Palette, type LucideIcon } from 'lucide-react';

export interface NavItem {
  to: '/' | '/explore' | '/photos' | '/folders' | '/albums' | '/favorites' | '/editor' | '/admin';
  label: string;
  icon: LucideIcon;
  adminOnly?: boolean;
}

export const PRIMARY_NAV: NavItem[] = [
  { to: '/', label: '选集封面', icon: GalleryHorizontal },
  { to: '/explore', label: '畅游', icon: Compass },
  { to: '/photos', label: '时间线', icon: Image },
  { to: '/folders', label: '文件夹', icon: Folder },
  { to: '/albums', label: '相册', icon: Album },
  { to: '/favorites', label: '收藏', icon: Heart },
];
export const EDITOR_NAV: NavItem = { to: '/editor', label: '修复', icon: Brush, adminOnly: true };
export const ADMIN_NAV: NavItem = { to: '/admin', label: '控制台', icon: Gauge, adminOnly: true };
export const AppearanceIcon = Palette;
