import type Database from 'better-sqlite3';
import { MediaType, type DiscoverQuery } from '@luvia/contracts';
import { pathAllowed, virtualPath } from './paths.ts';
import type { QueryExecutor, Statement } from './query-executor.ts';
import { rowIdRange } from './rowid-range.ts';

export type DiscoverCandidate = {
  id: string;
  library_id: string;
  folder: string;
  relative_path: string;
  media_type: MediaType;
};

type Scope = ReadonlySet<string> | null;
type RowRange = [lower: number, start: number, upper: number];
type TypePrefix = [library: string, thumbnail: number, state: string, preview: number];
type TypeRange = { library: string; thumbnail: number; state: string; preview: number; lower: number; upper: number };
const smallSpan = 2048;
const maxProbeScopes = 16;
const sparseTypeBudget = 4096;
const sparseProbeDepth = 4;
export const discoverPresent = 'f.missing_at_ms IS NULL AND EXISTS(SELECT 1 FROM libraries library WHERE library.id=f.library_id AND library.enabled=1)';

export function discoverScope(paths: string[] | null): Scope {
  return paths === null ? null : new Set(paths.filter((path) => pathAllowed(path, null)));
}

function withinScope(folder: string, scope: ReadonlySet<string>): boolean {
  for (let end = folder.length; end >= 0; end = folder.lastIndexOf('/', end - 1)) {
    if (scope.has(folder.slice(0, end))) return true;
    if (end === 0) break;
  }
  return false;
}

export function discoverAllowed(row: DiscoverCandidate, scope: Scope, type: DiscoverQuery['type']): boolean {
  if (!row.relative_path || (type !== 'all' && row.media_type !== type)) return false;
  try {
    const file = virtualPath(row.library_id, row.relative_path);
    return row.folder === file.slice(0, file.lastIndexOf('/')) && (scope === null || withinScope(row.folder, scope));
  } catch {
    return false;
  }
}

function mix(value: number): number {
  let hash = Math.imul(value ^ (value >>> 16), 0x21f0aaad);
  hash = Math.imul(hash ^ (hash >>> 15), 0x735a2d97);
  return (hash ^ (hash >>> 15)) >>> 0;
}

function ranked<T>(values: Iterable<T>, salt: number, key: (value: T) => string): T[] {
  return [...values].map((value) => {
    const name = key(value);
    let hash = salt;
    for (let index = 0; index < name.length; index++) hash = Math.imul(hash ^ name.charCodeAt(index), 0x01000193);
    return { value, name, rank: mix(hash) };
  }).sort((a, b) => a.rank - b.rank || (a.name < b.name ? -1 : Number(a.name > b.name))).map(({ value }) => value);
}

function candidates(pick: Statement, type: DiscoverQuery['type']): Statement {
  // 先固定索引探测的候选量，再按库与类型过滤。不同权限下的稀疏程度不扩大 SQL 扫描范围。
  return {
    sql: `WITH picked AS MATERIALIZED (${pick.sql})
      SELECT f.id,f.library_id,f.folder,f.relative_path,f.media_type
      FROM picked p CROSS JOIN files f NOT INDEXED ON f.rowid=p.rid
      WHERE ${discoverPresent}${type === 'all' ? '' : ' AND f.media_type=?'}`,
    params: type === 'all' ? pick.params : [...pick.params, type],
  };
}

function rowRanges(min: number, span: number, count: number, salt: number): RowRange[] {
  return Array.from({ length: count }, (_, index) => {
    const lower = min + Math.floor(span * index / count);
    const upper = min + Math.floor(span * (index + 1) / count) - 1;
    const start = lower + Math.floor((mix(salt + index) / 2 ** 32) * (upper - lower + 1));
    return [lower, start, upper];
  });
}

function rowProbes(min: number, span: number, limit: number, salt: number): Statement {
  if (span <= smallSpan) return { sql: 'SELECT rowid AS rid FROM files NOT INDEXED ORDER BY rowid LIMIT ?', params: [smallSpan] };
  const ranges = rowRanges(min, span, Math.max(24, limit * 2), salt);
  // 每段向两侧寻址，遇到大段已删除的 rowid 仍能直接落到本段现存记录。
  return {
    sql: `WITH probes AS MATERIALIZED (SELECT value->>0 AS lo,value->>1 AS start,value->>2 AS hi FROM json_each(?))
      SELECT hit.value AS rid FROM probes CROSS JOIN json_each((SELECT json_group_array(rid) FROM (
        SELECT rowid AS rid FROM files NOT INDEXED WHERE rowid>=probes.start AND rowid<=probes.hi ORDER BY rowid ASC LIMIT 8
      ))) hit
      UNION ALL
      SELECT hit.value AS rid FROM probes CROSS JOIN json_each((SELECT json_group_array(rid) FROM (
        SELECT rowid AS rid FROM files NOT INDEXED WHERE rowid>=probes.lo AND rowid<probes.start ORDER BY rowid DESC LIMIT 8
      ))) hit`,
    params: [JSON.stringify(ranges)],
  };
}

function folderProbes(path: string, limit: number, descendants: boolean): Statement[] {
  const equality = { sql: 'folder=?', params: [path], subtree: false };
  const ranges = descendants ? [equality, { sql: 'folder>=? AND folder<?', params: [`${path}/`, `${path}0`], subtree: true }] : [equality];
  return ranges.map(({ sql, params, subtree }) => ({
    sql: `SELECT rid FROM (SELECT rowid AS rid FROM files INDEXED BY files_folder WHERE ${sql}
      ORDER BY ${subtree ? 'folder ASC,' : ''}taken_at DESC,id ASC LIMIT ?)
      UNION ALL
      SELECT rid FROM (SELECT rowid AS rid FROM files INDEXED BY files_folder WHERE ${sql}
      ORDER BY ${subtree ? 'folder DESC,' : ''}taken_at ASC,id DESC LIMIT ?)`,
    params: [...params, limit, ...params, limit],
  }));
}

function libraryProbes(library: string, type: MediaType, limit: number): Statement {
  // 按启用库和类型定位稀疏媒体，沿现有覆盖索引的顺序双向读取。
  return {
    sql: `SELECT rid FROM (SELECT rowid AS rid FROM files INDEXED BY files_overview
      WHERE library_id=? AND missing_at_ms IS NULL AND media_type=?
      ORDER BY thumb_ready ASC,metadata_status ASC,has_preview ASC,rowid ASC LIMIT ?)
      UNION ALL
      SELECT rid FROM (SELECT rowid AS rid FROM files INDEXED BY files_overview
      WHERE library_id=? AND missing_at_ms IS NULL AND media_type=?
      ORDER BY thumb_ready DESC,metadata_status DESC,has_preview DESC,rowid DESC LIMIT ?)`,
    params: [library, type, limit, library, type, limit],
  };
}

const typeIndexPrefix = `library_id=probes.library AND missing_at_ms IS NULL AND media_type=?
  AND thumb_ready=probes.thumbnail AND metadata_status=probes.state AND has_preview=probes.preview`;

async function sparseTypeProbes(executor: QueryExecutor, libraries: string[], type: MediaType, salt: number, signal?: AbortSignal): Promise<Statement | null> {
  // 现有类型索引的后置字段取固定状态组合，以便按隐含的 rowid 直接寻址。
  const prefixes: TypePrefix[] = [];
  for (const library of libraries) for (const thumbnail of [0, 1]) {
    for (const state of ['pending', 'done', 'failed']) for (const preview of [0, 1]) {
      prefixes.push([library, thumbnail, state, preview]);
    }
  }
  const [bounds] = await executor.run([{
    sql: `WITH probes AS MATERIALIZED (
      SELECT value->>0 AS library,value->>1 AS thumbnail,value->>2 AS state,value->>3 AS preview FROM json_each(?)
    )
    SELECT probes.*,
      (SELECT rowid FROM files INDEXED BY files_overview WHERE ${typeIndexPrefix} ORDER BY rowid ASC LIMIT 1) AS lower,
      (SELECT rowid FROM files INDEXED BY files_overview WHERE ${typeIndexPrefix} ORDER BY rowid DESC LIMIT 1) AS upper
    FROM probes`,
    params: [JSON.stringify(prefixes), type, type],
  }], undefined, signal);
  signal?.throwIfAborted();
  const ranges = (bounds as (Omit<TypeRange, 'lower' | 'upper'> & { lower: number | null; upper: number | null })[])
    .filter((bound): bound is TypeRange => bound.lower !== null && bound.upper !== null
      && Number.isSafeInteger(bound.lower) && Number.isSafeInteger(bound.upper) && bound.upper - bound.lower < 2 ** 45);
  if (!ranges.length) return null;
  const count = Math.min(64, Math.floor((sparseTypeBudget - 2 * prefixes.length) / (2 * sparseProbeDepth * ranges.length)));
  const probes = ranges.flatMap(({ library, thumbnail, state, preview, lower, upper }, index) => {
    const span = upper - lower + 1;
    const midpoint = lower + Math.floor(span / 2);
    // 每个非空前缀都查中点，其余探测位置随窗口变化。
    const steps: RowRange[] = [[lower, midpoint, upper], ...rowRanges(lower, span, Math.min(span, count - 1), mix(salt + index))];
    return steps.map((step) => [library, thumbnail, state, preview, ...step]);
  });
  return {
    sql: `WITH probes AS MATERIALIZED (
      SELECT value->>0 AS library,value->>1 AS thumbnail,value->>2 AS state,value->>3 AS preview,
        value->>4 AS lo,value->>5 AS start,value->>6 AS hi FROM json_each(?)
    )
    SELECT hit.value AS rid FROM probes CROSS JOIN json_each((SELECT json_group_array(rid) FROM (
      SELECT rowid AS rid FROM files INDEXED BY files_overview WHERE ${typeIndexPrefix}
        AND rowid>=probes.start AND rowid<=probes.hi ORDER BY rowid ASC LIMIT ${sparseProbeDepth}
    ))) hit
    UNION ALL
    SELECT hit.value AS rid FROM probes CROSS JOIN json_each((SELECT json_group_array(rid) FROM (
      SELECT rowid AS rid FROM files INDEXED BY files_overview WHERE ${typeIndexPrefix}
        AND rowid>=probes.lo AND rowid<probes.start ORDER BY rowid DESC LIMIT ${sparseProbeDepth}
    ))) hit`,
    params: [JSON.stringify(probes), type, type],
  };
}

function groupRows(rows: DiscoverCandidate[], pack: boolean, limit: number): DiscoverCandidate[][] {
  const folders = new Map<string, { groups: DiscoverCandidate[][]; pack?: DiscoverCandidate[] }>();
  for (const row of rows) {
    let folder = folders.get(row.folder);
    if (!folder) {
      folder = { groups: [] };
      folders.set(row.folder, folder);
    }
    if (!pack || row.media_type !== 'image') {
      folder.groups.push([row]);
      continue;
    }
    if (!folder.pack || folder.pack.length === 3) {
      folder.pack = [];
      folder.groups.push(folder.pack);
    }
    folder.pack.push(row);
  }
  // 每个目录先出一组，大目录的后续组在下一轮补齐。
  return [...folders.values()].flatMap(({ groups }) => groups.map((group, depth) => ({ group, depth })))
    .sort((a, b) => a.depth - b.depth).slice(0, limit).map(({ group }) => group);
}

export async function discoverGroups(
  db: Database.Database, executor: QueryExecutor, query: DiscoverQuery, scope: Scope, signal?: AbortSignal,
): Promise<DiscoverCandidate[][]> {
  signal?.throwIfAborted();
  if (scope?.size === 0) return [];
  const range = rowIdRange(db);
  if (range.min === null || range.max === null) return [];
  const salt = mix(query.seed ^ Math.round(query.position * 0xffffffff));
  const span = range.max - range.min + 1;
  const visible = new Map<string, DiscoverCandidate>();
  async function sample(picks: Statement[], type = query.type) {
    if (!picks.length) return;
    const results = await executor.run(picks.map((pick) => candidates(pick, type)), undefined, signal) as DiscoverCandidate[][];
    signal?.throwIfAborted();
    for (const batch of results) for (const row of batch) {
      if (discoverAllowed(row, scope, type)) visible.set(row.id, row);
    }
  }
  const groups = () => groupRows(ranked(visible.values(), salt, (row) => row.id), query.pack, query.limit);
  const canUseRowids = Number.isSafeInteger(range.min) && Number.isSafeInteger(range.max) && span < 2 ** 45;
  if (canUseRowids) await sample([rowProbes(range.min, span, query.limit, salt)]);
  let result = groups();
  if ((!canUseRowids || span > smallSpan) && result.length < query.limit) {
    const paths = scope === null ? [] : ranked(scope, salt, (path) => path)
      .filter((path) => !path.includes('/') || !withinScope(path.slice(0, path.lastIndexOf('/')), scope)).slice(0, maxProbeScopes);
    const libraries = scope === null
      ? (db.prepare('SELECT id FROM libraries WHERE enabled=1 ORDER BY id LIMIT 64').all() as { id: string }[]).map(({ id }) => id)
      : new Set(paths.map((path) => path.split('/', 1)[0]!));
    const selected = ranked(libraries, salt, (library) => library).slice(0, maxProbeScopes);
    const types = query.type === 'all' ? MediaType.options : [query.type];
    const perLibrary = Math.max(8, Math.ceil(768 / (selected.length * types.length || 1)));
    const perPath = Math.max(8, Math.ceil(384 / (paths.length || 1)));
    await sample([
      ...selected.flatMap((library) => types.map((type) => libraryProbes(library, type, perLibrary))),
      ...paths.flatMap((path) => folderProbes(path, perPath, true)),
    ]);
    if (!visible.size && scope !== null && query.type !== 'all' && selected.length) {
      // 权限与指定类型的交集可能落在两种索引首尾之间。空样本时只在类型索引的分段位置补查。
      const probes = await sparseTypeProbes(executor, selected, query.type, salt, signal);
      if (probes) await sample([probes]);
    }
    result = groups();
  }
  if (query.pack && (!canUseRowids || span > smallSpan)) {
    const paths = new Set(result.filter((group) => group.length < 3 && group[0]!.media_type === 'image')
      .map((group) => group[0]!.folder));
    if (paths.size) {
      await sample([...paths].flatMap((path) => folderProbes(path, 8, false)), 'image');
      result = groups();
    }
  }
  return result;
}
