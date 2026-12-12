import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import type Database from 'better-sqlite3';
import { publishJob } from '../core/job-view.ts';
import type { JobQueue, JobRow } from '../core/jobs.ts';
import { cacheKey, cachePath } from '../core/media-cache.ts';
import { classifyMediaFailure, clearMediaFailure, mediaIgnored, recordMediaFailure } from '../core/media-failures.ts';
import { readSettings } from '../core/settings.ts';
import { isTransientSqliteError } from '../core/sqlite-errors.ts';
import { NoVideoPacketsError, THUMBNAIL_INTERACTIVE_RESERVE, withThumbnailSlot } from './ffmpeg-slots.ts';
import { isImageDecodeError } from './image-decoding.ts';
import { runLanes } from './lanes.ts';
import { generateMediaCache } from './media-cache.ts';
import { withMediaGenerationLock } from './media-lock.ts';
import { waitForWalCapacity } from './wal-checkpoint.ts';

const SMALL = { kind: 'thumb', size: 's' } as const;
const BATCH = 32;
const candidates = `FROM files f INDEXED BY files_thumb_missing
  WHERE f.library_id=? AND f.thumb_ready=0 AND f.missing_at_ms IS NULL AND f.media_type IN ('image','video') AND f.size>0
  AND NOT EXISTS (SELECT 1 FROM media_failures m WHERE m.media_id=f.id AND m.operation='thumb:s'
    AND m.source_size=f.size AND m.source_modified=f.modified_at AND m.source_generation=f.cache_generation
    AND m.ignored=1 AND (m.error_code IS NULL OR m.error_code<>'PARTIAL_DECODE'))`;

/** 随扫描成功一起提交，活动作业保留最近一次扫描，跑完当前批次范围后再补遗漏。 */
export function enqueueAutoThumbnails(db: Database.Database, libraryId: string, scanId: string): void {
  if (!db.prepare(`SELECT 1 ${candidates} LIMIT 1`).get(libraryId)) return;
  const id = randomUUID();
  const key = `thumbnail-auto:${libraryId}`;
  // 旧版工作进程会将其作为已停用的宽高作业安全收尾，避免回滚时误生成整库。
  const payload = JSON.stringify({ libraryId, autoThumbnailScanId: scanId, dimensionsOnly: true });
  const inserted = db.prepare("INSERT OR IGNORE INTO jobs(id,type,label,status,trigger,payload,created_at,dedupe_key) VALUES (?,'thumbnails','自动补齐小缩略图','queued','system',?,unixepoch(),?)")
    .run(id, payload, key);
  if (inserted.changes) publishJob(db, id);
  else db.prepare("UPDATE jobs SET payload=? WHERE dedupe_key=? AND status IN ('queued','running','paused')").run(payload, key);
}

async function thumbnailExists(filename: string): Promise<boolean> {
  try { await lstat(filename); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

type Source = { id: string; size: number; modified_at: number; cache_generation: number };
type Checkpoint = { scanId: string; lastId: string; done: number; generated: number; failed: number };

export async function processAutoThumbnails(db: Database.Database, queue: JobQueue, job: JobRow, options: {
  owner: string; cacheDir: string; allowedRoots: string[]; libraryId: string; scanId: string; assertLease: () => void; signal: AbortSignal;
}): Promise<void> {
  const { libraryId, scanId, assertLease, signal } = options;
  const state: Checkpoint = job.checkpoint ? JSON.parse(job.checkpoint) as Checkpoint : { scanId, lastId: '', done: 0, generated: 0, failed: 0 };
  const enabled = db.prepare('SELECT 1 FROM libraries WHERE id=? AND enabled=1');
  const rows = enabled.get(libraryId) ? db.prepare(`SELECT f.id,f.size,f.modified_at,f.cache_generation ${candidates} AND f.id>? ORDER BY f.id LIMIT ?`)
    .all(libraryId, state.lastId, BATCH + 1) as Source[] : [];
  const current = db.prepare(`SELECT 1 FROM files f JOIN libraries l ON l.id=f.library_id AND l.enabled=1
    WHERE f.id=? AND f.size=? AND f.modified_at=? AND f.cache_generation=? AND f.library_id=?
      AND f.missing_at_ms IS NULL AND f.thumb_ready=0 AND f.media_type IN ('image','video')`);
  const stillMissing = (row: Source) => !!current.get(row.id, row.size, row.modified_at, row.cache_generation, libraryId) && !mediaIgnored(db, row, SMALL);

  const stop = new AbortController();
  const batchSignal = AbortSignal.any([signal, stop.signal]);
  const batch = rows.slice(0, BATCH);
  const concurrency = Math.max(1, readSettings(db).workers.thumbnailConcurrency - THUMBNAIL_INTERACTIVE_RESERVE);
  const generate = async (row: Source) => {
    await waitForWalCapacity(batchSignal);
    batchSignal.throwIfAborted(); assertLease();
    const destination = cachePath(options.cacheDir, row, SMALL);
    const shouldPublish = () => stillMissing(row);
    const result = await withMediaGenerationLock(db, options.owner, `media:${cacheKey(row, SMALL)}`, async (lockSignal, assertMediaLease) => {
      if (!shouldPublish()) return;
      try {
        if (await thumbnailExists(destination)) return;
        return await withThumbnailSlot(db, options.owner, (inner, assertSlot) => {
          if (!shouldPublish()) return Promise.resolve(undefined);
          return generateMediaCache(db, { mediaId: row.id, sourceSize: row.size, sourceModified: row.modified_at, sourceGeneration: row.cache_generation, variant: SMALL },
            { ...options, signal: inner, assertLease: assertSlot, preserveExisting: true, shouldPublish });
        }, { signal: lockSignal, assertLease: assertMediaLease, reserve: THUMBNAIL_INTERACTIVE_RESERVE });
      } catch (error) {
        lockSignal.throwIfAborted(); assertMediaLease();
        if (isTransientSqliteError(error)) throw error;
        // 缓存可能在磁盘检查后出现。发布时的独占链接保留该文件，竞争不计为媒体失败。
        if ((error as NodeJS.ErrnoException | null)?.code === 'EEXIST' && await thumbnailExists(destination)) return;
        db.transaction(() => {
          assertMediaLease();
          if (!stillMissing(row)) return;
          recordMediaFailure(db, row, SMALL, error instanceof NoVideoPacketsError ? error.message : '媒体处理失败，请检查文件、编码器及存储',
            classifyMediaFailure(error, error instanceof NoVideoPacketsError || isImageDecodeError(error)));
          state.failed++;
        }).immediate();
        return;
      }
    }, { signal: batchSignal, assertLease });
    if (result && !result.keptExisting && !result.skipped) {
      state.generated++;
      if (!result.partialDecode) db.transaction(() => { assertLease(); clearMediaFailure(db, row, SMALL); }).immediate();
    }
  };
  let next = 0;
  await runLanes(Math.min(concurrency, batch.length), stop, async () => {
    while (next < batch.length) await generate(batch[next++]!);
  });
  if (batch.length) state.lastId = batch[batch.length - 1]!.id;
  state.done += batch.length;

  db.transaction(() => {
    signal.throwIfAborted(); assertLease();
    const { latest } = db.prepare("SELECT json_extract(payload,'$.autoThumbnailScanId') AS latest FROM jobs WHERE id=?").get(job.id) as { latest: string };
    const exhausted = rows.length <= BATCH;
    const complete = exhausted && state.scanId === latest;
    if (exhausted && !complete) { state.lastId = ''; state.scanId = latest; }
    db.prepare('UPDATE jobs SET progress_done=?,progress_total=? WHERE id=?').run(state.done, complete ? state.done : null, job.id);
    if (!queue.saveCheckpoint(job.id, state)) throw new Error('作业租约已失效');
    if (!(complete ? queue.finish(job.id, { total: state.done, done: state.done, generated: state.generated, failed: state.failed }) : queue.release(job.id))) {
      throw new Error('作业租约已失效');
    }
  }).immediate();
}
