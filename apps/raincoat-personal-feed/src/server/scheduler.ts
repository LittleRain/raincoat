import { dailySlots } from "../schedule.js";
import type { FeedDB } from "../db/index.js";
import type { FeedEngine } from "../collectors/engine.js";

/** One shared gate for HTTP and scheduled runs. Failed jobs also respect their interval. */
export class Scheduler {
  private active = new Map<string, Promise<unknown>>();
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  constructor(
    readonly db: FeedDB,
    readonly engine: FeedEngine,
  ) {}
  isRunning(id: string) {
    return this.active.has(id);
  }
  async run(id: string, trigger: "manual" | "scheduled" = "manual") {
    if (this.stopped) throw new Error("服务正在停止");
    if (this.active.has(id)) throw new Error("任务正在运行，请稍后查看账本");
    // Defer execution until the lock has been installed, including synchronous failures.
    const task = Promise.resolve().then(() => this.engine.runJob(id, trigger));
    this.active.set(id, task);
    try {
      return await task;
    } finally {
      this.active.delete(id);
    }
  }
  async tick(now = Date.now()) {
    if (this.stopped) return;
    await Promise.allSettled(
      this.db
        .jobsWithRuns(now)
        .filter(
          (job) =>
            job.enabled &&
            !this.isRunning(job.id) &&
            (job.schedule_mode === "daily"
              ? dailySlots(job.schedule_times!, now).latest >
                (job.lastRun
                  ? Date.parse(
                      job.lastRun.started_at || job.lastRun.finished_at,
                    )
                  : -Infinity)
              : !job.lastRun ||
                now - Date.parse(job.lastRun.finished_at) >=
                  job.schedule_minutes * 60000),
        )
        .map((job) => this.run(job.id, "scheduled")),
    );
  }
  start(intervalMs = 60000) {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    this.timer.unref();
    void this.tick();
  }
  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
    await Promise.allSettled(this.active.values());
  }
}
