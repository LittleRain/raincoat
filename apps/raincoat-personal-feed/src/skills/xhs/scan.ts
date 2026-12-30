import { createAdapters } from "../../collectors/adapters.js";
import type { FetchJob, JobSpec, ScanResult } from "../../types.js";
import type { SkillContext } from "../contract.js";

export async function scanXhsFeed(
  job: JobSpec & Partial<FetchJob>,
  ctx: SkillContext,
): Promise<ScanResult> {
  const adapters = createAdapters(ctx.runtime);
  return adapters.xiaohongshu.scan({
    ...job,
    channel: "xiaohongshu",
    fetch_mode: "browser",
  });
}
