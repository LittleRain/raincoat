import { randomUUID } from "node:crypto";
import { jobSchemaSummary } from "../collectors/config-schema.js";
import type { Scheduler } from "../server/scheduler.js";
import type { WorkflowCompiler, WorkflowPlan } from "./compiler.js";
import {
  object,
  jobSpec,
  workflowIssues,
  previewJob,
  manualHint,
} from "./compiler.js";
import { CollectorError } from "../types.js";

export class WorkflowExecutor {
  private repairs = new Map<string, { plan: WorkflowPlan; until: number }>();
  constructor(
    readonly compiler: WorkflowCompiler,
    readonly scheduler: Scheduler,
  ) {}
  async runTopic(topicId: string) {
    const { db } = this.compiler;
    if (!db.topic(topicId)) throw new Error("主题不存在");
    const jobs = db.jobs().filter((j) => j.topic_id === topicId && j.enabled);
    const results = await Promise.all(
      jobs.map(async (job) => {
        try {
          if (workflowIssues(jobSpec(job)).length)
            throw new Error("该任务使用旧版桥接，请先改为独立采集配置");
          const result = await this.scheduler.run(job.id);
          return {
            jobId: job.id,
            name: job.name,
            result,
            ledger: db.jobRuns(job.id, 1)[0],
            hint: manualHint(result.status, job),
          };
        } catch (e) {
          return {
            jobId: job.id,
            name: job.name,
            result: {
              ok: false,
              status: "upstream_error",
              error: (e as Error).message,
            },
            ledger: null,
            hint: "",
          };
        }
      }),
    );
    const succeeded = results.filter((r) => r.result.ok).length;
    return {
      topicId,
      results,
      summary: {
        total: jobs.length,
        succeeded,
        failed: jobs.length - succeeded,
      },
    };
  }
  async repairJob(jobId: string, userHint?: string) {
    const { db, engine } = this.compiler;
    const job = db.job(jobId);
    if (!job) throw new Error("任务不存在");
    const recent = db.jobRuns(jobId, 5),
      last = recent[0];
    const deterministic =
      last && ["auth_expired", "rate_limited"].includes(last.status);
    if (deterministic)
      return {
        kind: "guidance" as const,
        diagnosis: last.status,
        needsAuthHints: [manualHint(last.status, job)],
        steps: [
          "体检：已读取最近账本",
          "异常分流：登录或限流需要人工处理，未调用 Agent",
        ],
      };
    const health = db.jobsWithRuns().find((j) => j.id === jobId)!;
    const zero =
      recent.length >= 3 &&
      recent
        .slice(0, 3)
        .every((r) => r.status === "ok" && r.scanned_count === 0);
    const diagnosis = health.lowSnrWarning
      ? "low_snr"
      : zero
        ? "consecutive_empty"
        : last && last.status !== "ok"
          ? last.status
          : "user_requested";
    const before = jobSpec(job);
    const lowTitles = db
      .all<{ title: string }>(
        "SELECT title FROM items WHERE source_job_id=? AND score<40 ORDER BY created_at DESC LIMIT 5",
        jobId,
      )
      .map((i) => i.title.slice(0, 200));
    const output = await this.compiler.ask(
      '只返回 {"patch":{...最小配置补丁}}。只可修改 name、fetch_mode、target_type、config、schedule_minutes、schedule_mode、schedule_times、enabled。config 为局部键补丁，值 null 表示删除该键。禁止 id、topic_id、channel、useBuck、工具或写操作。保持未受影响配置，先解释失败证据再在配置中改正，不在输出添加解释字段。',
      {
        job: before,
        topic: db.topic(job.topic_id),
        schema: jobSchemaSummary,
        diagnosis,
        userHint,
        failures: db
          .all<{ status: string; error_message: string | null }>(
            "SELECT status,error_message FROM job_runs WHERE job_id=? AND status<>'ok' ORDER BY started_at DESC,rowid DESC LIMIT 5",
            jobId,
          )
          .map((r) => ({
            status: r.status,
            error: r.error_message?.slice(0, 700),
          })),
        recent: recent.map((r) => ({
          status: r.status,
          scanned: r.scanned_count,
          ingested: r.ingested_count,
          featured: r.featured_count,
        })),
        lowTitles,
      },
    );
    if (
      !object(output) ||
      Object.keys(output).some((k) => k !== "patch") ||
      !object(output.patch) ||
      !Object.keys(output.patch).length
    )
      throw new Error("修复提案必须包含最小 patch");
    const patch = output.patch;
    if (
      Object.keys(patch).some(
        (k) =>
          ![
            "name",
            "fetch_mode",
            "target_type",
            "config",
            "schedule_minutes",
            "schedule_mode",
            "schedule_times",
            "enabled",
          ].includes(k),
      )
    )
      throw new Error("修复补丁包含非白名单字段");
    if (patch.config !== undefined && !object(patch.config))
      throw new Error("config 补丁必须为对象");
    const config = { ...before.config };
    for (const [key, value] of Object.entries(patch.config ?? {})) {
      if (value === null) delete config[key];
      else config[key] = value;
    }
    const after = { ...before, ...patch, config };
    if (
      patch.schedule_mode === "interval" &&
      patch.schedule_times === undefined
    )
      after.schedule_times = [];
    const issues = workflowIssues(after);
    if (issues.length) throw new Error(`修复配置无效：${issues.join("；")}`);
    const preview = await previewJob(engine, after, 0);
    const topic = db.topic(job.topic_id)!;
    const plan: WorkflowPlan = {
      topic: {
        id: topic.id,
        name: topic.name,
        intent_description: topic.intent_description,
        kind: topic.kind,
      },
      jobs: [after],
    };
    const proposalId = randomUUID();
    if (preview.ok && preview.titles.length > 0) {
      this.compiler.remember(plan, [before]);
      for (const [key, value] of this.repairs)
        if (value.until < Date.now()) this.repairs.delete(key);
      if (this.repairs.size >= 100)
        this.repairs.delete(this.repairs.keys().next().value!);
      this.repairs.set(proposalId, { plan, until: Date.now() + 15 * 60000 });
    }
    return {
      kind: "proposal" as const,
      diagnosis,
      proposalId,
      before,
      after,
      patch,
      plan,
      previews: [preview],
      needsAuthHints: [manualHint(preview.status, after)].filter(Boolean),
      steps: [
        "体检：已读取配置、最近 5 次账本与低分标题",
        "编译：生成最小配置补丁",
        `并行试抓：${preview.ok ? "成功" : "失败"}，配置尚未应用`,
      ],
    };
  }
  async applyRepair(jobId: string, proposalId: string, runNow: boolean) {
    const saved = this.repairs.get(proposalId);
    if (!saved || saved.until < Date.now() || saved.plan.jobs[0].id !== jobId)
      throw new Error("修复提案已过期，请重新智能修复");
    // Latest auth/rate failure wins over an earlier proposal; no Agent retry.
    const latest = this.compiler.db.jobRuns(jobId, 1)[0];
    if (latest && ["auth_expired", "rate_limited"].includes(latest.status))
      throw new CollectorError(
        latest.status as "auth_expired" | "rate_limited",
        manualHint(latest.status, saved.plan.jobs[0]),
      );
    const committed = this.compiler.commit(saved.plan, (id) =>
      this.scheduler.isRunning(id),
    );
    this.repairs.delete(proposalId);
    return {
      ...committed,
      ...(runNow ? { result: await this.scheduler.run(jobId) } : {}),
    };
  }
}
