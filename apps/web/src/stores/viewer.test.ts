import { expect, it } from 'vitest';
import type { MediaItem } from '@luvia/contracts';
import { useViewer } from './viewer';

it('关闭再打开另一范围时丢弃前一会话迟到的项目和游标', () => {
  const m = (id: string) => ({ id }) as MediaItem;
  const api = useViewer.getState();
  const sameOptions = {};
  api.openViewer({ label: '文件夹', items: [m('a')], nextCursor: 'A' }, 0, sameOptions);
  const old = useViewer.getState().options;
  api.close();
  api.openViewer({ label: '相册', items: [m('b')], nextCursor: 'B' }, 0, sameOptions);
  api.appendItems([m('a2')], 'A2', old);
  expect(useViewer.getState().scope).toEqual({ label: '相册', items: [m('b')], nextCursor: 'B' });
  api.appendItems([m('b2')], 'B2', useViewer.getState().options);
  expect(useViewer.getState().scope?.items).toEqual([m('b'), m('b2')]);
  api.close();
});
