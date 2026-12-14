import { Worker } from 'node:worker_threads';
import type Database from 'better-sqlite3';
import { registerLegacyFunctions } from './legacy-functions.ts';
import { executeStatements, type Statement } from './query-statements.ts';

export type { Statement } from './query-statements.ts';
export type QueryTiming = { elapsedMs: number; queueMs: number; statementMs: number[]; failed: boolean };
type TimingObserver = (timing: QueryTiming) => void;
type Task = { id: number; statements: Statement[]; resolve: (rows: unknown[][]) => void; reject: (error: Error) => void;
  timer?: NodeJS.Timeout; timing?: { start: number; queueMs: number; observe: TimingObserver }; detach?: () => void };
type Slot = { worker: Worker; task?: Task; dead: boolean };

function notifyTiming(observe: TimingObserver, timing: QueryTiming): void {
  try { observe(timing); } catch { /* 查询结果独立于日志记录。 */ }
}

function report(task: Task, failed: boolean, statementMs: number[] = []): void {
  const timing = task.timing;
  if (timing) notifyTiming(timing.observe, { elapsedMs: performance.now() - timing.start, queueMs: timing.queueMs, statementMs, failed });
}

export class QueryExecutor {
  private slots: Slot[] = [];
  private queue: Task[] = [];
  private nextId = 0;
  private closed = false;
  private db: Database.Database;
  constructor(db: Database.Database) { this.db = db; registerLegacyFunctions(db); }

  run(statements: Statement[], observe?: TimingObserver, signal?: AbortSignal): Promise<unknown[][]> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.closed) return Promise.reject(new Error('查询服务已关闭'));
    if (this.db.name === ':memory:') {
      const statementMs = observe ? [] : undefined;
      const start = observe ? performance.now() : 0;
      let failed = false;
      try { return Promise.resolve(executeStatements(this.db, statements, statementMs)); }
      catch (error) { failed = true; return Promise.reject(error); }
      finally { if (observe) notifyTiming(observe, { elapsedMs: performance.now() - start, queueMs: 0, statementMs: statementMs!, failed }); }
    }
    if (this.queue.length >= 64) return Promise.reject(new Error('查询队列繁忙'));
    return new Promise((resolve, reject) => {
      const timing = observe ? { start: performance.now(), queueMs: 0, observe } : undefined;
      const task: Task = { id: ++this.nextId, statements, resolve, reject, timing };
      if (signal) {
        const abort = () => {
          const index = this.queue.indexOf(task);
          if (index !== -1) this.queue.splice(index, 1);
          // 已交给线程的有限批次自行结束，取消请求无需重建共享查询线程。
          reject(signal.reason);
        };
        signal.addEventListener('abort', abort, { once: true });
        task.detach = () => signal.removeEventListener('abort', abort);
      }
      this.queue.push(task);
      this.pump();
    });
  }
  private createSlot(): Slot {
    const worker = new Worker(new URL('./query-thread.ts', import.meta.url), { workerData: { filename: this.db.name } });
    const slot: Slot = { worker, dead: false };
    this.slots.push(slot);
    worker.on('message', (message: { id: number; rows?: unknown[][]; error?: boolean; statementMs?: number[] }) => {
      const task = slot.task;
      if (!task || message.id !== task.id) return;
      clearTimeout(task.timer); slot.task = undefined;
      task.detach?.();
      const failed = message.error || !message.rows;
      if (failed) task.reject(new Error('后台查询失败')); else task.resolve(message.rows!);
      report(task, failed, message.statementMs);
      this.pump();
    });
    const stop = () => {
      if (slot.dead) return;
      slot.dead = true;
      this.slots = this.slots.filter((entry) => entry !== slot);
      if (slot.task) {
        const task = slot.task;
        clearTimeout(task.timer); slot.task = undefined;
        task.detach?.();
        task.reject(new Error('后台查询中断'));
        report(task, true);
      }
      if (!this.closed) this.pump();
    };
    worker.on('error', stop); worker.on('exit', stop);
    return slot;
  }
  private pump(): void {
    if (this.closed) return;
    while (this.queue.length) {
      let slot = this.slots.find((entry) => !entry.dead && !entry.task);
      if (!slot && this.slots.length < 2) slot = this.createSlot();
      if (!slot) return;
      const task = this.queue.shift()!;
      slot.task = task;
      task.timer = setTimeout(() => { void slot!.worker.terminate(); }, 60000);
      task.timer.unref();
      if (task.timing) task.timing.queueMs = performance.now() - task.timing.start;
      slot.worker.postMessage({ id: task.id, statements: task.statements, timed: !!task.timing });
    }
  }
  async close(): Promise<void> {
    this.closed = true;
    for (const task of this.queue.splice(0)) {
      task.detach?.();
      task.reject(new Error('查询服务已关闭'));
    }
    await Promise.all(this.slots.map((slot) => slot.worker.terminate()));
    this.slots = [];
  }
}
