import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FeedDB,
  FeedEngine,
  rawItem,
  CollectorError,
  defaultRuntime,
  type Runtime,
  type JobSpec,
} from "../src/index.js";
import {
  WorkflowAgentProvider,
  detectProviders,
  getSettings,
  patchSettings,
  extractJson,
  providers,
  agentCommand,
} from "../src/workflow/providers.js";
import {
  WorkflowCompiler,
  commitWorkflowPlan,
  jobSpec,
  channelFacts,
  type WorkflowPlan,
} from "../src/workflow/compiler.js";
import { WorkflowExecutor } from "../src/workflow/executor.js";
import { Scheduler } from "../src/server/scheduler.js";
process.env.PFEED_LLM_API_KEY = "";
process.env.PFEED_ENABLE_BUCK = "true";
const spec = (name = "source", config = {}): JobSpec => ({
  name,
  topic_id: "$topic",
  channel: "rss",
  fetch_mode: "api",
  target_type: "source_pool",
  config: {
    url: "https://example.com/" + name,
    summaryIsBody: true,
    ...config,
  },
});
const plan = (jobs = [spec()]): WorkflowPlan => ({
  topic: { name: "工程", intent_description: "实现步骤与实验数据" },
  jobs,
});
const samples = () =>
  Array.from({ length: 5 }, (_, i) =>
    rawItem({
      canonical_url: "https://example.com/article/" + i,
      title: "真实离线样本 " + i,
      body_markdown: "实现步骤 ".repeat(30),
    }),
  );
function fixture(
  outputs: unknown[],
  scan: (
    job: JobSpec,
  ) => Promise<{ items: ReturnType<typeof samples> }> = async () => ({
    items: samples(),
  }),
) {
  let calls = 0;
  const prompts: string[] = [];
  const runtime: Runtime = {
    allowBuck: false,
    fetch: async () => {
      throw new Error("offline only");
    },
    command: async (file, args) => {
      assert.notEqual(file, "buck");
      if (args[0] === "--version") {
        if (file === "codex") return "1.0";
        throw new Error("not installed");
      }
      prompts.push(args.at(-1)!);
      const output = outputs[calls++];
      if (output instanceof Error) throw output;
      return JSON.stringify(output);
    },
  };
  const db = new FeedDB(":memory:");
  db.saveSettings({ agent_provider: "codex" });
  const engine = new FeedEngine(db, runtime, { rss: { scan } });
  const compiler = new WorkflowCompiler(db, engine),
    scheduler = new Scheduler(db, engine),
    executor = new WorkflowExecutor(compiler, scheduler);
  return {
    db,
    engine,
    compiler,
    scheduler,
    executor,
    runtime,
    prompts,
    calls: () => calls,
  };
}
function ledger(
  db: FeedDB,
  id: string,
  status: string,
  ingested = 0,
  scanned = 0,
) {
  db.write("job_runs", {
    id: crypto.randomUUID(),
    job_id: id,
    trigger: "manual",
    status,
    started_at: new Date().toISOString(),
    finished_at: new Date().toISOString(),
    duration_ms: 1,
    scanned_count: scanned,
    deduped_count: 0,
    ingested_count: ingested,
    featured_count: 0,
    error_message: status === "ok" ? null : "结构发生变化",
    sample_json: "[]",
  });
}
test("SQLite v1 upgrades to v4 idempotently; minimal settings persist", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pfeed-workflow-")),
    path = join(dir, "feed.sqlite");
  let db = new FeedDB(path);
  try {
    const topic = db.upsertTopic({ name: "保留" });
    db.sql.exec(
      "DROP TABLE app_settings; DROP TABLE workflow_drafts; DELETE FROM schema_migrations WHERE version>1",
    );
    db.close();
    db = new FeedDB(path);
    db.migrate();
    assert.deepEqual(
      db
        .all<{ version: number }>(
          "SELECT version FROM schema_migrations ORDER BY version",
        )
        .map((r) => r.version),
      [1, 2, 3, 4, 5],
    );
    assert.ok(db.topic(topic.id));
    const runtime: Runtime = {
      fetch,
      command: async (file) => {
        if (file === "claude") return "version";
        throw new Error("missing");
      },
    };
    assert.equal((await getSettings(db, runtime)).agent_provider, "claude");
    patchSettings(db, { agent_provider: "kimi", agent_model: "custom" });
    assert.throws(() => patchSettings(db, { apiKey: "secret" }), /仅支持/);
    assert.throws(
      () => patchSettings(db, { agent_provider: "buck" }),
      /仅支持/,
    );
    db.close();
    db = new FeedDB(path);
    assert.equal((await getSettings(db, runtime)).agent_model, "custom");
    assert.throws(
      () => db.saveSettings({ agent_model: "changed", api_key: "no" }),
      /未知/,
    );
    assert.equal(db.setting("agent_model"), "custom");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("Detection only asks version; readonly CLI arguments preserve literal input", async () => {
  const calls: { file: string; args: string[] }[] = [];
  const runtime: Runtime = {
    fetch,
    command: async (file, args) => {
      calls.push({ file, args });
      return args[0] === "--version"
        ? "installed"
        : JSON.stringify({ result: '{"ok":true}' });
    },
  };
  const detected = await detectProviders(runtime);
  assert.deepEqual(
    calls.map((c) => c.args),
    Array(5).fill(["--version"]),
  );
  assert.equal(detected.filter((p) => p.installed).length, 5);
  const agent = new WorkflowAgentProvider(runtime);
  for (const provider of providers.filter((p) => p !== "openai_api")) {
    assert.equal(
      (await agent.testProvider({ provider, model: "model;$(touch nope)" })).ok,
      true,
    );
    const call = calls.at(-1)!;
    assert.equal(call.file, provider);
    if (provider !== "dsh")
      assert.equal(
        call.args[call.args.indexOf("--model") + 1],
        "model;$(touch nope)",
      );
    if (provider === "codex") {
      assert.ok(call.args.includes("read-only"));
      assert.ok(call.args.includes("mcp_servers={}"));
      assert.ok(!call.args.includes("--ignore-user-config"));
    }
    if (provider === "claude")
      assert.equal(call.args[call.args.indexOf("--tools") + 1], "");
    if (provider === "agy") {
      assert.ok(call.args.includes("--disable-slash-commands"));
      assert.ok(call.args.includes("plan"));
      assert.ok(call.args.includes("--sandbox"));
      assert.equal(
        JSON.parse(call.args[call.args.indexOf("--settings") + 1])
          .disableBuiltInTools,
        true,
      );
    }
    if (provider === "kimi") {
      const yaml = readFileSync(
        call.args[call.args.indexOf("--agent-file") + 1],
        "utf8",
      );
      assert.match(yaml, /tools: \[\]/);
      assert.match(yaml, /subagents: \{\}/);
    }
  }
  assert.ok(!agentCommand("codex", "", "p").includes("--model"));
});
test("JSON extraction handles prose, fences, quoted braces, envelopes and JSONL", () => {
  const fence = String.fromCharCode(96).repeat(3);
  assert.deepEqual(
    extractJson(
      "Here:\n" +
        fence +
        "json\n" +
        JSON.stringify({ x: 'a } " {', nested: { y: 2 } }) +
        "\n" +
        fence,
    ),
    { x: 'a } " {', nested: { y: 2 } },
  );
  const lines = [
    { type: "thread.started", id: "t" },
    {
      type: "item.completed",
      item: { type: "agent_message", text: '{"ok":true}' },
    },
    { type: "turn.completed" },
  ];
  assert.deepEqual(
    extractJson(lines.map((x) => JSON.stringify(x)).join("\n")),
    { ok: true },
  );
  assert.deepEqual(
    extractJson(
      JSON.stringify({
        role: "assistant",
        content: [{ type: "text", text: '{"ok":true}' }],
      }),
    ),
    { ok: true },
  );
  assert.throws(
    () => extractJson('{"is_error":true,"result":"auth expired"}'),
    /auth expired/,
  );
  assert.throws(() => extractJson("not JSON"), /有效 JSON/);
});
test("Provider deadlines abort runtime; distinguish auth, rate and upstream errors", async () => {
  let aborted = false;
  const runtime: Runtime = {
    fetch,
    command: async (_file, _args, options) =>
      new Promise((_r, reject) =>
        options?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        }),
      ),
  };
  const agent = new WorkflowAgentProvider(runtime);
  await assert.rejects(
    agent.runJsonPrompt({
      provider: "codex",
      systemPrompt: "json",
      userPrompt: "test",
      timeoutMs: 10,
    }),
    (e: unknown) =>
      e instanceof CollectorError && e.status === "upstream_error",
  );
  assert.equal(aborted, true);
  for (const [message, status] of [
    ["401 auth expired", "auth_expired"],
    ["429 rate limit", "rate_limited"],
    ["connection reset", "upstream_error"],
    ['{"status":"auth_expired"}', "auth_expired"],
  ]) {
    const provider = new WorkflowAgentProvider({
      fetch,
      command: async () => {
        if (message.startsWith("{")) return message;
        throw new Error(message);
      },
    });
    const result = await provider.testProvider({ provider: "claude" });
    assert.equal(result.ok, false);
    assert.equal(result.status, status);
    assert.ok(result.latencyMs >= 0);
  }
});
test("spawn uses no shell and terminates child processes on deadline", async () => {
  assert.equal(
    await defaultRuntime.command(process.execPath, [
      "-e",
      "process.stdout.write(process.argv[1])",
      "$(touch no);literal",
    ]),
    "$(touch no);literal",
  );
  const started = Date.now();
  await assert.rejects(
    defaultRuntime.command(
      process.execPath,
      ["-e", "setInterval(()=>{},1000)"],
      { timeoutMs: 40 },
    ),
    /超时/,
  );
  assert.ok(Date.now() - started < 2000);
});
test("API uses env auth/model without tools and redacts keys even in failures", async () => {
  const old = {
    key: process.env.PFEED_LLM_API_KEY,
    model: process.env.PFEED_LLM_MODEL,
    url: process.env.PFEED_LLM_BASE_URL,
  };
  process.env.PFEED_LLM_API_KEY = "secret-offline-key";
  process.env.PFEED_LLM_MODEL = "env-model";
  process.env.PFEED_LLM_BASE_URL = "http://localhost:1234/v1";
  try {
    let request: Record<string, unknown> | undefined;
    const runtime: Runtime = {
      command: async () => {
        throw new Error("no CLI");
      },
      fetch: async (url, init) => {
        assert.equal(url, "http://localhost:1234/v1/chat/completions");
        assert.equal(
          (init?.headers as Record<string, string>).Authorization,
          "Bearer secret-offline-key",
        );
        request = JSON.parse(String(init?.body));
        return Response.json({
          choices: [{ message: { content: '{"ok":true}' } }],
        });
      },
    };
    const agent = new WorkflowAgentProvider(runtime);
    assert.equal(
      (await agent.testProvider({ provider: "openai_api" })).ok,
      true,
    );
    assert.equal(request?.model, "env-model");
    assert.equal(request?.tools, undefined);
    assert.equal((await detectProviders(runtime)).at(-1)?.configured, true);
    runtime.fetch = async () => {
      throw new Error("failed secret-offline-key");
    };
    assert.ok(
      !JSON.stringify(
        await agent.testProvider({ provider: "openai_api" }),
      ).includes("secret-offline-key"),
    );
    for (const [code, status] of [
      [401, "auth_expired"],
      [429, "rate_limited"],
      [500, "upstream_error"],
    ]) {
      runtime.fetch = async () =>
        new Response("bad", { status: code as number });
      assert.equal(
        (await agent.testProvider({ provider: "openai_api" })).status,
        status,
      );
    }
  } finally {
    process.env.PFEED_LLM_API_KEY = old.key ?? "";
    process.env.PFEED_LLM_MODEL = old.model ?? "";
    process.env.PFEED_LLM_BASE_URL = old.url ?? "";
  }
});
test("compile corrects oversized or missing task lists once before trial collection", async () => {
  const tooMany = plan(Array.from({ length: 13 }, (_, i) => spec("source-" + i)));
  const single = plan([spec("official")]);
  for (const bad of [tooMany, plan([]), { topic: single.topic }]) {
    let scans = 0;
    const f = fixture([bad, single], async () => {
      scans++;
      return { items: samples() };
    });
    try {
      const proposal = await f.compiler.propose({ prompt: "每天关注国内外模型动态" });
      assert.equal(f.calls(), 2);
      assert.equal(scans, 1);
      assert.match(f.prompts[1], /validationError/);
      assert.match(f.prompts[1], /1440/);
      assert.equal(proposal.plan.jobs.length, 1);
    } finally {
      f.db.close();
    }
  }
  const f = fixture([tooMany, tooMany]);
  try {
    await assert.rejects(f.compiler.propose({ prompt: "关注模型动态" }), /13 条任务/);
    assert.equal(f.calls(), 2);
  } finally {
    f.db.close();
  }
});

test("One compile + parallel dry-runs, cached facts, no pollution and verified commit", async () => {
  let active = 0,
    peak = 0;
  const f = fixture([plan([spec("one"), spec("two")])], async () => {
    active++;
    peak = Math.max(active, peak);
    await new Promise((r) => setTimeout(r, 15));
    active--;
    return { items: samples() };
  });
  try {
    const [a, b] = await Promise.all([
      channelFacts(f.runtime),
      channelFacts(f.runtime),
    ]);
    assert.equal(a, b);
    const proposal = await f.compiler.propose({ prompt: "工程实践" });
    assert.equal(f.calls(), 1);
    assert.equal(peak, 2);
    assert.equal(proposal.previews[0].titles.length, 5);
    assert.equal(f.db.jobs().length, 0);
    assert.equal(f.db.topics().length, 1);
    assert.equal(f.db.feed({ tier: "all" }).length, 0);
    assert.equal(f.db.all("SELECT * FROM job_runs").length, 0);
    assert.match(f.prompts[0], /API\/RSS 优先/);
    assert.match(f.prompts[0], /按平台语言/);
    assert.throws(
      () =>
        f.compiler.commit({
          ...proposal.plan,
          jobs: [{ ...proposal.plan.jobs[0], name: "tampered" }],
        }),
      /先试抓/,
    );
    const committed = f.compiler.commit(proposal.plan);
    assert.equal(committed.jobs.length, 2);
    assert.equal(committed.topics.length, 2);
    assert.ok(committed.jobs.every((j) => j.topic_id === committed.topicId));
    assert.throws(() => f.compiler.commit(proposal.plan), /已经提交/);
  } finally {
    f.db.close();
  }
});
test("Only failed jobs are repaired; successful results retained and invalid config never collected", async () => {
  const count: Record<string, number> = {};
  const bad = {
    ...spec("two"),
    config: { url: "https://example.com/two", invented: "no" },
  };
  const f = fixture(
    [
      plan([spec("one"), bad]),
      { patches: [{ index: 1, job: spec("two-fixed") }] },
    ],
    async (j) => {
      count[j.name] = (count[j.name] ?? 0) + 1;
      return { items: samples() };
    },
  );
  try {
    const proposal = await f.compiler.propose({ prompt: "two sources" });
    assert.equal(f.calls(), 2);
    assert.deepEqual(count, { one: 1, "two-fixed": 1 });
    assert.ok(proposal.previews.every((p) => p.ok));
    assert.ok(!f.prompts[1].includes('"name":"one"'));
    assert.equal(f.db.jobs().length, 0);
  } finally {
    f.db.close();
  }
});
test("Schema exceptions get at most two corrections; auth/rate never trigger Agent retries", async () => {
  for (const status of [
    "auth_expired",
    "rate_limited",
    "schema_broken",
  ] as const) {
    const f = fixture(
      [
        plan(),
        { patches: [{ index: 0, job: spec() }] },
        { patches: [{ index: 0, job: spec() }] },
      ],
      async () => {
        throw new CollectorError(status, "error");
      },
    );
    try {
      const proposal = await f.compiler.propose({ prompt: "repair" });
      assert.equal(f.calls(), status === "schema_broken" ? 3 : 1);
      assert.equal(
        proposal.needsAuthHints.length,
        status === "schema_broken" ? 0 : 1,
      );
      assert.throws(() => f.compiler.commit(proposal.plan), /先试抓/);
    } finally {
      f.db.close();
    }
  }
});
test("Commit rolls back earlier writes, reuses topic intent, rejects unknowns and buck", () => {
  const db = new FeedDB(":memory:");
  try {
    const original = db.upsertJob.bind(db);
    let writes = 0;
    db.upsertJob = (j) => {
      if (++writes === 2) throw new Error("injected write failure");
      return original(j);
    };
    assert.throws(
      () => commitWorkflowPlan(db, plan([spec("a"), spec("b")])),
      /injected/,
    );
    assert.equal(db.jobs().length, 0);
    assert.equal(db.topics().length, 1);
    db.upsertJob = original;
    const topic = db.upsertTopic({
      name: "保留",
      intent_description: "原意图",
    });
    const committed = commitWorkflowPlan(db, {
      topic: { id: topic.id, name: "overwrite", intent_description: "bad" },
      jobs: [spec()],
    });
    assert.equal(committed.topics.length, 2);
    assert.equal(db.topic(topic.id)?.intent_description, "原意图");
    assert.throws(
      () =>
        commitWorkflowPlan(
          db,
          plan([{ ...spec(), config: { ...spec().config, useBuck: true } }]),
        ),
      /useBuck/,
    );
    assert.throws(
      () =>
        commitWorkflowPlan(db, {
          ...plan(),
          jobs: [{ ...spec(), injected: true } as JobSpec],
        }),
      /Unknown/,
    );
  } finally {
    db.close();
  }
});
test("Topic runs parallel, isolate failures, skip disabled and share scheduler lock with zero Agent calls", async () => {
  let active = 0,
    peak = 0;
  const f = fixture([], async (job) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 10));
    active--;
    if (job.name === "bad") throw new CollectorError("schema_broken", "bad");
    return { items: [] };
  });
  try {
    const topic = f.db.upsertTopic({ name: "group" });
    const good = f.db.upsertJob({ ...spec("good"), topic_id: topic.id });
    f.db.upsertJob({ ...spec("bad"), topic_id: topic.id });
    f.db.upsertJob({ ...spec("off"), enabled: false, topic_id: topic.id });
    const running = f.executor.runTopic(topic.id);
    await new Promise((r) => setImmediate(r));
    await assert.rejects(f.scheduler.run(good.id), /正在运行/);
    const result = await running;
    assert.deepEqual(result.summary, { total: 2, succeeded: 1, failed: 1 });
    assert.equal(peak, 2);
    assert.equal(f.calls(), 0);
    assert.ok(result.results.every((r) => r.ledger));
  } finally {
    await f.scheduler.stop();
    f.db.close();
  }
});
test("Repair auth/rate is deterministic; schema, empty and low SNR get minimal patch and real preview", async () => {
  for (const status of [
    "auth_expired",
    "rate_limited",
    "schema_broken",
    "low_snr",
    "consecutive_empty",
  ]) {
    const f = fixture([
      {
        patch: {
          config: { url: "https://example.com/fixed" },
          schedule_minutes: 180,
          schedule_mode: "daily",
          schedule_times: ["08:00", "20:00"],
        },
      },
    ]);
    try {
      const topic = f.db.upsertTopic({ name: "repair" }),
        job = f.db.upsertJob({ ...spec(), topic_id: topic.id });
      if (status === "low_snr") ledger(f.db, job.id, "ok", 25, 25);
      else if (status === "consecutive_empty") {
        for (let i = 0; i < 3; i++) ledger(f.db, job.id, "ok");
      } else ledger(f.db, job.id, status);
      const proposal = await f.executor.repairJob(job.id, "更关注实现细节");
      if (proposal.kind === "guidance") {
        assert.equal(f.calls(), 0);
        assert.ok(proposal.needsAuthHints[0]);
      } else {
        assert.equal(f.calls(), 1);
        assert.equal(proposal.diagnosis, status);
        assert.equal(proposal.after.config.summaryIsBody, true);
        assert.equal(proposal.previews[0].titles.length, 5);
        assert.equal(f.db.job(job.id)?.config.url, job.config.url);
        if (status === "schema_broken") {
          const applied = await f.executor.applyRepair(
            job.id,
            proposal.proposalId,
            true,
          );
          assert.equal(applied.result?.ok, true);
          assert.equal(f.db.job(job.id)?.schedule_minutes, 180);
          assert.deepEqual(f.db.job(job.id)?.schedule_times, ["08:00", "20:00"]);
          assert.equal(f.db.jobRuns(job.id).length, 2);
        }
      }
    } finally {
      await f.scheduler.stop();
      f.db.close();
    }
  }
});
test("Repair rejects identity changes and stale proposals; supports key deletion and latest auth block", async () => {
  for (const patch of [{ topic_id: "manual" }, { config: { useBuck: true } }]) {
    const f = fixture([{ patch }]);
    try {
      const job = f.db.upsertJob({ ...spec(), topic_id: "manual" });
      await assert.rejects(
        f.executor.repairJob(job.id),
        /白名单|useBuck|Unknown/,
      );
    } finally {
      f.db.close();
    }
  }
  const f = fixture([
    {
      patch: {
        config: { lookbackHours: null, url: "https://example.com/new" },
      },
    },
  ]);
  try {
    const job = f.db.upsertJob({
      ...spec("old", { lookbackHours: 72 }),
      topic_id: "manual",
    });
    const proposal = await f.executor.repairJob(job.id);
    assert.equal(proposal.kind, "proposal");
    if (proposal.kind !== "proposal") return;
    assert.equal(proposal.after.config.lookbackHours, undefined);
    f.db.upsertJob({ ...jobSpec(job), name: "changed elsewhere" });
    await assert.rejects(
      f.executor.applyRepair(job.id, proposal.proposalId, false),
      /配置已变化/,
    );
    ledger(f.db, job.id, "auth_expired");
    await assert.rejects(
      f.executor.applyRepair(job.id, proposal.proposalId, true),
      /登录|授权/,
    );
  } finally {
    f.db.close();
  }
});

test("Tool event payloads are never accepted as proposals and fenced auth errors retain classification", () => {
  const tool = {
    type: "item.completed",
    item: { type: "command_execution", text: JSON.stringify(plan()) },
  };
  assert.throws(() => extractJson(JSON.stringify(tool)), /非最终/);
  assert.throws(
    () =>
      extractJson(
        JSON.stringify({ type: "thread.started" }) +
          "\n" +
          JSON.stringify(tool),
      ),
    /没有最终/,
  );
  const fence = String.fromCharCode(96).repeat(3);
  assert.throws(
    () => extractJson(fence + 'json\n{"status":"auth_expired"}\n' + fence),
    (e) => e instanceof CollectorError && e.status === "auth_expired",
  );
});

test("Zero-sample plans cannot commit; repair preserves original snapshot across pending dry-run", async () => {
  const empty = fixture([plan()], async () => ({ items: [] }));
  try {
    const result = await empty.compiler.propose({ prompt: "empty" });
    assert.ok(result.previews[0].warning);
    assert.throws(() => empty.compiler.commit(result.plan), /先试抓/);
  } finally {
    empty.db.close();
  }
  let release: () => void = () => {},
    entered: () => void = () => {};
  const ready = new Promise<void>((r) => {
    entered = r;
  });
  const f = fixture(
    [{ patch: { config: { url: "https://example.com/fixed" } } }],
    async () => {
      entered();
      await new Promise<void>((r) => {
        release = r;
      });
      return { items: samples() };
    },
  );
  try {
    const job = f.db.upsertJob({ ...spec(), topic_id: "manual" });
    const pending = f.executor.repairJob(job.id);
    await ready;
    f.db.upsertJob({ ...jobSpec(job), schedule_minutes: 10 });
    release();
    const proposal = await pending;
    assert.equal(proposal.kind, "proposal");
    if (proposal.kind === "proposal") {
      assert.throws(() => f.compiler.commit(proposal.plan), /配置已变化/);
      await assert.rejects(
        f.executor.applyRepair(job.id, proposal.proposalId, true),
        /配置已变化/,
      );
    }
    assert.equal(f.db.job(job.id)?.schedule_minutes, 10);
  } finally {
    release();
    f.db.close();
  }
});

test("DSH uses a temporary readonly overlay, literal model, final JSON events and cleans up", async () => {
  let patchPath = "",
    seenPatch: any;
  const runtime: Runtime = {
    fetch,
    command: async (file, args, options) => {
      assert.equal(file, "dsh");
      assert.ok(options?.signal);
      assert.ok(!args.includes("--model"));
      assert.equal(
        args[args.indexOf("--permission-mode") + 1],
        "pfeed-read-only",
      );
      assert.equal(args[args.indexOf("--approval-policy") + 1], "never");
      patchPath = args[args.indexOf("--patch") + 1];
      seenPatch = JSON.parse(readFileSync(patchPath, "utf8"));
      return [
        { type: "session", sessionId: "offline" },
        { type: "thinking", text: "not the answer" },
        { type: "tool_result", result: '{"ok":false}' },
        { type: "final", reason: { kind: "completed" }, text: '{"ok":true}' },
      ]
        .map((event) => JSON.stringify(event))
        .join("\n");
    },
  };
  const agent = new WorkflowAgentProvider(runtime);
  assert.equal(
    (
      await agent.testProvider({
        provider: "dsh",
        model: "literal;$(echo nope)",
      })
    ).ok,
    true,
  );
  assert.equal(
    seenPatch[0].config.presets["pfeed-read-only"].sandbox,
    "read-only",
  );
  assert.equal(seenPatch.at(-1).insert[0].config.model, "literal;$(echo nope)");
  assert.ok(
    seenPatch.find((p: any) => p.id === "tool-executor-native")?.disabled,
  );
  assert.equal(
    seenPatch.find((p: any) => p.id === "credentials")?.disabled,
    false,
  );
  assert.throws(() => readFileSync(patchPath), /ENOENT/);
  const settingsDB = new FeedDB(":memory:");
  try {
    patchSettings(settingsDB, { agent_provider: "dsh", agent_model: "" });
    assert.equal(settingsDB.setting("agent_provider"), "dsh");
  } finally {
    settingsDB.close();
  }
  runtime.command = async (_file, args) => {
    patchPath = args[args.indexOf("--patch") + 1];
    throw new Error("401 auth expired");
  };
  assert.equal(
    (await agent.testProvider({ provider: "dsh" })).status,
    "auth_expired",
  );
  assert.throws(() => readFileSync(patchPath), /ENOENT/);
  runtime.command = async () => {
    throw new CollectorError(
      "upstream_error",
      "MISSING_CREDENTIAL: no API key for provider route",
    );
  };
  const missingCredential = await agent.testProvider({ provider: "dsh" });
  assert.equal(missingCredential.status, "auth_expired");
  assert.match(missingCredential.message, /当前模型路由缺少可用的 API Key/);
  for (const [message, status, expected] of [
    ["INVALID_CREDENTIAL: rejected", "auth_expired", /未被 Provider 接受/],
    ["ACCOUNT_QUOTA: exhausted", "upstream_error", /账户额度不足/],
    ["RATE_LIMITED: try later", "rate_limited", /RATE_LIMITED/],
  ] as const) {
    runtime.command = async () => { throw new Error(message); };
    const result = await agent.testProvider({ provider: "dsh" });
    assert.equal(result.status, status);
    assert.match(result.message, expected);
  }
  runtime.command = async (_file, args, options) => {
    patchPath = args[args.indexOf("--patch") + 1];
    return new Promise((_resolve, reject) =>
      options?.signal?.addEventListener("abort", () =>
        reject(new Error("aborted")),
      ),
    );
  };
  await assert.rejects(
    agent.runJsonPrompt({
      provider: "dsh",
      systemPrompt: "json",
      userPrompt: "test",
      timeoutMs: 30,
    }),
    /超时|aborted/,
  );
  assert.throws(() => readFileSync(patchPath), /ENOENT/);
  assert.throws(
    () =>
      extractJson(
        '{"type":"final","reason":{"kind":"error","error":{"code":"AUTH_REQUIRED"}},"text":"{\\"ok\\":true}"}',
      ),
    /AUTH_REQUIRED/,
  );
});

test("DSH reasoning plugin hides all tools, denies dispatch and overrides model only in memory", async () => {
  const modulePath = new URL(
    "../src/workflow/dsh-reasoning.mjs",
    import.meta.url,
  ).href;
  const plugin = await import(modulePath);
  let executor:
      { describe: () => unknown; execute: () => Promise<unknown> } | undefined,
    guard: (() => string) | undefined,
    dispose: (() => void) | undefined;
  const defaults = {
    currentSelection: () => ({
      provider: "configured-provider",
      model: "configured-model",
      reasoningEffort: "low",
    }),
  };
  const tools = {
    setExecutor: (e: typeof executor) => {
      executor = e;
    },
    guard: (g: typeof guard) => {
      guard = g;
    },
  };
  const ctx = {
    get: (key: string) => (key === "tools" ? tools : defaults),
    effect: (f: () => () => void) => {
      dispose = f();
    },
  };
  plugin.apply(ctx, { model: "override-model" });
  assert.deepEqual(executor?.describe(), { schemas: [], knownNames: [] });
  await assert.rejects(executor!.execute(), /禁止执行工具/);
  assert.match(guard!(), /禁止执行工具/);
  assert.deepEqual(defaults.currentSelection(), {
    provider: "configured-provider",
    model: "override-model",
    reasoningEffort: "low",
  });
  dispose!();
  assert.equal(defaults.currentSelection().model, "configured-model");
  plugin.apply(ctx, { provider: "other-provider", model: "same-model" });
  assert.deepEqual(defaults.currentSelection(), { provider: "other-provider", model: "same-model" });
  dispose!();
  plugin.apply(ctx, {});
  assert.equal(defaults.currentSelection().model, "configured-model");
  assert.throws(() => plugin.apply({ get: () => ({}) }, {}), /版本不支持/);
});
