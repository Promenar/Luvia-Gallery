import { describe, expect, it } from 'vitest';
import type { MediaItem } from '@luvia/contracts';
import { allowFolder, changePage, directory, initialDesk, mediaQuery, pageItems, selectScope, visit } from './model';

const item = (id: string, folder = 'a/x') => ({ id, folder }) as MediaItem;

describe('资料库导航', () => {
  it('选择目录、改变层级与排序时，查询严格限定当前范围', () => {
    const desk = initialDesk(directory('a/x')).now;
    expect(mediaQuery(desk,'name_asc')).toMatchObject({sort:'name_asc'});
    expect(mediaQuery({...desk, reverse:true},'taken_asc')).toMatchObject({sort:'taken_desc'});
    expect(mediaQuery(desk)).toEqual({ scope: 'folder', folder: 'a/x', sort: 'taken_desc', limit: 48 });
    expect(mediaQuery({ ...desk, deep: true, reverse: true })).toMatchObject({ recursive: true, sort: 'taken_asc' });
    expect(mediaQuery({ ...desk, place: { kind: 'album', id: 'm' } })).toEqual({ scope: 'album', albumId: 'm', sort: 'taken_desc', limit: 48 });
    expect(mediaQuery({ ...desk, place: { kind: 'favorites' } })?.scope).toBe('favorites');
    expect(mediaQuery({ ...desk, place: { kind: 'saved' } })).toBeUndefined();
    expect(mediaQuery(initialDesk(directory('')).now)).toBeUndefined();
  });

  it('前进后退保留滚动、选中项、游标和展开进度，新分支清空前进记录', () => {
    const start = initialDesk(directory('a/x'));
    const now = changePage({ ...start.now, deep: true, shown: 36 }, 1, 'cursor');
    expect(now.cursors).toEqual(['cursor']);
    const moved = visit({ ...start, now: { ...now, focus: 'old' } }, 125, directory('a/z'));
    expect(moved.now.cursors).toEqual([]);
    expect(moved.now.deep).toBe(false);
    const back = visit(moved, 30, 'back');
    expect(back.now).toEqual({ ...now, focus: 'old', scroll: 125 });
    expect(visit(back, 0, 'forward').now.scroll).toBe(30);
    expect(visit(back, 0, { kind: 'all' }).future).toEqual([]);
    expect(changePage(now, -1).cursors).toEqual([]);
    expect(changePage(now, 1)).toBe(now);
  });

  it('定位只补入已获授权且位于本目录的目标，不重复显示', () => {
    const desk = initialDesk(directory('a/x'), 'wanted').now;
    const first = item('first');
    const target = item('wanted');
    expect(pageItems(desk, [first], target)).toEqual([target, first]);
    expect(pageItems(desk, [first, target], target)).toEqual([first, target]);
    expect(pageItems(desk, [first], item('wanted', 'b'))).toEqual([first]);
    expect(pageItems(desk, [first], item('other'))).toEqual([first]);
    expect(pageItems(changePage(desk, 1, 'next'), [first], target)).toEqual([first]);
  });

  it('选择漫游的范围与可续页的文件夹范围隔离', () => {
    const scope = { label: '目录', items: [item('a')], query: { scope: 'folder' as const, folder: 'a' }, nextCursor: 'more' };
    expect(selectScope(scope, [])).toBe(scope);
    expect(selectScope(scope, [item('b')])).toEqual({ label: '已选项目', items: [item('b')], total: 1 });
  });

  it('严格区分可浏览的父级与具有完整访问权限的子目录', () => {
    expect(allowFolder('a/x', null)).toBe(true);
    expect(allowFolder('a', ['a/x'])).toBe(false);
    expect(allowFolder('a/x', ['a/x'])).toBe(true);
    expect(allowFolder('a/x/child', ['a/x'])).toBe(true);
    expect(allowFolder('a/xx', ['a/x'])).toBe(false);
    expect(allowFolder('a/x', [])).toBe(false);
  });
});

describe('类型筛选与定位', () => {
  it('在各个远端范围的分页查询中携带类型，跨目录继承，精确定位文件时解除筛选', () => {
    const start = initialDesk(directory('a/x'));
    const now = { ...start.now, kind: 'video' as const, deep: true };
    expect(mediaQuery(now)).toMatchObject({ types: ['video'], folder: 'a/x', recursive: true });
    expect(mediaQuery({ ...now, place: { kind: 'favorites' } })?.types).toEqual(['video']);
    const sibling = visit({ ...start, now }, 80, directory('a/y'));
    expect(sibling.now.kind).toBe('video');
    expect(visit(sibling, 0, directory('a/x'), 'target').now.kind).toBeUndefined();
    expect(visit(sibling, 0, 'back').now.kind).toBe('video');
    expect(pageItems({ ...now, targetId: 'target' }, [], { ...item('target'), mediaType: 'image' })).toEqual([]);
  });
});
