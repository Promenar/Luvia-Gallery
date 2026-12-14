import type Database from 'better-sqlite3';
import type { MediaType, TrashBatchResult, TrashItemResult, TrashList, TrashMediaBody, TrashQuery } from '@luvia/contracts';
import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync, closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readSync, realpathSync, renameSync, rmdirSync, unlinkSync, type BigIntStats,
} from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import sharp from 'sharp';
import { thumbHashToDataURL } from 'thumbhash';
import { appendLibraryChange } from './library-changes.ts';
import { cacheKey, cachePath } from './media-cache.ts';
import { isTrashDirectory, trashDirectoryName } from './paths.ts';
import { updateTrashFolderStats } from './folder-covers.ts';
import { statFields } from '../watch/file-info.ts';
import { publishLibraryEvent } from '../worker/watch-events.ts';

const storeName = trashDirectoryName;
const payloadName = 'payload';
const listed = "phase IN ('trashed','restoring')";
const recovering = "phase IN ('moving','restoring') OR (phase='restored' AND cleanup_pending=1)";
type Value = string | number | null;
type MediaRow = Record<string, Value> & {
  id: string; library_id: string; relative_path: string; name: string; folder: string; media_type: MediaType;
  size: number; modified_at: number; cache_generation: number; missing_at_ms: number | null;
  dev: string | null; ino: string | null; mtime_ms: number | null; head_hash: string | null;
  thumbhash: string | null; thumb_ready: number; has_preview: number;
};
type LibraryRow = { id: string; name: string; root: string; enabled: number };
type ResolvedRoot = Pick<LibraryRow, 'id' | 'root'> & { actual: string | null };
type TrashRow = {
  seq: number; id: string; media_id: string; library_id: string; library_name: string; relative_path: string;
  name: string; media_type: MediaType; trashed_at_ms: number; stage_key: string; stage_ino: string | null;
  phase: 'moving' | 'trashed' | 'restoring' | 'restored' | 'failed'; cleanup_pending: number;
  root_real: string; root_dev: string; root_ino: string; parent_ino: string;
  file_dev: string; file_ino: string; file_mtime_ns: string;
  source_size: number; source_modified: number; source_generation: number;
  snapshot: string | null; relations: string | null;
};
type Item = TrashMediaBody['items'][number];
type Relations = {
  favorites: { user_id: string; created_at: number }[];
  albums: { album_id: string; created_at: number }[];
  covers: { id: string }[];
};

export class TrashError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly conflict: boolean;
  constructor(code: string, message: string, retryable = true, conflict = false) {
    super(message);
    this.code = code;
    this.retryable = retryable;
    this.conflict = conflict;
  }
}
const targetConflict = () => new TrashError('PATH_OCCUPIED', '原位置已有同名文件，请移走同名文件后重试', true, true);
const parentUnavailable = () => new TrashError('PARENT_UNAVAILABLE', '原目录未找到或已变化，请确认原目录后重试', true, true);
const mediaChanged = () => new TrashError('MEDIA_CHANGED', '媒体已发生变化，请刷新后重试', false);
const partial = () => new TrashError('OPERATION_PARTIAL', '回收站操作中断，保留了文件和操作记录，请重试');
const offline = () => new TrashError('LIBRARY_UNAVAILABLE', '无法确认媒体库挂载或回收站目录，请检查挂载后重试');
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

function publicError(error: unknown): TrashError {
  if (error instanceof TrashError) return error;
  switch (errorCode(error)) {
    case 'EROFS': case 'EACCES': case 'EPERM':
      return new TrashError('MEDIA_READ_ONLY', '媒体库或原目录不可写，请检查挂载和权限后重试');
    case 'EXDEV':
      return new TrashError('CROSS_DEVICE', '原文件和回收站位于不同挂载，无法在同一文件系统内移动', false);
    case 'EMLINK': case 'ENOSYS': case 'EOPNOTSUPP': case 'ENOTSUP':
      return new TrashError('RESTORE_UNSUPPORTED', '当前文件系统无法安全还原，请检查挂载对硬链接的支持');
    default: return partial();
  }
}

function result(id: string, mediaId: string | null, status: 'trashed' | 'restored'): TrashItemResult {
  return { id, mediaId, status };
}
function failed(id: string, mediaId: string | null, error: unknown): TrashItemResult {
  const item = publicError(error);
  return { id, mediaId, status: item.conflict ? 'conflict' : 'failed', error: { code: item.code, message: item.message, retryable: item.retryable } };
}

function optionalStat(file: string): BigIntStats | null {
  try { return lstatSync(file, { bigint: true }); }
  catch (error) { if (errorCode(error) === 'ENOENT') return null; throw error; }
}
function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** 每一级目录均拒绝符号链接，在 Linux 中从已打开的父目录定位下一级。 */
function pinDirectory(absolute: string, from = absolute) {
  const fd = openSync(from, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const identity = fstatSync(fd, { bigint: true });
    const pinned = process.platform === 'linux' ? `/proc/self/fd/${fd}` : absolute;
    return {
      absolute, pinned, identity,
      verify() {
        const current = lstatSync(absolute, { bigint: true });
        if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) throw offline();
      },
      sync() { if (process.platform === 'linux') fsyncSync(fd); },
      close() { closeSync(fd); },
    };
  } catch (error) { closeSync(fd); throw error; }
}
type Pinned = ReturnType<typeof pinDirectory>;

function withRoot<T>(library: LibraryRow, operation: TrashRow | null, task: (root: Pinned) => T): T {
  if (!library.enabled) throw offline();
  let absolute: string;
  try { absolute = realpathSync(library.root); } catch { throw offline(); }
  if (isTrashDirectory(absolute)) throw offline();
  const root = pinDirectory(absolute);
  try {
    if (operation && (root.absolute !== operation.root_real || String(root.identity.dev) !== operation.root_dev || String(root.identity.ino) !== operation.root_ino)) throw offline();
    return task(root);
  } finally { root.close(); }
}

function withParent<T>(root: Pinned, relative: string, task: (parent: Pinned, target: string) => T): T {
  const parts = relative.split('/');
  const name = parts.pop()!;
  if (relative.includes('\\') || relative.includes('\0') || [...parts, name].some((part) => !part || part === '.' || part === '..') || isTrashDirectory(relative)) throw mediaChanged();
  const opened: Pinned[] = [];
  let parent = root;
  try {
    for (const part of parts) {
      try { parent = pinDirectory(path.join(parent.absolute, part), path.join(parent.pinned, part)); }
      catch (error) {
        if (['ENOENT','ENOTDIR','ELOOP'].includes(errorCode(error) ?? '')) {
          throw parentUnavailable();
        }
        throw error;
      }
      opened.push(parent);
    }
    return task(parent, path.join(parent.pinned, name));
  } finally { for (const directory of opened.reverse()) directory.close(); }
}

function ensureWritable(directory: Pinned): void {
  if ((directory.identity.mode & 0o222n) === 0n) throw new TrashError('MEDIA_READ_ONLY', '媒体库或原目录为只读，请检查权限后重试');
  accessSync(directory.pinned, constants.W_OK);
}

function withStore<T>(root: Pinned, create: boolean, task: (store: Pinned) => T): T {
  const filename = path.join(root.pinned, storeName);
  if (create) {
    try { mkdirSync(filename, { mode: 0o700 }); root.sync(); }
    catch (error) { if (errorCode(error) !== 'EEXIST') throw error; }
  }
  const store = pinDirectory(path.join(root.absolute, storeName), filename);
  try {
    verifyPrivateDirectory(root, store);
    return task(store);
  } finally { store.close(); }
}
function verifyPrivateDirectory(root: Pinned, directory: Pinned): void {
  if (directory.identity.dev !== root.identity.dev || (directory.identity.mode & 0o077n) !== 0n ||
      (process.geteuid && BigInt(process.geteuid()) !== directory.identity.uid)) throw offline();
}

function getEntry(db: Database.Database, id: string): TrashRow | undefined {
  return db.prepare('SELECT * FROM media_trash WHERE id=?').get(id) as TrashRow | undefined;
}
function getLibrary(db: Database.Database, id: string): LibraryRow {
  const library = db.prepare('SELECT id,name,root,enabled FROM libraries WHERE id=?').get(id) as LibraryRow | undefined;
  if (!library) throw offline();
  return library;
}
function getMedia(db: Database.Database, id: string): MediaRow | undefined {
  return db.prepare('SELECT * FROM files WHERE id=?').get(id) as MediaRow | undefined;
}
/** 文件移动前确保意图已持久化，移除还原链接前确保索引提交已持久化。 */
function durable<T>(db: Database.Database, work: () => T): T {
  const synchronous = db.pragma('synchronous', { simple: true }) as number;
  if (synchronous < 2) db.pragma('synchronous = FULL');
  try { return db.transaction(work).immediate(); }
  finally { if (synchronous < 2) db.pragma(`synchronous = ${synchronous}`); }
}
function matchesOperation(file: BigIntStats | null, op: TrashRow): boolean {
  return !!file?.isFile() && file.dev.toString() === op.file_dev && file.ino.toString() === op.file_ino &&
    file.size === BigInt(op.source_size) && file.mtimeNs.toString() === op.file_mtime_ns;
}
function matchesSource(row: MediaRow, source: Item['source']): boolean {
  return row.size === source.size && row.modified_at === source.modifiedAt && row.cache_generation === source.generation;
}
function sameIndex(row: MediaRow, op: TrashRow): boolean {
  return row.library_id === op.library_id && row.relative_path === op.relative_path && row.dev === op.file_dev && row.ino === op.file_ino &&
    matchesSource(row, { size: op.source_size, modifiedAt: op.source_modified, generation: op.source_generation });
}
function verifySource(row: MediaRow, target: string): BigIntStats {
  const file = optionalStat(target);
  if (!file?.isFile() || row.missing_at_ms !== null || row.mtime_ms === null || !row.dev || !row.ino || row.ino === '0') throw mediaChanged();
  const info = statFields(file);
  if (info.size !== row.size || info.mtimeMs !== row.mtime_ms || Math.floor(info.mtimeMs / 1000) !== row.modified_at || info.dev !== row.dev || info.ino !== row.ino) throw mediaChanged();
  if (file.nlink !== 1n) throw new TrashError('MEDIA_SHARED', '该媒体与其他文件路径共享实体，无法单独移入回收站', false);
  if (row.head_hash) {
    const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const actual = fstatSync(fd, { bigint: true });
      if (actual.dev !== file.dev || actual.ino !== file.ino || actual.size !== file.size || actual.mtimeNs !== file.mtimeNs) throw mediaChanged();
      const bytes = Buffer.alloc(65_536);
      const length = readSync(fd, bytes, 0, bytes.length, 0);
      if (createHash('sha256').update(bytes.subarray(0, length)).digest('hex') !== row.head_hash) throw mediaChanged();
    } finally { closeSync(fd); }
  }
  return file;
}

function verifyAvailable(db: Database.Database, libraryId: string, mediaId: string): void {
  if (db.prepare('SELECT 1 FROM scan_locks WHERE library_id=? AND lease_expires_at>unixepoch()').get(libraryId)) {
    throw new TrashError('LIBRARY_BUSY', '媒体库正在扫描，请稍后重试');
  }
  // 撤销已过期扫描的令牌，阻止旧作业在文件移动后继续提交快照。
  db.prepare('DELETE FROM scan_locks WHERE library_id=? AND lease_expires_at<=unixepoch()').run(libraryId);
  if (db.prepare("SELECT 1 FROM media_operations WHERE media_id=? AND state IN ('pending','file_deleted')").get(mediaId) ||
      db.prepare("SELECT 1 FROM editor_overwrites WHERE media_id=? AND status IN ('pending','attention')").get(mediaId)) {
    throw new TrashError('MEDIA_BUSY', '该媒体已有操作正在处理，请稍后重试');
  }
}
function getEnabledRoots(db: Database.Database): Pick<LibraryRow, 'id' | 'root'>[] {
  return db.prepare('SELECT id,root FROM libraries WHERE enabled=1 ORDER BY id').all() as Pick<LibraryRow, 'id' | 'root'>[];
}
async function resolveEnabledRoots(db: Database.Database): Promise<ResolvedRoot[]> {
  return Promise.all(getEnabledRoots(db).map(async (library) => ({
    ...library, actual: await realpath(library.root).catch(() => null),
  })));
}
function verifyUnshared(db: Database.Database, checked: ResolvedRoot[], libraryId: string, target: string, identity: BigIntStats): void {
  const current = getEnabledRoots(db);
  if (current.length !== checked.length || current.some((root, i) => root.id !== checked[i]!.id || root.root !== checked[i]!.root)) {
    throw new TrashError('LIBRARY_BUSY', '媒体库配置刚刚变化，请稍后重试');
  }
  for (const library of checked) {
    if (library.id === libraryId) continue;
    if ((library.actual && isInside(library.actual, target)) || db.prepare('SELECT 1 FROM file_watch_index WHERE library_id=? AND dev=? AND ino=?')
      .get(library.id, String(identity.dev), String(identity.ino))) {
      throw new TrashError('MEDIA_SHARED', '该文件被多个媒体库共同索引，请调整重叠的媒体库范围后重试');
    }
  }
}

function recordMove(db: Database.Database, item: Item, checked: ResolvedRoot[]): TrashRow {
  return durable(db, () => {
    const previous = getEntry(db, item.operationId);
    if (previous) {
      if (previous.media_id !== item.mediaId || previous.source_size !== item.source.size || previous.source_modified !== item.source.modifiedAt || previous.source_generation !== item.source.generation) {
        throw new TrashError('OPERATION_CONFLICT', '操作编号已用于其他媒体或源版本', false);
      }
      if (previous.phase === 'failed') throw mediaChanged();
      return previous;
    }
    const row = getMedia(db, item.mediaId);
    if (!row) throw new TrashError('NOT_FOUND', '媒体不存在或已移入回收站', false);
    if (!matchesSource(row, item.source)) throw mediaChanged();
    if (db.prepare("SELECT 1 FROM media_trash WHERE media_id=? AND phase IN ('moving','trashed','restoring')").get(row.id)) {
      throw new TrashError('MEDIA_BUSY', '该媒体已有回收站操作正在处理');
    }
    verifyAvailable(db, row.library_id, row.id);
    const library = getLibrary(db, row.library_id);
    return withRoot(library, null, (root) => withParent(root, row.relative_path, (parent, target) => {
      const info = verifySource(row, target);
      verifyUnshared(db, checked, library.id, path.join(parent.absolute, path.basename(row.relative_path)), info);
      if (root.identity.dev !== parent.identity.dev) throw publicError({ code: 'EXDEV' });
      ensureWritable(root); ensureWritable(parent);
      db.prepare(`INSERT INTO media_trash(id,media_id,library_id,library_name,relative_path,name,media_type,trashed_at_ms,
        stage_key,phase,root_real,root_dev,root_ino,parent_ino,file_dev,file_ino,file_mtime_ns,
        source_size,source_modified,source_generation,last_attempt_at_ms)
        VALUES (?,?,?,?,?,?,?,?,?,'moving',?,?,?,?,?,?,?,?,?,?,?)`)
        .run(item.operationId, row.id, row.library_id, library.name, row.relative_path, row.name, row.media_type, Date.now(), randomUUID(),
          root.absolute, String(root.identity.dev), String(root.identity.ino), String(parent.identity.ino), String(info.dev), String(info.ino), String(info.mtimeNs),
          row.size, row.modified_at, row.cache_generation, Date.now());
      return getEntry(db, item.operationId)!;
    }));
  });
}

function emit(db: Database.Database, op: TrashRow, folder: string, restored: boolean): void {
  appendLibraryChange(db, op.library_id, {
    ts: new Date().toISOString(), kind: restored ? 'restored' : 'removed', path: op.relative_path, fromPath: null, isDir: false, mediaId: op.media_id, source: 'scan',
  });
  publishLibraryEvent(db, { libraryId: op.library_id, source: 'scan', folders: [folder], added: Number(restored), removed: Number(!restored), updated: 0, moved: 0 });
}

function detach(db: Database.Database, op: TrashRow, row: MediaRow, stage: Pinned): void {
  const relations: Relations = {
    favorites: db.prepare("SELECT user_id,created_at FROM favorites WHERE item_type='file' AND item_id=?").all(row.id) as Relations['favorites'],
    albums: db.prepare('SELECT album_id,created_at FROM album_items WHERE file_id=?').all(row.id) as Relations['albums'],
    covers: db.prepare('SELECT id FROM albums WHERE cover_id=?').all(row.id) as Relations['covers'],
  };
  db.prepare("DELETE FROM favorites WHERE item_type='file' AND item_id=?").run(row.id);
  db.prepare('UPDATE albums SET cover_id=NULL WHERE cover_id=?').run(row.id);
  db.prepare('DELETE FROM files WHERE id=?').run(row.id);
  db.prepare("UPDATE media_trash SET phase='trashed',stage_ino=?,snapshot=?,relations=?,trashed_at_ms=? WHERE id=?")
    .run(String(stage.identity.ino), JSON.stringify(row), JSON.stringify(relations), Date.now(), op.id);
  updateTrashFolderStats(db, row.folder, -1);
  emit(db, op, row.folder, false);
}

function finishMove(db: Database.Database, id: string): TrashRow {
  const outcome = durable(db, () => {
    const op = getEntry(db, id);
    if (!op || op.phase === 'failed') throw mediaChanged();
    if (op.phase !== 'moving') return { op };
    const row = getMedia(db, op.media_id);
    if (!row || !sameIndex(row, op)) throw partial();
    verifyAvailable(db, op.library_id, op.media_id);
    return withRoot(getLibrary(db, op.library_id), op, (root) => {
      if (!validStageKey(op.stage_key)) throw partial();
      return withStore(root, true, (store) => {
        const stagePath = path.join(store.pinned, op.stage_key);
        try { mkdirSync(stagePath, { mode: 0o700 }); store.sync(); }
        catch (error) { if (errorCode(error) !== 'EEXIST') throw error; }
        const stage = pinDirectory(path.join(store.absolute, op.stage_key), stagePath);
        let removeEmptyStage = false;
        try {
          verifyPrivateDirectory(root, stage);
          const staged = path.join(stage.pinned, payloadName);
          const rejectMove = (error: TrashError) => {
            db.prepare("UPDATE media_trash SET phase='failed' WHERE id=?").run(op.id);
            removeEmptyStage = true;
            return { op, error };
          };
          const completeMove = () => {
            root.verify(); store.verify(); stage.verify();
            stage.sync(); store.sync();
            detach(db, op, row, stage);
            return { op: getEntry(db, id)! };
          };
          const stored = optionalStat(staged);
          // 目录可能在上次 rename 提交到磁盘后被移走。已有正确暂存时只对账索引。
          if (matchesOperation(stored, op)) return completeMove();

          try {
            return withParent(root, op.relative_path, (parent, target) => {
              if (String(parent.identity.ino) !== op.parent_ino || parent.identity.dev !== root.identity.dev) {
                if (stored) throw partial();
                return rejectMove(mediaChanged());
              }
              let actual = stored;
              if (!actual) {
                const source = optionalStat(target);
                if (!source || !matchesOperation(source, op) || source.nlink !== 1n) return rejectMove(mediaChanged());
                root.verify(); parent.verify(); store.verify(); stage.verify();
                try { renameSync(target, staged); }
                catch (error) { if (errorCode(error) === 'EXDEV') return rejectMove(publicError(error)); throw error; }
                actual = optionalStat(staged);
                if (matchesOperation(actual, op)) {
                  parent.sync();
                  return completeMove();
                }
              }
              // 外部程序紧邻 rename 更换目录项时，把替换文件无覆盖送回。原路径同时被占用时保留暂存供检查。
              root.verify(); parent.verify(); store.verify(); stage.verify();
              if (!actual?.isFile()) throw partial();
              try { linkSync(staged, target); }
              catch (error) {
                const current = optionalStat(target);
                if (errorCode(error) !== 'EEXIST' || current?.dev !== actual.dev || current.ino !== actual.ino) throw partial();
              }
              parent.sync(); unlinkSync(staged); stage.sync();
              return rejectMove(mediaChanged());
            });
          } catch (error) {
            if (!stored && error instanceof TrashError && error.code === 'PARENT_UNAVAILABLE') return rejectMove(mediaChanged());
            throw error;
          }
        } finally {
          stage.close();
          if (removeEmptyStage) { try { rmdirSync(stagePath); store.sync(); } catch { /* 空目录不会被索引。 */ } }
        }
      });
    });
  });
  if ('error' in outcome && outcome.error) throw outcome.error;
  return outcome.op;
}

function restoreIndex(db: Database.Database, op: TrashRow, file: BigIntStats): void {
  if (!op.snapshot || !op.relations) throw partial();
  const row = JSON.parse(op.snapshot) as MediaRow;
  const relations = JSON.parse(op.relations) as Relations;
  const identity = statFields(file);
  row.dev = identity.dev; row.ino = identity.ino; row.mtime_ms = identity.mtimeMs;
  row.missing_at_ms = null; row.scan_marker = null;
  const cached = (variant: { kind: 'thumb'; size: 's' | 'm' | 'l' } | { kind: 'preview' }) =>
    !!db.prepare('SELECT 1 FROM cache_entries WHERE cache_key=?').get(cacheKey(row, variant));
  row.thumb_ready = Number((['s','m','l'] as const).some((size) => cached({ kind: 'thumb', size })));
  row.has_preview = Number(cached({ kind: 'preview' }));
  const present = db.prepare('PRAGMA table_info(files)').all() as { name: string }[];
  const columns = present.map((column) => column.name).filter((name) => Object.hasOwn(row, name));
  db.prepare(`INSERT INTO files(${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`).run(...columns.map((column) => row[column]));
  for (const favorite of relations.favorites) db.prepare(`INSERT OR IGNORE INTO favorites(user_id,item_id,item_type,created_at)
    SELECT id,?,'file',? FROM users WHERE id=?`).run(row.id, favorite.created_at, favorite.user_id);
  for (const album of relations.albums) db.prepare(`INSERT OR IGNORE INTO album_items(album_id,file_id,created_at)
    SELECT id,?,? FROM albums WHERE id=?`).run(row.id, album.created_at, album.album_id);
  for (const album of relations.covers) db.prepare('UPDATE albums SET cover_id=? WHERE id=? AND cover_id IS NULL').run(row.id, album.id);
  updateTrashFolderStats(db, row.folder, 1);
  db.prepare("UPDATE media_trash SET phase='restored',cleanup_pending=1,snapshot=NULL,relations=NULL WHERE id=?").run(op.id);
  emit(db, op, row.folder, true);
}

function validStageKey(key: string): boolean { return /^[0-9a-f-]{36}$/.test(key); }
function withStage<T>(root: Pinned, op: TrashRow, task: (stage: Pinned, staged: string, store: Pinned) => T): T {
  if (!validStageKey(op.stage_key) || !op.stage_ino) throw partial();
  return withStore(root, false, (store) => {
    const stage = pinDirectory(path.join(store.absolute, op.stage_key), path.join(store.pinned, op.stage_key));
    try {
      verifyPrivateDirectory(root, stage);
      if (String(stage.identity.ino) !== op.stage_ino) throw offline();
      return task(stage, path.join(stage.pinned, payloadName), store);
    } finally { stage.close(); }
  });
}

function restoreOne(db: Database.Database, id: string): TrashRow {
  return durable(db, () => {
    const item = getEntry(db, id);
    if (!item || item.phase === 'failed') throw new TrashError('NOT_FOUND', '回收站条目不存在', false);
    if (item.phase === 'moving') throw partial();
    if (item.phase === 'restored' || item.phase === 'restoring') return item;
    verifyAvailable(db, item.library_id, item.media_id);
    withRoot(getLibrary(db, item.library_id), item, (root) => withParent(root, item.relative_path, (parent, target) => {
      if (parent.identity.dev !== root.identity.dev) throw publicError({ code: 'EXDEV' });
      if (optionalStat(target)) throw targetConflict();
      ensureWritable(parent);
      db.prepare("UPDATE media_trash SET phase='restoring',parent_ino=?,last_attempt_at_ms=? WHERE id=?")
        .run(String(parent.identity.ino), Date.now(), id);
    }));
    return getEntry(db, id)!;
  });
}

function finishRestore(db: Database.Database, id: string): TrashRow {
  const outcome = durable(db, () => {
    const op = getEntry(db, id);
    if (!op || op.phase === 'failed') throw new TrashError('NOT_FOUND', '回收站条目不存在', false);
    if (op.phase !== 'restoring') return { op };
    verifyAvailable(db, op.library_id, op.media_id);
    return withRoot(getLibrary(db, op.library_id), op, (root) => withStage(root, op, (stage, staged, store) => {
      if (!matchesOperation(optionalStat(staged), op)) throw offline();
      const returnToTrash = (error: TrashError) => {
        // 后续显式还原重新绑定目录。已经随外部目录移动的链接须保留。
        db.prepare("UPDATE media_trash SET phase='trashed' WHERE id=?").run(id);
        return { op, error };
      };
      try {
        return withParent(root, op.relative_path, (parent, target) => {
          if (String(parent.identity.ino) !== op.parent_ino || parent.identity.dev !== root.identity.dev) return returnToTrash(parentUnavailable());
          const verifyParent = () => {
            try { parent.verify(); }
            catch (error) {
              if (error instanceof TrashError || ['ENOENT','ENOTDIR','ELOOP'].includes(errorCode(error) ?? '')) throw parentUnavailable();
              throw error;
            }
          };
          const existing = optionalStat(target);
          if (existing && !matchesOperation(existing, op)) return returnToTrash(targetConflict());
          if (getMedia(db, op.media_id) || db.prepare('SELECT 1 FROM files WHERE library_id=? AND relative_path=?').get(op.library_id, op.relative_path)) {
            return returnToTrash(new TrashError('INDEX_CONFLICT', '原路径仍有同名索引。请在媒体库对账完成后重试，缺失文件的索引可能要到宽限期结束才会移除', true, true));
          }
          const snapshot = JSON.parse(op.snapshot!) as MediaRow;
          if (!db.prepare('SELECT 1 FROM folders WHERE path=? AND missing_at_ms IS NULL').get(snapshot.folder)) {
            return returnToTrash(new TrashError('INDEX_CONFLICT', '原目录索引还在同步，请对账后重试', true, true));
          }
          root.verify(); verifyParent(); store.verify(); stage.verify();
          if (!existing) {
            try { linkSync(staged, target); }
            catch (error) {
              // link 是原子无覆盖操作；这里发生的同名冲突由管理员移走后重试。
              return returnToTrash(errorCode(error) === 'EEXIST' ? targetConflict() : publicError(error));
            }
          }
          const visible = optionalStat(target);
          if (!visible || !matchesOperation(visible, op)) throw offline();
          parent.sync();
          root.verify(); verifyParent();
          restoreIndex(db, op, visible);
          return { op: getEntry(db, id)! };
        });
      } catch (error) {
        if (error instanceof TrashError && error.code === 'PARENT_UNAVAILABLE') return returnToTrash(error);
        throw error;
      }
    }));
  });
  if ('error' in outcome && outcome.error) throw outcome.error;
  return outcome.op;
}

function cleanupRestored(db: Database.Database, op: TrashRow): void {
  if (!op.cleanup_pending) return;
  db.transaction(() => {
    const current = getEntry(db, op.id);
    if (!current || current.phase !== 'restored' || !current.cleanup_pending) return;
    withRoot(getLibrary(db, op.library_id), op, (root) => {
      try {
        withStage(root, op, (stage, staged, store) => {
          const info = optionalStat(staged);
          if (info) {
            // 目标已提交；仅清理由回收站建立且仍有另一个链接的原文件。
            if (!matchesOperation(info, op) || info.nlink < 2n) throw partial();
            root.verify(); store.verify(); stage.verify(); unlinkSync(staged); stage.sync();
          }
          rmdirSync(path.join(store.pinned, op.stage_key)); store.sync();
        });
      } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
    });
    db.prepare('UPDATE media_trash SET cleanup_pending=0 WHERE id=?').run(op.id);
  }).immediate();
}

export async function trashMedia(db: Database.Database, items: TrashMediaBody['items']): Promise<TrashBatchResult> {
  const results: TrashItemResult[] = [];
  const roots = await resolveEnabledRoots(db);
  for (const item of items) {
    try {
      const operation = recordMove(db, item, roots);
      const row = operation.phase === 'moving' ? finishMove(db, operation.id) : operation;
      results.push(result(item.operationId, item.mediaId, row.phase === 'restored' ? 'restored' : 'trashed'));
    } catch (error) { results.push(failed(item.operationId, item.mediaId, error)); }
    await setImmediate();
  }
  return { items: results };
}

export async function restoreTrash(db: Database.Database, ids: string[]): Promise<TrashBatchResult> {
  const results: TrashItemResult[] = [];
  for (const id of ids) {
    try {
      const row = restoreOne(db, id);
      const restored = row.phase === 'restoring' ? finishRestore(db, id) : row;
      try { cleanupRestored(db, restored); } catch { /* 已还原；恢复任务只会清理多余的内部链接。 */ }
      if (restored.phase !== 'restored') throw partial();
      results.push(result(id, row.media_id, 'restored'));
    } catch (error) { results.push(failed(id, getEntry(db, id)?.media_id ?? null, error)); }
    await setImmediate();
  }
  return { items: results };
}

export function recoverMediaTrash(db: Database.Database): void {
  const rows = db.prepare(`SELECT * FROM media_trash WHERE (${recovering}) AND last_attempt_at_ms<=? ORDER BY last_attempt_at_ms,seq LIMIT 12`)
    .all(Date.now() - 1000) as TrashRow[];
  for (const row of rows) {
    try {
      db.prepare('UPDATE media_trash SET last_attempt_at_ms=? WHERE id=?').run(Date.now(), row.id);
      if (row.phase === 'moving') finishMove(db, row.id);
      else cleanupRestored(db, row.phase === 'restoring' ? finishRestore(db, row.id) : row);
    } catch { /* 挂载未就绪或待处理的磁盘状态保持原记录，后续再次核对。 */ }
  }
}

export function listTrash(db: Database.Database, query: TrashQuery): TrashList {
  let cursor: number | null = null;
  if (query.cursor) {
    const payload = Buffer.from(query.cursor, 'base64url').toString();
    const [type, seq] = payload.split(':');
    cursor = Number(seq);
    if (type !== (query.type ?? 'all') || !Number.isSafeInteger(cursor) || cursor < 1 || Buffer.from(`${type}:${cursor}`).toString('base64url') !== query.cursor) {
      throw new TrashError('VALIDATION', '分页游标无效', false);
    }
  }
  return db.transaction(() => {
    const filter = listed + (query.type ? ' AND media_type=?' : '');
    const params = query.type ? [query.type] : [];
    const rows = db.prepare(`SELECT seq,id,media_id,name,media_type,relative_path,library_id,library_name,trashed_at_ms
      FROM media_trash WHERE ${filter}${cursor === null ? '' : ' AND seq<?'} ORDER BY seq DESC LIMIT ?`)
      .all(...params, ...(cursor === null ? [] : [cursor]), query.limit + 1) as TrashRow[];
    const total = (db.prepare(`SELECT count(*) AS n FROM media_trash WHERE ${filter}`).get(...params) as { n: number }).n;
    const more = rows.length > query.limit;
    if (more) rows.pop();
    return {
      items: rows.map((row) => ({ id: row.id, mediaId: row.media_id, name: row.name, type: row.media_type, originalPath: row.relative_path,
        libraryId: row.library_id, libraryName: row.library_name, trashedAt: row.trashed_at_ms,
        thumbnailUrl: row.media_type === 'audio' ? null : `/api/v2/admin/trash/${encodeURIComponent(row.id)}/thumbnail` })),
      total, nextCursor: more ? Buffer.from(`${query.type ?? 'all'}:${rows.at(-1)!.seq}`).toString('base64url') : null,
    };
  })();
}

let activeThumbnails = 0;
const waitingThumbnails: (() => void)[] = [];
/** 缩略图优先复用缓存，再读 ThumbHash；仅为静态图片补做有限尺寸的小图。 */
export async function trashThumbnail(db: Database.Database, id: string, cacheDir: string): Promise<{ body: Buffer; mime: string } | null> {
  const op = getEntry(db, id);
  if (!op || !['trashed', 'restoring'].includes(op.phase) || !op.snapshot || op.media_type === 'audio') return null;
  const source = JSON.parse(op.snapshot) as MediaRow;
  if (activeThumbnails >= 4) {
    if (waitingThumbnails.length >= 128) throw new TrashError('THUMBNAIL_BUSY', '小图预览正在处理，请稍后重试');
    await new Promise<void>((ready) => waitingThumbnails.push(ready));
  } else activeThumbnails++;
  let fd: number | null = null;
  try {
    for (const size of ['s', 'm', 'l'] as const) {
      const file = cachePath(cacheDir, source, { kind: 'thumb', size });
      try {
        const info = await stat(file);
        if (!info.isFile() || info.size > 4_000_000) continue;
        const body = await sharp(await readFile(file)).resize(192, 192, { fit: 'inside', withoutEnlargement: true }).webp().toBuffer();
        return { body, mime: 'image/webp' };
      } catch { /* 已被缓存回收时尝试下一尺寸。 */ }
    }
    if (source.thumbhash && source.thumbhash.length <= 64) {
      try {
        const uri = thumbHashToDataURL(Buffer.from(source.thumbhash, 'base64'));
        return { body: Buffer.from(uri.slice('data:image/png;base64,'.length), 'base64'), mime: 'image/png' };
      } catch { /* 指纹不存在或无法解码时尝试原图。 */ }
    }
    if (op.media_type !== 'image') return null;
    const input = withRoot(getLibrary(db, op.library_id), op, (root) => withStage(root, op, (stage, staged) => {
      stage.verify();
      fd = openSync(staged, constants.O_RDONLY | constants.O_NOFOLLOW);
      if (!matchesOperation(fstatSync(fd, { bigint: true }), op)) throw offline();
      return process.platform === 'linux' ? `/proc/self/fd/${fd}` : path.join(stage.absolute, payloadName);
    }));
    const body = await sharp(input, { limitInputPixels: 40_000_000 }).rotate().resize(192, 192, { fit: 'inside', withoutEnlargement: true }).webp().toBuffer();
    return { body, mime: 'image/webp' };
  } catch { return null; }
  finally {
    if (fd !== null) closeSync(fd);
    const next = waitingThumbnails.shift();
    if (next) next();
    else activeThumbnails--;
  }
}
