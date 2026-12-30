import { parseInput, type Structured } from "./structured.js";
import { randomUUID } from "node:crypto";
import {
  commitWorkflowPlan,
  manualHint,
  previewJob,
  proposalCanCommit,
  verificationWindowMs,
  type WorkflowCompiler,
  type WorkflowProposal,
} from "./compiler.js";
import { redact } from "./providers.js";

export interface WorkflowDraftSummary {
  id: string;
  prompt: string;
  status: "running" | "ready" | "failed";
  updated_at: number;
  verified_until: number | null;
}
interface DraftRow extends WorkflowDraftSummary {
  structured_json: string | null;
  attempt: number;
  worker_pid: number;
  feedback: string;
  mode: "compile" | "recheck";
  steps_json: string;
  proposal_json: string | null;
  error: string | null;
}
export interface WorkflowDraft extends WorkflowDraftSummary {
  feedback: string;
  structured?: Structured;
  steps: string[];
  proposal: WorkflowProposal | null;
  error: string | null;
}

const interrupted = "服务已重启，编译中断。可以重新开始，已保存原始需求。";

export class WorkflowDrafts {
  private readonly active = new Map<string, Promise<void>>();
  private stopping = false;

  constructor(private readonly compiler: WorkflowCompiler) {
    const unfinished = this.db.all<
      Pick<DraftRow, "id" | "attempt" | "worker_pid">
    >(
      "SELECT id, attempt, worker_pid FROM workflow_drafts WHERE status='running'",
    );
    const markInterrupted = this.db.sql.prepare(
      "UPDATE workflow_drafts SET status='failed', error=?, updated_at=? WHERE id=? AND attempt=? AND status='running'",
    );
    for (const row of unfinished) {
      try {
        process.kill(row.worker_pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH")
          markInterrupted.run(interrupted, Date.now(), row.id, row.attempt);
      }
    }
  }

  private get db() {
    return this.compiler.db;
  }

  private row(id: string) {
    return this.db.one<DraftRow>(
      "SELECT * FROM workflow_drafts WHERE id=?",
      id,
    );
  }

  list() {
    return this.db.all<WorkflowDraftSummary>(
      "SELECT id, prompt, status, updated_at, verified_until FROM workflow_drafts ORDER BY updated_at DESC, id",
    );
  }

  get(id: string): WorkflowDraft | undefined {
    const row = this.row(id);
    if (!row) return;
    const {
      attempt,
      mode,
      worker_pid,
      steps_json,
      proposal_json,
      structured_json,
      ...draft
    } = row;
    return {
      ...draft,
      structured: structured_json ? JSON.parse(structured_json) : undefined,
      steps: JSON.parse(steps_json) as string[],
      proposal: proposal_json
        ? (JSON.parse(proposal_json) as WorkflowProposal)
        : null,
    };
  }

  create(request: unknown, structured?: unknown) {
    const { prompt } = parseInput(request, structured);
    if (this.stopping) throw new Error("服务正在停止，请稍后重试");
    const id = randomUUID();
    this.db.sql
      .prepare(
        "INSERT INTO workflow_drafts(id,prompt,status,mode,worker_pid,updated_at,structured_json) VALUES(?,?,'running','compile',?,?,?)",
      )
      .run(
        id,
        prompt.trim(),
        process.pid,
        Date.now(),
        structured ? JSON.stringify(structured) : null,
      );
    this.launch(this.row(id)!);
    return this.get(id)!;
  }

  restart(id: string, feedback?: string) {
    if (this.stopping) throw new Error("服务正在停止，请稍后重试");
    const row = this.row(id);
    if (!row) return;
    if (row.status === "running" || this.active.has(id))
      throw new Error("草稿正在运行，请稍后重试");
    const mode = feedback
      ? "compile"
      : row.status === "ready" && row.proposal_json
        ? "recheck"
        : row.mode;
    const input = feedback ?? (row.status === "failed" ? row.feedback : "");
    const changed = this.db.sql
      .prepare(
        `UPDATE workflow_drafts SET status='running', attempt=attempt+1, worker_pid=?, feedback=?, mode=?,
        steps_json='[]', error=NULL, verified_until=NULL, updated_at=?
        WHERE id=? AND attempt=? AND status<>'running'`,
      )
      .run(process.pid, input, mode, Date.now(), id, row.attempt);
    if (!changed.changes) throw new Error("草稿已变化，请刷新后重试");
    this.launch(this.row(id)!);
    return this.get(id)!;
  }

  private launch(row: DraftRow) {
    const task = Promise.resolve()
      .then(() => this.compile(row))
      .catch((error: unknown) => {
        const message = redact(
          error instanceof Error ? error.message : String(error),
        );
        this.db.sql
          .prepare(
            "UPDATE workflow_drafts SET status='failed', error=?, updated_at=? WHERE id=? AND attempt=? AND status='running'",
          )
          .run(message, Date.now(), row.id, row.attempt);
      })
      .finally(() => this.active.delete(row.id));
    this.active.set(row.id, task);
    void task.catch((error: unknown) =>
      console.error(
        "无法保存工作流草稿状态",
        error instanceof Error ? error.name : "",
      ),
    );
  }

  private async compile(row: DraftRow) {
    const previous = row.proposal_json
      ? (JSON.parse(row.proposal_json) as WorkflowProposal)
      : null;
    const steps: string[] = [];
    const updateSteps = this.db.sql.prepare(
      "UPDATE workflow_drafts SET steps_json=? WHERE id=? AND attempt=? AND status='running'",
    );
    const step = (message: string) => {
      steps.push(message);
      updateSteps.run(JSON.stringify(steps), row.id, row.attempt);
    };
    let proposal: WorkflowProposal;
    if (row.mode === "recheck" && previous) {
      step("正在重新试抓已保存的工作流");
      const plan = previous.plan;
      const previews = await Promise.all(
        plan.jobs.map((job, index) =>
          previewJob(this.compiler.engine, job, index),
        ),
      );
      step(
        `并行试抓：${previews.filter((preview) => preview.ok).length}/${previews.length} 个任务成功`,
      );
      proposal = {
        plan,
        steps,
        previews,
        needsAuthHints: previews.flatMap((preview) => {
          const job = plan.jobs[preview.index];
          const hint = job?.config ? manualHint(preview.status, job) : "";
          return hint ? [hint] : [];
        }),
      };
    } else {
      proposal = await this.compiler.propose(
        {
          prompt: row.prompt,
          structured: row.structured_json
            ? JSON.parse(row.structured_json)
            : undefined,
          previousPlan: previous?.plan,
          feedback: row.feedback || undefined,
        },
        step,
      );
    }
    const now = Date.now();
    this.db.sql
      .prepare(
        `UPDATE workflow_drafts SET status='ready', proposal_json=?, verified_until=?, updated_at=?
        WHERE id=? AND attempt=? AND status='running'`,
      )
      .run(
        JSON.stringify(proposal),
        proposalCanCommit(proposal) ? now + verificationWindowMs : null,
        now,
        row.id,
        row.attempt,
      );
  }

  commit(id: string) {
    const row = this.row(id);
    if (!row) return;
    const proposal = row.proposal_json
      ? (JSON.parse(row.proposal_json) as WorkflowProposal)
      : null;
    if (
      row.status !== "ready" ||
      !proposal ||
      !proposalCanCommit(proposal) ||
      row.verified_until === null ||
      row.verified_until < Date.now()
    )
      throw new Error("试抓未通过或已过期，请重新试抓");
    return commitWorkflowPlan(this.db, proposal.plan, undefined, () => {
      const removed = this.db.sql
        .prepare(
          "DELETE FROM workflow_drafts WHERE id=? AND attempt=? AND status='ready' AND verified_until>=?",
        )
        .run(row.id, row.attempt, Date.now());
      if (!removed.changes) throw new Error("草稿已变化，请重新试抓");
    });
  }

  async drain() {
    this.stopping = true;
    await Promise.allSettled(this.active.values());
  }
}
