import type Database from 'better-sqlite3';
import { randomInt } from 'node:crypto';
import type { z } from 'zod';
import { MediaFilter, MediaListQuery, RandomQuery, MediaItem, type DiscoverQuery, type DiscoverWindow } from '@luvia/contracts';
import { discoverAllowed, discoverGroups, discoverPresent, discoverScope, type DiscoverCandidate } from './media-discover.ts';
import { QueryExecutor } from './query-executor.ts';
import { pathAllowed } from './paths.ts';
import { rowIdRange } from './rowid-range.ts';

type Query = z.output<typeof MediaListQuery>;
type RandomFilter = z.output<typeof RandomQuery>;
type Context = { id: string; allowedPaths: string[] | null; ids?: string[] };
type Params = (string | number)[];
type FileRow = {
  rowid: number; id: string; folder: string; name: string; media_type: 'image' | 'video' | 'audio';
  mime: string; size: number; width: number | null; height: number | null; duration_sec: number | null;
  taken_at: number; taken_at_source: 'metadata' | 'filename' | 'mtime'; modified_at: number; cache_generation: number; favorite: number;
  thumbhash: string | null; thumb_version: number; thumb_ready: number; latitude: number | null; longitude: number | null;
  playability: 'direct' | 'transcode' | 'unsupported' | null; has_preview: number;
};
type DetailRow = FileRow & DiscoverCandidate & {
  library_name: string; metadata_status: string;
  make: string | null; model: string | null; lens: string | null; f_number: number | null;
  exposure_time: number | null; iso: number | null; focal_length: number | null;
  focal_length35: number | null; software: string | null; altitude: number | null;
  codec: string | null; audio_codec: string | null; container: string | null; fps: number | null; bitrate: number | null;
};
type Cursor = { sort: Query['sort']; value: number | string; id: string };

function prefixClause(column: string, prefix: string, params: Params): string {
  params.push(prefix, `${prefix}/`, `${prefix}0`);
  return `(${column} = ? OR (${column} >= ? AND ${column} < ?))`;
}
function allowedClause(paths: string[] | null, params: Params, column = 'f.folder'): string {
  if (paths === null) return '1';
  if (!paths.length) return '0';
  return `(${paths.map((prefix) => prefixClause(column, prefix, params)).join(' OR ')})`;
}
/** 收藏的文件加收藏文件夹内的媒体（按目录统计估算）不到全库一半。 */
function smallFavoriteSet(db: Database.Database, userId: string): boolean {
  const estimate = (db.prepare(`SELECT coalesce(sum(CASE WHEN fav.item_type='file' THEN 1 ELSE coalesce(fo.media_count,0) END),0) AS n
    FROM favorites fav LEFT JOIN folders fo ON fav.item_type='folder' AND fo.path=fav.item_id WHERE fav.user_id=?`).get(userId) as { n: number }).n;
  const total = (db.prepare('SELECT coalesce(sum(media_count),0) AS n FROM folders WHERE parent IS NULL AND missing_at_ms IS NULL').get() as { n: number }).n;
  return estimate * 2 < total;
}
export function where(filter: Partial<Query> | RandomFilter, context: Context, db: Database.Database): { sql: string; params: Params } {
  const params: Params = [];
  const clauses = [allowedClause(context.allowedPaths, params), 'f.missing_at_ms IS NULL', 'EXISTS(SELECT 1 FROM libraries library WHERE library.id=f.library_id AND library.enabled=1)'];
  if (context.ids) { clauses.push('f.id IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(context.ids)); }
  if (filter.q) {
    if ([...filter.q].length < 3) {
      clauses.push("f.name LIKE ? ESCAPE '\\'");
      params.push(`${filter.q.replace(/[\\%_]/g, '\\$&')}%`);
    } else {
      clauses.push('f.rowid IN (SELECT rowid FROM files_fts WHERE files_fts MATCH ?)');
      params.push(`"${filter.q.replaceAll('"', '""')}"`);
    }
  }
  if (filter.types?.length) { clauses.push(`f.media_type IN (${filter.types.map(() => '?').join(',')})`); params.push(...filter.types); }
  const timeColumn = 'timeField' in filter && filter.timeField === 'modified' ? 'f.modified_at' : 'f.taken_at';
  if (filter.from !== undefined) { clauses.push(`${timeColumn} >= ?`); params.push(filter.from); }
  if (filter.to !== undefined) { clauses.push(`${timeColumn} < ?`); params.push(filter.to); }
  if (filter.cameras?.length) { clauses.push(`f.model IN (${filter.cameras.map(() => '?').join(',')})`); params.push(...filter.cameras); }
  if (filter.orientation) {
    clauses.push(filter.orientation === 'landscape' ? 'f.width > f.height' : filter.orientation === 'portrait' ? 'f.height > f.width' : 'f.width = f.height');
  }
  if (filter.hasLocation !== undefined) clauses.push(filter.hasLocation ? '(f.latitude IS NOT NULL AND f.longitude IS NOT NULL)' : '(f.latitude IS NULL OR f.longitude IS NULL)');
  if (!('count' in filter) && 'scope' in filter && filter.scope === 'favorites' && smallFavoriteSet(db, context.id)) {
    // 收藏集合远小于全库时先取出收藏的文件再排序；沿全局排序索引逐行判断收藏要扫描大半张表（生产按文件名排序首页约 3.4 秒）
    clauses.push(`f.rowid IN (SELECT x.rowid FROM favorites fav JOIN files x ON x.id=fav.item_id WHERE fav.user_id=? AND fav.item_type='file'
      UNION SELECT x.rowid FROM favorites fav JOIN files x ON x.folder=fav.item_id WHERE fav.user_id=? AND fav.item_type='folder'
      UNION SELECT x.rowid FROM favorites fav JOIN files x ON x.folder>=fav.item_id || '/' AND x.folder<fav.item_id || '0' WHERE fav.user_id=? AND fav.item_type='folder')`);
    params.push(context.id, context.id, context.id);
  } else if (filter.favorite === true || ('scope' in filter && filter.scope === 'favorites')) {
    const includeFolders = 'count' in filter ? filter.favoriteFolders === true : true;
    clauses.push(`(EXISTS (SELECT 1 FROM favorites fav WHERE fav.user_id=? AND fav.item_type='file' AND fav.item_id=f.id)${includeFolders ?
      " OR EXISTS (SELECT 1 FROM favorites fav WHERE fav.user_id=? AND fav.item_type='folder' AND (f.folder=fav.item_id OR (f.folder >= fav.item_id || '/' AND f.folder < fav.item_id || '0')))" : ''})`);
    params.push(context.id);
    if (includeFolders) params.push(context.id);
  }
  if (filter.favorite === false) { clauses.push("NOT EXISTS (SELECT 1 FROM favorites fav WHERE fav.user_id=? AND fav.item_type='file' AND fav.item_id=f.id)"); params.push(context.id); }
  if (filter.under) clauses.push(prefixClause('f.folder', filter.under, params));
  if ('count' in filter && filter.folder) { clauses.push('f.folder = ?'); params.push(filter.folder); }
  if ('count' in filter && filter.exclude?.length) { clauses.push(`f.id NOT IN (${filter.exclude.map(() => '?').join(',')})`); params.push(...filter.exclude); }
  if ('scope' in filter && filter.scope === 'folder') {
    if (!filter.folder) clauses.push('0');
    else if (filter.recursive) clauses.push(prefixClause('f.folder', filter.folder, params));
    else { clauses.push('f.folder = ?'); params.push(filter.folder); }
  }
  if ('scope' in filter && filter.scope === 'album') {
    if (!filter.albumId) clauses.push('0');
    else {
      const album = db.prepare('SELECT kind,filter FROM albums WHERE id=? AND user_id=?').get(filter.albumId, context.id) as { kind: string; filter: string | null } | undefined;
      if (!album) clauses.push('0');
      else if (album.kind === 'manual') {
        clauses.push('f.id IN (SELECT ai.file_id FROM album_items ai WHERE ai.album_id=?)'); params.push(filter.albumId);
      } else {
        const saved = MediaFilter.parse(album.filter ? JSON.parse(album.filter) : {});
        const smart = where(saved, context, db);
        clauses.push(`(${smart.sql})`); params.push(...smart.params);
      }
    }
  }
  return { sql: clauses.join(' AND '), params };
}
function item(row: FileRow): z.output<typeof MediaItem> {
  return {
    id: row.id, name: row.name, folder: row.folder, mediaType: row.media_type, mime: row.mime, size: row.size,
    width: row.width, height: row.height, durationSec: row.duration_sec,
    takenAt: new Date(row.taken_at * 1000).toISOString(), takenAtSource: row.taken_at_source,
    modifiedAt: row.modified_at, source: { size: row.size, modifiedAt: row.modified_at, generation: row.cache_generation }, favorite: !!row.favorite, thumbhash: row.thumbhash, thumbVersion: row.thumb_ready || row.cache_generation ? row.thumb_version : 0,
    hasLocation: row.latitude !== null && row.longitude !== null, playability: row.playability, hasPreview: !!row.has_preview,
  };
}
const sorts = {
  taken_desc: { column: 'taken_at', direction: 'DESC', operator: '<', index: 'files_taken_id' },
  taken_asc: { column: 'taken_at', direction: 'ASC', operator: '>', index: 'files_taken_id' },
  modified_desc: { column: 'modified_at', direction: 'DESC', operator: '<', index: 'files_modified_id' },
  size_desc: { column: 'size', direction: 'DESC', operator: '<', index: 'files_size_id' },
  name_asc: { column: 'name COLLATE NOCASE', direction: 'ASC', operator: '>', index: 'files_name_id' },
} as const;
const selectItems = "SELECT f.rowid, f.*, EXISTS(SELECT 1 FROM favorites fv WHERE fv.user_id=? AND fv.item_type='file' AND fv.item_id=f.id) AS favorite";
const selectionFrom = (index?: string) => `${selectItems} FROM files f${index ? ` INDEXED BY ${index}` : ''}`;
const selection = selectionFrom();
function parseCursor(value: string, sort: Query['sort']): Cursor {
  try {
    if (value.length > 2048) throw new Error();
    const cursor = JSON.parse(Buffer.from(value, 'base64url').toString()) as Cursor;
    if (cursor.sort !== sort || typeof cursor.id !== 'string' || !cursor.id ||
      (sort === 'name_asc' ? typeof cursor.value !== 'string' : typeof cursor.value !== 'number' || !Number.isFinite(cursor.value))) throw new Error();
    return cursor;
  } catch { throw new Error('无效游标'); }
}
export class MediaReader {
  private cache = new Map<string, { version: string; expires: number; value: unknown }>();
  constructor(privateDb: Database.Database, executor = new QueryExecutor(privateDb)) { this.db = privateDb; this.executor = executor; }
  private db: Database.Database;
  private executor: QueryExecutor;

  one(id: string, context: Context) {
    if (context.ids && !context.ids.includes(id)) return null;
    const params: Params = [];
    const allowed = allowedClause(context.allowedPaths, params);
    const row = this.db.prepare(`${selection} WHERE f.id=? AND f.missing_at_ms IS NULL AND ${allowed} AND EXISTS(SELECT 1 FROM libraries library WHERE library.id=f.library_id AND library.enabled=1)`).get(context.id, id, ...params) as FileRow | undefined;
    return row ? item(row) : null;
  }

  resolve(path: string, context: Context) {
    const libraryEnd = path.indexOf('/');
    if (libraryEnd <= 0 || !pathAllowed(path, null)) return null;
    const folder = path.slice(0, path.lastIndexOf('/'));
    if (!pathAllowed(folder, context.allowedPaths)) return null;
    const row = this.db.prepare(`${selection} WHERE f.library_id=? AND f.relative_path=? AND f.folder=? AND ${discoverPresent}`)
      .get(context.id, path.slice(0, libraryEnd), path.slice(libraryEnd + 1), folder) as FileRow | undefined;
    return row && (!context.ids || context.ids.includes(row.id)) ? item(row) : null;
  }

  detail(id: string, context: Context) {
    if (context.ids && !context.ids.includes(id)) return null;
    const row = this.db.prepare(`${selectItems}, l.name AS library_name FROM files f
      JOIN libraries l ON l.id=f.library_id AND l.enabled=1 WHERE f.id=? AND f.missing_at_ms IS NULL`)
      .get(context.id, id) as DetailRow | undefined;
    if (!row || !discoverAllowed(row, discoverScope(context.allowedPaths), 'all')) return null;
    return { item: item(row), row };
  }

  page(filter: Query, context: Context) {
    const condition = where(filter, context, this.db);
    const order = sorts[filter.sort];
    const params: Params = [context.id, ...condition.params];
    let sql = `${selectionFrom(this.walksSortIndex(filter) ? order.index : undefined)} WHERE ${condition.sql}`;
    if (filter.cursor) {
      const c = parseCursor(filter.cursor, filter.sort);
      // 前置的闭区间边界可走排序索引直接定位到游标处，后面的条件再排除游标之前的同值行
      sql += ` AND f.${order.column} ${order.operator}= ? AND (f.${order.column} ${order.operator} ? OR (f.${order.column} = ? AND f.id > ?))`;
      params.push(c.value, c.value, c.value, c.id);
    }
    const limit = filter.q && [...filter.q].length < 3 ? Math.min(filter.limit, 500) : filter.limit;
    sql += ` ORDER BY f.${order.column} ${order.direction}, f.id ASC LIMIT ?`;
    params.push(limit + 1);
    const rows = this.db.prepare(sql).all(...params) as FileRow[];
    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();
    const last = rows.at(-1);
    const column = order.column.split(' ')[0] as keyof FileRow;
    const nextCursor = hasMore && last ? Buffer.from(JSON.stringify({ sort: filter.sort, value: last[column], id: last.id })).toString('base64url') : null;
    return { items: rows.map(item), nextCursor, total: null };
  }

  /**
   * 含子文件夹且子树占全库一半以上时沿排序索引遍历、逐行按目录过滤：按目录范围取出再排序要对几十万行临时排序，
   * 生产实测约 80 万文件的媒体库根目录每页 1.6～2 秒，沿索引遍历 4～6 毫秒；子树较小时目录范围更快，保持默认。
   */
  private walksSortIndex(filter: Query): boolean {
    if (filter.scope !== 'folder' || !filter.recursive || !filter.folder || filter.q) return false;
    const subtree = this.db.prepare('SELECT media_count AS n FROM folders WHERE path=? AND missing_at_ms IS NULL').get(filter.folder) as { n: number } | undefined;
    if (!subtree || subtree.n < 10_000) return false;
    const total = (this.db.prepare('SELECT coalesce(sum(media_count),0) AS n FROM folders WHERE parent IS NULL AND missing_at_ms IS NULL').get() as { n: number }).n;
    return subtree.n * 2 >= total;
  }

  async buckets(filter: Query, context: Context) {
    const key = JSON.stringify(['buckets', filter, context]);
    const changes = this.db.prepare('SELECT total_changes() AS n').get() as { n: number };
    const version = `${this.db.pragma('data_version', { simple: true })}:${changes.n}`;
    const cached = this.cache.get(key);
    if (cached && cached.version === version && cached.expires > Date.now()) return cached.value;
    const condition = where(filter, context, this.db);
    const unfiltered = context.allowedPaths === null && !context.ids && (filter.timeField === 'modified' || !this.db.prepare('SELECT 1 FROM timeline_rebuild_state WHERE id=1').get()) && !this.db.prepare('SELECT 1 FROM libraries WHERE enabled=0 LIMIT 1').get() && filter.scope === 'all' && !filter.q && !filter.types?.length &&
      filter.from === undefined && filter.to === undefined && !filter.cameras?.length && !filter.orientation &&
      filter.hasLocation === undefined && filter.favorite === undefined && !filter.under;
    const modified = filter.timeField === 'modified';
    const rows = (unfiltered && !modified
      ? this.db.prepare('SELECT month AS key,count FROM timeline_counts ORDER BY month DESC').all()
      // 按修改时间且无筛选时只扫描未缺失文件的修改时间部分索引，不逐行检查媒体库与权限
      : unfiltered
        ? (await this.executor.run([{ sql: `SELECT strftime('%Y-%m', modified_at, 'unixepoch', 'localtime') AS key, count(*) AS count
          FROM files INDEXED BY files_present_modified WHERE missing_at_ms IS NULL GROUP BY key ORDER BY key DESC`, params: [] }]))[0]
        : (await this.executor.run([{ sql: `SELECT strftime('%Y-%m', ${modified ? 'f.modified_at' : 'f.taken_at'}, 'unixepoch', 'localtime') AS key, count(*) AS count
          FROM files f WHERE ${condition.sql} GROUP BY key ORDER BY key DESC`, params: condition.params }]))[0]) as { key: string; count: number }[];
    const buckets = rows.map(({ key, count }) => {
      const [year, month] = key.split('-').map(Number);
      return { key, count, start: Math.floor(new Date(year!, month! - 1, 1).getTime() / 1000), end: Math.floor(new Date(year!, month!, 1).getTime() / 1000) };
    });
    const value = { buckets, total: buckets.reduce((sum, bucket) => sum + bucket.count, 0) };
    if (this.cache.size >= 64) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(key, { version, expires: Date.now() + 10_000, value });
    return value;
  }

  async facets(filter: Query, context: Context) {
    const condition = where(filter, context, this.db);
    const statements = [
      `SELECT f.model AS name,count(*) AS count FROM files f WHERE ${condition.sql} AND f.model IS NOT NULL AND f.model<>'' GROUP BY f.model ORDER BY count DESC,name COLLATE NOCASE`,
      `SELECT CAST(strftime('%Y',f.taken_at,'unixepoch','localtime') AS INTEGER) AS year,count(*) AS count FROM files f WHERE ${condition.sql} GROUP BY year HAVING year IS NOT NULL ORDER BY year DESC`,
      `SELECT f.media_type AS type,count(*) AS count FROM files f WHERE ${condition.sql} GROUP BY f.media_type`,
    ].map((sql) => ({ sql, params: condition.params }));
    const [cameras, years, counts] = await this.executor.run(statements) as [
      { name: string; count: number }[], { year: number; count: number }[], { type: 'image' | 'video' | 'audio'; count: number }[]
    ];
    const types = { image: 0, video: 0, audio: 0 };
    for (const row of counts) if (row.type in types) types[row.type] = row.count;
    return { cameras, years, types };
  }

  async memories(context: Context, today = new Date()) {
    const month = today.getMonth();
    const date = today.getDate();
    const { oldest } = this.db.prepare('SELECT min(taken_at) AS oldest FROM files').get() as { oldest: number | null };
    const days: [year: number, from: number, to: number][] = [];
    if (oldest !== null) {
      const firstYear = new Date(oldest * 1000).getFullYear();
      for (let year = today.getFullYear() - 1; year >= firstYear; year--) {
        const start = new Date(0);
        start.setFullYear(year, month, date);
        start.setHours(0, 0, 0, 0);
        if (start.getMonth() !== month || start.getDate() !== date) continue;
        const end = new Date(start);
        end.setDate(end.getDate() + 1);
        end.setHours(0, 0, 0, 0);
        days.push([year, start.getTime() / 1000, end.getTime() / 1000]);
      }
    }
    const condition = where(MediaListQuery.parse({}), context, this.db);
    const [groups, recent] = await this.executor.run([
      // 每年只在拍摄时间索引中读取当天的范围；按文件逐行计算月日会扫描全库。
      { sql: `WITH days AS (SELECT value ->> 0 AS year, value ->> 1 AS start, value ->> 2 AS end FROM json_each(?))
        SELECT year, start AS "from", end AS "to",
          (SELECT count(*) FROM files f INDEXED BY files_taken_id WHERE f.taken_at>=days.start AND f.taken_at<days.end AND ${condition.sql}) AS count
        FROM days ORDER BY year DESC`, params: [JSON.stringify(days), ...condition.params] },
      { sql: `${selection} WHERE ${condition.sql} ORDER BY f.created_at DESC,f.id ASC LIMIT 12`, params: [context.id, ...condition.params] },
    ]) as [{ year: number; from: number; to: number; count: number }[], FileRow[]];
    const onThisDay = groups.filter(({ count }) => count > 0).map(({ year, from, to, count }) => ({
      year, count, items: this.page(MediaListQuery.parse({ from, to, limit: 12 }), context).items,
    }));
    return { onThisDay, recentlyAdded: recent.map(item), shuffle: this.random(RandomQuery.parse({ count: 12 }), context).items };
  }

  async suggest(query: string, context: Context) {
    const escaped = query.replace(/[\\%_]/g, '\\$&');
    const folderParams: Params = []; const fileParams: Params = [];
    const foldersAllowed = allowedClause(context.allowedPaths, folderParams, 'f.path');
    const filesAllowed = allowedClause(context.allowedPaths, fileParams);
    const [folders, cameras] = await this.executor.run([
      { sql: `SELECT f.path,f.name,f.media_count AS mediaCount FROM folders f JOIN libraries l ON l.id=f.library_id AND l.enabled=1
        WHERE ${foldersAllowed} AND f.missing_at_ms IS NULL AND f.name LIKE ? ESCAPE '\\' ORDER BY f.name COLLATE NOCASE,f.path LIMIT 10`, params: [...folderParams, `%${escaped}%`] },
      { sql: `SELECT DISTINCT f.model AS name FROM files f WHERE ${filesAllowed} AND f.missing_at_ms IS NULL AND EXISTS(SELECT 1 FROM libraries l WHERE l.id=f.library_id AND l.enabled=1) AND f.model LIKE ? ESCAPE '\\' ORDER BY name COLLATE NOCASE LIMIT 10`, params: [...fileParams, `%${escaped}%`] },
    ]) as [{ path: string; name: string; mediaCount: number }[], { name: string }[]];
    return { folders, cameras: cameras.map((row) => row.name), media: this.page(MediaListQuery.parse({ q: query, limit: 10 }), context).items };
  }

  random(filter: RandomFilter, context: Context, restriction?: RandomFilter) {
    const condition = where(filter, context, this.db);
    if (restriction) {
      const scoped = where(restriction, context, this.db);
      condition.sql += ` AND (${scoped.sql})`;
      condition.params.push(...scoped.params);
    }
    const range = rowIdRange(this.db);
    if (range.min === null || range.max === null) return { items: [] };
    const start = range.max <= 2 ** 48 ? randomInt(range.min, range.max + 1) : range.min;
    const get = (op: '>=' | '<', limit: number) => this.db.prepare(`${selection} WHERE ${condition.sql} AND f.rowid ${op} ? ORDER BY f.rowid LIMIT ?`)
      .all(context.id, ...condition.params, start, limit) as FileRow[];
    const rows = get('>=', filter.count);
    if (rows.length < filter.count) rows.push(...get('<', filter.count - rows.length));
    return { items: rows.map(item) };
  }

  async discover(query: DiscoverQuery, context: Context, signal?: AbortSignal, refreshContext = () => context): Promise<DiscoverWindow> {
    const groups = await discoverGroups(this.db, this.executor, query, discoverScope(context.allowedPaths), signal);
    signal?.throwIfAborted();
    const current = refreshContext();
    if (!groups.length || current.id !== context.id) return { groups: [], position: query.position };
    const scope = discoverScope(current.allowedPaths);
    // 在最后一次有界查询里重查媒体状态，过滤取样期间的移动、缺失、停用和权限变更。
    const rows = this.db.prepare(`${selectItems} FROM json_each(?) requested CROSS JOIN files f ON f.id=requested.value WHERE ${discoverPresent}`)
      .all(current.id, JSON.stringify(groups.flatMap((group) => group.map((row) => row.id)))) as (FileRow & DiscoverCandidate)[];
    const currentById = new Map(rows.filter((row) => discoverAllowed(row, scope, query.type)).map((row) => [row.id, row]));
    const visible = groups.map((group) => ({
      items: group.flatMap((candidate) => {
        const row = currentById.get(candidate.id);
        return row && row.folder === candidate.folder && row.media_type === candidate.media_type ? [item(row)] : [];
      }),
    })).filter(({ items }) => items.length > 0);
    return { groups: visible, position: query.position };
  }

  async summary(filter: Query, context: Context) {
    const condition = where(filter, context, this.db);
    const rows = await this.executor.run([{ sql: `SELECT count(*) AS count,min(f.taken_at) AS start,max(f.taken_at) AS end FROM files f WHERE ${condition.sql}`, params: condition.params }]);
    return rows[0]![0] as { count: number; start: number | null; end: number | null };
  }

  contains(filter: Query | RandomFilter, context: Context, id: string): boolean {
    const condition = where(filter, context, this.db);
    return !!this.db.prepare(`SELECT 1 FROM files f WHERE ${condition.sql} AND f.id=?`).get(...condition.params, id);
  }
}
