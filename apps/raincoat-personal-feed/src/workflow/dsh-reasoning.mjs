/**
 * A process-local DSH plugin: expose no model tools and deny dispatch.
 * No imports from DSH are needed; the profile injects the public services.
 */
export const name = "pfeed-reasoning";
export const inject = ["tools", "agentDefaultModel"];
export function apply(ctx, config = {}) {
  const tools = ctx.get("tools");
  const defaults = ctx.get("agentDefaultModel");
  if (
    !tools ||
    !defaults ||
    typeof tools.setExecutor !== "function" ||
    typeof tools.guard !== "function"
  )
    throw new Error("dsh 版本不支持空工具执行边界，请升级后重试");
  tools.setExecutor({
    describe: () => ({ schemas: [], knownNames: [] }),
    execute: async () => {
      throw new Error("PFeed 纯推理模式禁止执行工具");
    },
  });
  tools.guard(() => "PFeed 纯推理模式禁止执行工具");
  // Override only this process's selection; never call saveSelection/profile writes.
  if (config.model) {
    const select = defaults.currentSelection;
    defaults.currentSelection = function () {
      const current = select.call(this);
      if (config.provider) return { provider: config.provider, model: config.model };
      return { ...current, model: config.model };
    };
    ctx.effect(() => () => {
      defaults.currentSelection = select;
    });
  }
}
