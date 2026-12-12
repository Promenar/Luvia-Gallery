import { stat } from 'node:fs/promises';
import type Database from 'better-sqlite3';
import type { Observability } from '../core/observability.ts';
import type { QueryExecutor, QueryTiming } from '../core/query-executor.ts';
import { readSettings } from '../core/settings.ts';

const SNAPSHOT_TTL_MS = 10_000;
const SLOW_QUERY_MS = 500;
const ENABLED_LIBRARIES = 'SELECT id,last_scan_at FROM libraries WHERE enabled=1 ORDER BY id';
const ENABLED_MEDIA = 'FROM libraries l CROSS JOIN files f ON f.library_id=l.id WHERE l.enabled=1';
export const MEDIA_COUNTS_SQL = `SELECT count(*) AS total,
  count(*) FILTER (WHERE f.media_type='image') AS images,count(*) FILTER (WHERE f.media_type='video') AS videos,
  count(*) FILTER (WHERE f.media_type='audio') AS audio,count(*) FILTER (WHERE f.thumb_ready=1) AS thumbs,
  count(*) FILTER (WHERE f.metadata_status='done') AS indexed,count(*) FILTER (WHERE f.media_type='video' AND f.has_preview=1) AS previews
  ${ENABLED_MEDIA} AND f.missing_at_ms IS NULL`;
export const ALL_MISSING_SQL = `SELECT count(*) AS missing ${ENABLED_MEDIA} AND f.missing_at_ms IS NOT NULL`;
export const RECENT_MISSING_SQL = `SELECT count(*) AS missing ${ENABLED_MEDIA} AND f.missing_at_ms>=?`;

type MediaCounts = { total: number; images: number; videos: number; audio: number; thumbs: number; indexed: number; previews: number };
type Library = { id: string; last_scan_at: number | null };
type Snapshot = { key: string; expiresAt: number; counts: MediaCounts; cacheBytes: number };
type TimingSegment = 'mediaMs' | 'cacheMs' | 'librariesMs' | 'jobsMs';

const scopeKey = (libraries: Library[]) => JSON.stringify(libraries.map(({ id }) => id));

export function logQueryTiming(observability: Observability, route: string, type: string, segments: TimingSegment[]) {
  return ({ elapsedMs, queueMs, statementMs, failed }: QueryTiming) => {
    if (!failed && elapsedMs < SLOW_QUERY_MS) return;
    const timings = Object.fromEntries(statementMs.map((ms, index) => [segments[index], Math.round(ms)]));
    observability.logger.warn({
      ctx: { route, type, elapsedMs: Math.round(elapsedMs), queueMs: Math.round(queueMs), ...timings, ...(failed ? { code: 'QUERY_FAILED' } : {}) },
    }, failed ? '后台查询失败' : '后台查询耗时较长');
  };
}

export class AdminOverviewReader {
  private snapshot?: Snapshot;
  private pending?: Promise<Snapshot>;
  private readonly db: Database.Database;
  private readonly queries: QueryExecutor;
  private readonly observability: Observability;
  private readonly libraries: Database.Statement<[], Library>;
  private readonly allMissing: Database.Statement<[], { missing: number }>;
  private readonly recentMissing: Database.Statement<[number], { missing: number }>;
  private readonly jobs: Database.Statement<[], { active: number; queued: number }>;
  private readonly logTiming: (timing: QueryTiming) => void;

  constructor(db: Database.Database, queries: QueryExecutor, observability: Observability) {
    this.db = db;
    this.queries = queries;
    this.observability = observability;
    this.libraries = db.prepare(ENABLED_LIBRARIES);
    this.allMissing = db.prepare(ALL_MISSING_SQL);
    this.recentMissing = db.prepare(RECENT_MISSING_SQL);
    this.jobs = db.prepare(`SELECT (SELECT count(*) FROM jobs WHERE status='running') AS active,
      (SELECT count(*) FROM jobs WHERE status='queued') AS queued`);
    this.logTiming = logQueryTiming(observability, '/api/v2/admin/overview', 'admin_overview_stats', ['mediaMs', 'cacheMs', 'librariesMs']);
  }

  private async refresh(): Promise<Snapshot> {
    const result = await this.queries.run([
      { sql: MEDIA_COUNTS_SQL, params: [] },
      { sql: 'SELECT COALESCE(sum(bytes),0) AS bytes FROM cache_entries', params: [] },
      { sql: ENABLED_LIBRARIES, params: [] },
    ], this.logTiming);
    return this.snapshot = {
      key: scopeKey(result[2] as Library[]), expiresAt: performance.now() + SNAPSHOT_TTL_MS,
      counts: result[0]![0] as MediaCounts, cacheBytes: (result[1]![0] as { bytes: number }).bytes,
    };
  }

  private async databaseBytes(): Promise<number> {
    if (this.db.name === ':memory:') return 0;
    const sizes = await Promise.all([this.db.name, `${this.db.name}-wal`].map(async (filename) => {
      try { return (await stat(filename)).size; } catch { return 0; }
    }));
    return sizes[0]! + sizes[1]!;
  }

  async read() {
    const databaseBytes = await this.databaseBytes();
    for (;;) {
      const libraries = this.libraries.all();
      const snapshot = this.snapshot;
      if (snapshot?.key !== scopeKey(libraries) || snapshot.expiresAt <= performance.now()) {
        // 用聚合事务实际读取的媒体库范围重新校验，避免启用状态在等待期间变化。
        await (this.pending ??= this.refresh().finally(() => { this.pending = undefined; }));
        continue;
      }
      const { counts, cacheBytes } = snapshot;
      const settings = readSettings(this.db);
      const missingGraceDays = settings.libraries.missingGraceDays;
      const { missing } = (missingGraceDays === 0 ? this.allMissing.get() : this.recentMissing.get(Date.now() - missingGraceDays * 86_400_000))!;
      const jobs = this.jobs.get()!;
      const last = libraries.reduce((latest, library) => Math.max(latest, library.last_scan_at ?? -Infinity), -Infinity);
      return { version: '2.0.0-alpha.0', uptimeSec: Math.floor(process.uptime()),
        media: { total: counts.total, images: counts.images, videos: counts.videos, audio: counts.audio, missing },
        thumbnails: { coverage: counts.total ? counts.thumbs / counts.total : 0, missing: counts.total - counts.thumbs },
        metadata: { indexed: counts.indexed, total: counts.total }, previews: { ready: counts.previews, total: counts.videos },
        cache: { bytes: cacheBytes, limitBytes: settings.cache.limitGB * 1024 ** 3 }, database: { bytes: databaseBytes },
        health: this.observability.health(jobs.queued), lastScanAt: last === -Infinity ? null : new Date(last * 1000).toISOString(), activeJobs: jobs.active };
    }
  }
}
