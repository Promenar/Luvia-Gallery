import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { MediaItem } from '@luvia/contracts';
import { BinDialog, MoveDialog, type BinRow } from './TrashDialogs';

afterEach(cleanup);

const image = { id: 'first', name: '照片.jpg', folder: 'gallery', mediaType: 'image', thumbVersion: 0 } as MediaItem;
const rows: BinRow[] = [
  { id: 'first', name: '照片.jpg', mediaType: 'image', location: '图库', removedAt: 1_780_000_000_000 },
  { id: 'second', name: '影片.mp4', mediaType: 'video', location: '图库 / 影片', removedAt: 1_780_000_000_000 },
];
const binProps = () => ({
  open: true,
  onClose: vi.fn(),
  rows,
  total: rows.length,
  loading: false,
  busy: false,
  error: '',
  message: '',
  onRetry: vi.fn(),
  kind: undefined,
  onKind: vi.fn(),
  onRestore: vi.fn(),
  hasNext: true,
  hasPrev: false,
  onPage: vi.fn(),
});

it('确认弹窗将焦点放在取消，处理中关闭无效，失败后可重试', async () => {
  const onClose = vi.fn();
  const onConfirm = vi.fn();
  const props = { items: [image], onClose, onConfirm, location: () => '图库' };
  const { rerender } = render(<MoveDialog {...props} busy={false} error="" />);
  const dialog = screen.getByRole('dialog', { name: '将这个文件移入回收站？' });
  const cancel = within(dialog).getByRole('button', { name: '取消' });
  await waitFor(() => expect(document.activeElement).toBe(cancel));
  fireEvent.keyDown(cancel, { key: 'Escape' });
  expect(onClose).toHaveBeenCalledOnce();
  fireEvent.click(within(dialog).getByRole('button', { name: '移入回收站' }));
  expect(onConfirm).toHaveBeenCalledOnce();

  rerender(<MoveDialog {...props} busy error="" />);
  const pending = within(dialog).getByRole('button', { name: '正在移入…' });
  expect(pending).toHaveProperty('disabled', true);
  fireEvent.keyDown(dialog, { key: 'Escape' });
  expect(onClose).toHaveBeenCalledOnce();

  rerender(<MoveDialog {...props} busy={false} error="文件暂时被占用。" />);
  expect(within(dialog).getByRole('alert').textContent).toBe('文件暂时被占用。');
  fireEvent.click(within(dialog).getByRole('button', { name: '重试未移入项' }));
  expect(onConfirm).toHaveBeenCalledTimes(2);
});

it('回收站支持单项与本页全选还原，翻页及切换类型清除选择', () => {
  const props = binProps();
  const { rerender } = render(<BinDialog {...props} />);
  const dialog = within(screen.getByRole('dialog', { name: '回收站' }));
  const batch = () => dialog.getByRole('button', { name: '还原所选' });
  expect(batch()).toHaveProperty('disabled', true);
  fireEvent.click(dialog.getByRole('button', { name: '还原 照片.jpg' }));
  expect(props.onRestore).toHaveBeenLastCalledWith(['first']);
  fireEvent.click(dialog.getByRole('button', { name: '全选' }));
  expect(dialog.getByRole('button', { name: '选择 影片.mp4' }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(batch());
  expect(props.onRestore).toHaveBeenLastCalledWith(['first', 'second']);
  fireEvent.click(dialog.getByRole('button', { name: '下一页' }));
  expect(props.onPage).toHaveBeenCalledWith(1);
  expect(batch()).toHaveProperty('disabled', true);

  fireEvent.click(dialog.getByRole('button', { name: '选择 照片.jpg' }));
  fireEvent.click(dialog.getByRole('button', { name: '视频' }));
  expect(props.onKind).toHaveBeenCalledWith('video');
  rerender(<BinDialog {...props} kind="video" rows={[rows[1]!]} />);
  expect(dialog.getByRole('button', { name: '视频' }).getAttribute('aria-pressed')).toBe('true');
  expect(batch()).toHaveProperty('disabled', true);

  fireEvent.click(dialog.getByRole('button', { name: '选择 影片.mp4' }));
  rerender(<BinDialog {...props} open={false} />);
  rerender(<BinDialog {...props} />);
  expect(batch()).toHaveProperty('disabled', true);
});

it('回收站保留并显示冲突行，读取失败可重新加载', () => {
  const props = binProps();
  const conflict = { ...rows[0]!, problem: '原位置已有同名文件，已保留在回收站' };
  const { rerender } = render(<BinDialog {...props} rows={[conflict]} message="1 项同名，未覆盖" />);
  const dialog = within(screen.getByRole('dialog', { name: '回收站' }));
  expect(dialog.getByRole('status').textContent).toBe('1 项同名，未覆盖');
  expect(dialog.getByText(conflict.problem)).toBeTruthy();
  expect(dialog.getByRole('button', { name: '还原 照片.jpg' }).hasAttribute('disabled')).toBe(false);

  rerender(<BinDialog {...props} rows={[]} error="无法读取回收站" />);
  expect(dialog.getByRole('alert').textContent).toBe('无法读取回收站');
  fireEvent.click(dialog.getByRole('button', { name: '重试' }));
  expect(props.onRetry).toHaveBeenCalledOnce();
});
