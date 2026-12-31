import { createAdapters } from "../../collectors/adapters.js";
import type { FetchJob, JobSpec, ScanResult } from "../../types.js";
import type { SkillContext } from "../contract.js";

export async function scanXiaoyuzhouFeed(
  job: JobSpec & Partial<FetchJob>,
  ctx: SkillContext,
): Promise<ScanResult> {
  const adapters = createAdapters(ctx.runtime);
  return adapters.xiaoyuzhou.scan({ ...job, channel: "xiaoyuzhou" });
}
