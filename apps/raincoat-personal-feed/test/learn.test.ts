import { test } from "node:test";
import assert from "node:assert/strict";
import { FeedDB } from "../src/db/index.js";
import type { Runtime } from "../src/collectors/runtime.js";
import {
  serializeReadyResultForCloud,
  validateCloudResultPayload,
} from "../src/runner/sanitizer.js";
import { SyncClient, SyncClientError } from "../src/runner/sync-client.js";
import {
  CollectorError,
  type RawItem,
} from "../src/types.js";
import {
  collectPreferenceSignals,
  createLocalAgentClient,
  detectLanguage,
  detectLanguageDetail,
  extractCliText,
  getItemTranslation,
  getLatestProfile,
  listProfileHistory,
  listProposals,
  preTranslateItem,
  proposePreferenceUpdate,
  redactSecrets,
  resolveProposal,
  retryTranslate,
  saveProfile,
  shouldAutoTranslate,
  splitMarkdownParagraphs,
  validatePreferenceProfile,
  type LocalAgentClient,
} from "../src/learn/index.js";

function makeRawItem(overrides: Partial<RawItem> = {}): RawItem {
  return {
    canonical_url: `https://example.com/post/${Math.random().toString(36).slice(2, 10)}`,
    external_id: null,
    title: "Local-First Software Design",
    author: "Ink & Switch",
    published_at: "2026-12-29T10:00:00.000Z",
    body_markdown:
      "Local-first software keeps the primary copy of your data on your own device.",
    summary_one_liner: "",
    human_anchor: "",
    media_urls: [],
    engagement: {},
    ...overrides,
  };
}

function insertTestItem(db: FeedDB, overrides: Partial<RawItem> = {}) {
  return db.insertItem(makeRawItem(overrides), {
    topic_id: "manual",
    channel: "twitter",
    fetch_mode: "skill",
    source_label: "X / Twitter",
    is_manual_ingest: 1,
  });
}

// ============================================================================
// 1. Language Detection Tests
// ============================================================================

test("detectLanguage identifies zh, en, ja, mixed, and unknown accurately", () => {
  const pureZh = "今天我们讨论本地优先架构的设计原则，以及如何在多端同步中保护隐私。";
  assert.equal(detectLanguage(pureZh), "zh");
  assert.equal(shouldAutoTranslate(detectLanguageDetail(pureZh), "zh"), false);

  const zhWithTechTerms =
    "本文介绍如何在 Mac 上使用 TypeScript、React 和 SQLite 实现 Local-first 同步引擎，并支持 PWA 离线缓存。";
  assert.equal(detectLanguage(zhWithTechTerms), "zh");
  assert.equal(shouldAutoTranslate(detectLanguageDetail(zhWithTechTerms), "zh"), false);

  const pureEn =
    "Local-first software keeps the primary copy of your data on your own device while syncing cleanly across machines in the background.";
  assert.equal(detectLanguage(pureEn), "en");
  assert.equal(shouldAutoTranslate("en", "zh"), true);

  const pureJa =
    "ローカルファーストの設計では、まず手元の端末にデータを保存し、バックグラウンドで安全に同期します。";
  assert.equal(detectLanguage(pureJa), "ja");
  assert.equal(shouldAutoTranslate("ja", "zh"), true);

  // Mixed: Chinese intro + long English passage (high English ratio -> auto translate)
  const mixedHighEn =
    "这篇长文非常值得精读。In particular, the authors argue that local storage should remain the primary source of truth on the user device, and that the cloud server should only act as a lightweight encrypted relay without holding any private credentials or cookies.";
  const mixedHighEnDetail = detectLanguageDetail(mixedHighEn);
  assert.equal(mixedHighEnDetail.lang, "mixed");
  assert.equal(shouldAutoTranslate(mixedHighEnDetail, "zh"), true);
  assert.equal(shouldAutoTranslate("mixed", "zh", mixedHighEn), true);

  // Mixed: mostly Chinese article quoting a brief English sentence (low English ratio -> skip)
  const mixedLowEn =
    "我们在设计同步协议时始终把隐私边界放在第一位，所有登录态和密钥都只留在用户本机，云端只做最轻量的队列中转与阅读状态同步，确保移动端随时打开都能接着看。As noted in the spec, local comes first.";
  const mixedLowEnDetail = detectLanguageDetail(mixedLowEn);
  assert.equal(mixedLowEnDetail.lang, "mixed");
  assert.equal(shouldAutoTranslate(mixedLowEnDetail, "zh"), false);
  assert.equal(shouldAutoTranslate("mixed", "zh", mixedLowEn), false);

  // Empty / short / emoji / code-only -> unknown
  assert.equal(detectLanguage(""), "unknown");
  assert.equal(detectLanguage("   \n\t  "), "unknown");
  assert.equal(detectLanguage("12345 👍"), "unknown");
  assert.equal(detectLanguage("AI"), "unknown");
  assert.equal(
    detectLanguage("```ts\nconst x = 'hello world from code block';\n```\nhttps://example.com/a/b"),
    "unknown",
  );
  assert.equal(shouldAutoTranslate("unknown", "zh"), false);
  assert.equal(shouldAutoTranslate("zh", "zh"), false);
});

// ============================================================================
// 2. LocalAgentClient Routing, CLI Envelopes & Secret Redaction Tests
// ============================================================================

test("LocalAgentClient defaults to local CLI even when fast API key exists without explicit switch", async () => {
  const cliCalls: Array<{ file: string; args: string[] }> = [];
  let fetchCalled = false;

  const mockRuntime: Runtime = {
    command: async (file, args) => {
      cliCalls.push({ file, args });
      if (args[0] === "--version") {
        if (file === "claude") return "claude 1.2.3";
        throw new Error("not installed");
      }
      return JSON.stringify({
        type: "result",
        result: '{"ok":true,"via":"claude_cli"}',
        is_error: false,
      });
    },
    fetch: async () => {
      fetchCalled = true;
      throw new Error("fetch should not be called when fast switch is off");
    },
  };

  const agent = createLocalAgentClient({
    runtime: mockRuntime,
    env: {
      PFEED_FAST_LLM_API_KEY: "sk-secret-key-should-stay-idle-99999",
      PFEED_FAST_LLM_BASE_URL: "https://api.deepseek.com/v1",
      PFEED_FAST_LLM_MODEL: "deepseek-chat",
      // PFEED_FAST_LLM_ENABLED intentionally omitted!
    },
  });

  assert.equal(agent.getMode(), "local_cli");
  const parsed = await agent.completeJson<{ ok: boolean; via: string }>(
    "ping",
    { system: "Return json" },
  );
  assert.deepEqual(parsed, { ok: true, via: "claude_cli" });
  assert.equal(fetchCalled, false);
  assert.equal(agent.getActiveProvider(), "claude");

  // Verify claude invocation disables tools & MCP
  const invoke = cliCalls.find((c) => c.args[0] !== "--version");
  assert.ok(invoke);
  assert.equal(invoke.file, "claude");
  assert.ok(invoke.args.includes("--tools"));
  assert.ok(invoke.args.includes("--strict-mcp-config"));
});

test("LocalAgentClient routes to OpenAI-compatible fast API when explicit switch is enabled and never leaks API key", async () => {
  const secretKey = "sk-fast-super-secret-token-778899";
  let seenAuthHeader = "";
  let seenUrl = "";
  let seenBody: Record<string, unknown> = {};

  const okRuntime: Runtime = {
    command: async () => {
      throw new Error("CLI should not be called when fast API is enabled");
    },
    fetch: async (input, init) => {
      seenUrl = String(input);
      seenAuthHeader = String(
        (init?.headers as Record<string, string>)?.Authorization ?? "",
      );
      seenBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"answer":"fast_ok"}' } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  };

  const agent = createLocalAgentClient({
    runtime: okRuntime,
    env: {
      PFEED_FAST_LLM_ENABLED: "1",
      PFEED_FAST_LLM_API_KEY: secretKey,
      PFEED_FAST_LLM_BASE_URL: "https://api.deepseek.com/v1/",
      PFEED_FAST_LLM_MODEL: "deepseek-chat",
    },
  });

  assert.equal(agent.getMode(), "fast_api");
  const jsonSummary = JSON.stringify(agent);
  assert.equal(jsonSummary.includes(secretKey), false);

  const res = await agent.completeJson<{ answer: string }>("hello", {
    system: "be concise",
  });
  assert.deepEqual(res, { answer: "fast_ok" });
  assert.equal(seenUrl, "https://api.deepseek.com/v1/chat/completions");
  assert.equal(seenAuthHeader, `Bearer ${secretKey}`);
  assert.equal(seenBody.model, "deepseek-chat");
  assert.deepEqual(seenBody.response_format, { type: "json_object" });

  // Verify secret key is redacted even if upstream echoes it in error body or exception
  const leakyRuntime: Runtime = {
    command: async () => "",
    fetch: async () =>
      new Response(
        `Upstream rejected Authorization: Bearer ${secretKey} with key=${secretKey}`,
        { status: 500 },
      ),
  };

  const leakyAgent = createLocalAgentClient({
    runtime: leakyRuntime,
    fastApi: {
      enabled: true,
      apiKey: secretKey,
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
    },
  });

  await assert.rejects(
    () => leakyAgent.complete("fail please"),
    (err: unknown) => {
      assert.ok(err instanceof CollectorError);
      assert.equal(err.message.includes(secretKey), false);
      assert.ok(err.message.includes("[REDACTED]"));
      return true;
    },
  );

  // Also test redactSecrets directly with URL-encoded secret and AIza key
  const redacted = redactSecrets(
    `Bearer ${secretKey} https://x.test?api_key=AIzaSyAbCdEfGhIjKlMnOpQrStUvWx`,
    [secretKey],
  );
  assert.equal(redacted.includes(secretKey), false);
  assert.equal(redacted.includes("AIzaSy"), false);
});

test("LocalAgentClient supports injected completer and matches W2A llmCompleter signature", async () => {
  const seenCalls: Array<{ prompt: string; system?: string; json?: boolean }> = [];
  const agent = createLocalAgentClient({
    completer: async (prompt, opts) => {
      seenCalls.push({ prompt, system: opts?.system, json: opts?.json });
      return opts?.json ? '{"summary":"done"}' : "plain response";
    },
  });

  assert.equal(agent.getMode(), "injected");
  const completer = agent.asCompleter();
  const text = await completer("summarize this", { system: "editor", json: false });
  assert.equal(text, "plain response");

  const obj = await agent.completeJson<{ summary: string }>("json please", {
    system: "strict",
  });
  assert.deepEqual(obj, { summary: "done" });
  assert.equal(seenCalls.length, 2);
  assert.equal(seenCalls[1].json, true);
});

test("extractCliText unwraps claude, codex NDJSON, dsh final, and plain kimi output", () => {
  // Codex NDJSON stream with intermediate tool item and final agent_message
  const codexOut = [
    JSON.stringify({ type: "thread.started", thread_id: "t1" }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "command_execution", command: "ignored" },
    }),
    JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: "Final Codex Answer" },
    }),
  ].join("\n");
  assert.equal(extractCliText(codexOut), "Final Codex Answer");

  // DSH final envelope
  const dshOut = JSON.stringify({
    type: "final",
    reason: { kind: "completed" },
    text: '{"ok":true}',
  });
  assert.equal(extractCliText(dshOut), '{"ok":true}');

  // Kimi plain text
  assert.equal(extractCliText("Plain text reply from Kimi"), "Plain text reply from Kimi");
});

test("LocalAgentClient falls back to DSH only when primary CLIs are absent, without reading cordis.patch.yml", async () => {
  const seenFiles: string[] = [];
  let dshArgs: string[] = [];

  const mockRuntime: Runtime = {
    command: async (file, args) => {
      seenFiles.push(file);
      if (args[0] === "--version") {
        if (file === "dsh") return "dsh 0.9.0";
        throw new Error("not installed");
      }
      dshArgs = args;
      return JSON.stringify({
        type: "final",
        reason: { kind: "completed" },
        text: '{"via":"dsh_fallback"}',
      });
    },
    fetch: async () => {
      throw new Error("unexpected fetch");
    },
  };

  const agent = createLocalAgentClient({
    runtime: mockRuntime,
    env: {},
  });

  const out = await agent.completeJson<{ via: string }>("hello");
  assert.deepEqual(out, { via: "dsh_fallback" });
  assert.equal(agent.getActiveProvider(), "dsh");
  // Tried all 4 primary CLIs in order before falling back to dsh
  assert.deepEqual(seenFiles.slice(0, 5), ["claude", "codex", "agy", "kimi", "dsh"]);
  assert.ok(dshArgs.includes("--patch"));
  assert.ok(dshArgs.includes("pfeed-read-only"));
});

test("LocalAgentClient validates missing fast API credentials and supports optional CLI fallback", async () => {
  const strictAgent = createLocalAgentClient({
    env: { PFEED_FAST_LLM_ENABLED: "true" },
    runtime: {
      command: async () => "",
      fetch: async () => new Response("{}"),
    },
  });
  await assert.rejects(
    () => strictAgent.complete("hi"),
    (err: unknown) => err instanceof CollectorError && err.status === "auth_expired",
  );

  const fallbackAgent = createLocalAgentClient({
    env: { PFEED_FAST_LLM_ENABLED: "true" },
    fallbackToCliOnMissingFastApiConfig: true,
    cliProvider: "kimi",
    runtime: {
      command: async () => "fallback via kimi",
      fetch: async () => {
        throw new Error("unexpected fetch");
      },
    },
  });
  assert.equal(fallbackAgent.getMode(), "local_cli");
  assert.equal(await fallbackAgent.complete("hi"), "fallback via kimi");
});

// ============================================================================
// 3. Two-Stage Pre-Translation & Sanitizer Compatibility Tests
// ============================================================================

test("splitMarkdownParagraphs preserves fenced code blocks, images, rules, and headings", () => {
  const md = [
    "# Understanding Local-First",
    "",
    "First paragraph explaining why local data matters.",
    "",
    "```ts",
    "const sync = true;",
    "",
    "console.log(sync);",
    "```",
    "",
    "![Architecture diagram](https://cdn.example.com/arch.png)",
    "",
    "---",
    "",
    "Closing paragraph with `inlineCode` and **bold** text.",
  ].join("\n");

  const blocks = splitMarkdownParagraphs(md);
  assert.equal(blocks.length, 6);
  assert.equal(blocks[0].kind, "text");
  assert.equal(blocks[0].translatable, true);
  assert.equal(blocks[1].kind, "text");
  assert.equal(blocks[1].translatable, true);
  assert.equal(blocks[2].kind, "code");
  assert.equal(blocks[2].translatable, false);
  assert.ok(blocks[2].orig.includes("const sync = true;\n\nconsole.log(sync);"));
  assert.equal(blocks[3].kind, "media");
  assert.equal(blocks[3].translatable, false);
  assert.equal(blocks[4].kind, "rule");
  assert.equal(blocks[4].translatable, false);
  assert.equal(blocks[5].kind, "text");
  assert.equal(blocks[5].translatable, true);
});

test("preTranslateItem runs 2-stage glossary+summary then batched paragraphs, protects code blocks, and passes sanitizer", async () => {
  const db = new FeedDB(":memory:");
  try {
    const body = [
      "# Local-First Agents",
      "",
      "CRDT engines allow offline editing without central coordination.",
      "",
      "```ts",
      "export function merge(a: State, b: State) {",
      "  return Object.assign({}, a, b);",
      "}",
      "```",
      "",
      "![Sync Diagram](https://cdn.example.com/sync.png)",
      "",
      "Every device stays fast and resilient even when the relay is offline.",
    ].join("\n");

    const item = insertTestItem(db, {
      title: "Local-First Agents Explained",
      body_markdown: body,
    });

    const stageCalls: Array<{ stage: number; payload: Record<string, unknown> }> = [];
    const agent = createLocalAgentClient({
      completer: async (prompt) => {
        const parsed = JSON.parse(prompt) as Record<string, unknown>;
        if ("bodyPreview" in parsed) {
          stageCalls.push({ stage: 1, payload: parsed });
          return JSON.stringify({
            summaryZh: "本文介绍本地优先智能体如何通过 CRDT 实现离线编辑与轻同步。",
            glossary: [
              { src: "Local-First", zh: "本地优先" },
              { src: "CRDT", zh: "无冲突复制数据类型（CRDT）" },
            ],
            speakerContext: "技术架构作者，风格客观简练。",
          });
        }
        stageCalls.push({ stage: 2, payload: parsed });
        const paras = parsed.paragraphs as Array<{ idx: number; text: string }>;
        return JSON.stringify({
          translations: paras.map((p) => ({
            idx: p.idx,
            trans: `[译:${p.idx}] ${p.text.startsWith("#") ? "# 本地优先智能体" : "中文段落译文"}`,
          })),
        });
      },
    });

    const res = await preTranslateItem(item, db, agent, {
      maxBatchItems: 2, // force multiple Stage 2 batches
    });

    assert.equal(res.status, "ready");
    assert.equal(res.skipped, false);
    assert.equal(res.sourceLang, "en");
    assert.ok(res.translation);

    // Verify DB item.source_lang updated
    const updatedItem = db.item(item.id)!;
    assert.equal(updatedItem.source_lang, "en");

    // Verify Stage 1 ran before Stage 2, and Stage 2 received glossary + summary
    assert.equal(stageCalls[0].stage, 1);
    assert.ok(stageCalls.length >= 3); // 1 stage1 + 2 stage2 batches (3 translatable blocks / batch size 2)
    assert.equal(stageCalls[1].stage, 2);
    assert.equal(
      (stageCalls[1].payload.glossary as Array<{ src: string }>).length,
      2,
    );

    // Ensure code block and image were NEVER sent to Stage 2 LLM
    const sentTexts = stageCalls
      .filter((c) => c.stage === 2)
      .flatMap((c) => (c.payload.paragraphs as Array<{ text: string }>).map((p) => p.text));
    assert.equal(
      sentTexts.some((t) => t.includes("export function merge")),
      false,
    );
    assert.equal(
      sentTexts.some((t) => t.includes("Sync Diagram")),
      false,
    );

    // Verify persisted item_translations row
    const saved = getItemTranslation(db, item.id)!;
    assert.equal(saved.status, "ready");
    assert.equal(saved.target_lang, "zh");
    assert.ok(saved.summary_zh.includes("本地优先"));

    const paragraphs = JSON.parse(saved.paragraphs_json) as Array<{
      idx: number;
      orig: string;
      trans: string;
    }>;
    assert.equal(paragraphs.length, 5);
    // Code block (idx 2) and image (idx 3) keep orig === trans verbatim
    assert.ok(paragraphs[2].orig.includes("export function merge"));
    assert.equal(paragraphs[2].trans, paragraphs[2].orig);
    assert.equal(paragraphs[3].orig, "![Sync Diagram](https://cdn.example.com/sync.png)");
    assert.equal(paragraphs[3].trans, paragraphs[3].orig);
    // Translatable paragraphs received translations
    assert.ok(paragraphs[0].trans.includes("本地优先智能体"));
    assert.ok(paragraphs[1].trans.includes("[译:1]"));
    assert.ok(paragraphs[4].trans.includes("[译:4]"));

    // Verify sanitizer.ts compatibility (cloud sync readiness)
    const cloudPayload = serializeReadyResultForCloud({
      queueId: "que_test_001",
      itemId: "itm_cloud_001",
      runnerId: "mac-test",
      leaseToken: "lse_123",
      item: updatedItem,
      translation: saved,
    });
    const violations = validateCloudResultPayload(
      cloudPayload as unknown as Record<string, unknown>,
    );
    assert.deepEqual(violations, []);
    assert.equal(cloudPayload.translation?.targetLang, "zh");
    assert.equal(cloudPayload.translation?.status, "ready");
    assert.equal(cloudPayload.translation?.paragraphs?.length, 5);
    assert.equal(cloudPayload.translation?.glossary?.length, 2);

    // Calling again without force skips cleanly
    const secondRun = await preTranslateItem(updatedItem, db, agent);
    assert.equal(secondRun.skipped, true);
    assert.equal(secondRun.skipReason, "already_ready");
  } finally {
    db.close();
  }
});

test("preTranslateItem skips Chinese items and degrades safely on failure with retryTranslate", async () => {
  const db = new FeedDB(":memory:");
  try {
    // 1. Chinese item skipped without calling agent
    let calls = 0;
    const countingAgent = createLocalAgentClient({
      completer: async () => {
        calls += 1;
        return "{}";
      },
    });
    const zhItem = insertTestItem(db, {
      title: "本地优先架构总结",
      body_markdown: "这是一篇纯中文技术文章，详细说明了本机同步与离线缓存的实现方案。",
    });
    const zhRes = await preTranslateItem(zhItem, db, countingAgent);
    assert.equal(zhRes.skipped, true);
    assert.equal(zhRes.skipReason, "already_target_lang");
    assert.equal(zhRes.sourceLang, "zh");
    assert.equal(db.item(zhItem.id)!.source_lang, "zh");
    assert.equal(calls, 0);

    // 2. Failing translation preserves original paragraphs, writes status='failed', does not throw
    const enItem = insertTestItem(db, {
      title: "Resilient Pipelines",
      body_markdown:
        "First paragraph in English explaining resilience.\n\nSecond paragraph describing graceful degradation.",
    });

    const failingAgent = createLocalAgentClient({
      completer: async () => {
        throw new Error("Upstream timeout with sk-leak-test-12345678");
      },
    });

    const failRes = await preTranslateItem(enItem, db, failingAgent, {
      maxRetries: 0,
    });
    assert.equal(failRes.status, "failed");
    assert.equal(failRes.skipped, false);
    assert.ok(failRes.error);
    assert.equal(failRes.error.includes("sk-leak-test"), false);

    const failedRow = getItemTranslation(db, enItem.id)!;
    assert.equal(failedRow.status, "failed");
    const failedParas = JSON.parse(failedRow.paragraphs_json) as Array<{
      idx: number;
      orig: string;
      trans: string;
    }>;
    assert.equal(failedParas.length, 2);
    assert.ok(failedParas[0].orig.includes("First paragraph"));
    assert.equal(failedParas[0].trans, "");

    // 3. retryTranslate succeeds and upgrades row to 'ready'
    const recoveringAgent = createLocalAgentClient({
      completer: async (prompt) => {
        const parsed = JSON.parse(prompt) as Record<string, unknown>;
        if ("bodyPreview" in parsed) {
          return JSON.stringify({
            summaryZh: "关于弹性流水线与优雅降级的介绍。",
            glossary: [{ src: "Resilience", zh: "弹性" }],
            speakerContext: "",
          });
        }
        const paras = parsed.paragraphs as Array<{ idx: number }>;
        return JSON.stringify({
          translations: paras.map((p) => ({
            idx: p.idx,
            trans: `恢复后的译文 ${p.idx}`,
          })),
        });
      },
    });

    const retryRes = await retryTranslate(enItem.id, db, recoveringAgent);
    assert.equal(retryRes.status, "ready");
    assert.equal(getItemTranslation(db, enItem.id)!.status, "ready");
  } finally {
    db.close();
  }
});

// ============================================================================
// 4. Structured Preferences & Agent Proposal State Machine Tests
// ============================================================================

test("preferences CRUD, validation, signal collection, proposal generation, dedup, and resolve state machine", async () => {
  const db = new FeedDB(":memory:");
  try {
    // Initial empty profile
    const initial = getLatestProfile(db);
    assert.equal(initial.version, 0);
    assert.deepEqual(initial.profile, {
      focusTopics: [],
      activeQuestions: [],
      preferredSources: [],
      avoidList: [],
    });

    // Strict validation rejects invalid profile shapes
    assert.throws(() => validatePreferenceProfile(null));
    assert.throws(() =>
      validatePreferenceProfile({
        focusTopics: "not-an-array",
        activeQuestions: [],
        preferredSources: [],
        avoidList: [],
      }),
    );

    // Save version 1 (dedupes & trims)
    const v1 = saveProfile(db, {
      focusTopics: ["Local-first AI", "local-first ai", "  Agent 工程  "],
      activeQuestions: ["如何在 Mac 本地低成本做中文播客转写？"],
      preferredSources: ["xiaoyuzhou"],
      avoidList: ["纯情绪宣泄"],
    });
    assert.equal(v1.version, 1);
    assert.deepEqual(v1.profile.focusTopics, ["Local-first AI", "Agent 工程"]);
    assert.equal(listProfileHistory(db).length, 1);

    // No signals yet -> does not invoke LLM or create proposal
    let llmCalls = 0;
    const noopAgent: LocalAgentClient = createLocalAgentClient({
      completer: async () => {
        llmCalls += 1;
        return "{}";
      },
    });
    const noSignalRes = await proposePreferenceUpdate(db, noopAgent);
    assert.equal(noSignalRes.created, false);
    assert.equal(noSignalRes.reason, "no_signals");
    assert.equal(llmCalls, 0);

    // Seed behavioral signals: bookmark, reading, note, translation, dismissed
    const bookmarkedItem = insertTestItem(db, {
      title: "Building Fast SQLite Sync Engines",
      body_markdown: "Detailed walkthrough of SQLite WAL and lightweight relays.",
    });
    db.setItemState(bookmarkedItem.id, {
      is_bookmarked: true,
      read_state: "read",
      scroll_percent: 100,
    });

    // Add a viewpoint card (note) with an accidental secret that must be sanitized
    db.write("item_notes", {
      id: "note_1",
      item_id: bookmarkedItem.id,
      quote_excerpt: "SQLite WAL gives predictable local writes.",
      body_markdown:
        "很关注 SQLite 轻同步方案，参考 sk-secret-should-be-scrubbed-999 和 xsec_token=abc123",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    // Add a ready translation signal
    db.write("item_translations", {
      item_id: bookmarkedItem.id,
      target_lang: "zh",
      glossary_json: JSON.stringify([{ src: "SQLite WAL", zh: "SQLite 预写日志" }]),
      summary_zh: "介绍 SQLite WAL 与轻量同步引擎的设计。",
      paragraphs_json: JSON.stringify([{ idx: 0, orig: "Hi", trans: "你好" }]),
      status: "ready",
      updated_at: new Date().toISOString(),
    });

    // Add a dismissed item with reason
    const dismissedItem = insertTestItem(db, {
      title: "震惊！10个AI神器让你一夜暴富",
      body_markdown: "标题党营销内容",
    });
    db.setItemState(dismissedItem.id, {
      is_dismissed: true,
      dismiss_reason: "标题党营销号",
    });

    // Verify signals collected and sanitized
    const signals = collectPreferenceSignals(db);
    assert.equal(signals.bookmarked.length, 1);
    assert.equal(signals.readingActivity.length, 1);
    assert.equal(signals.notes.length, 1);
    assert.equal(signals.translations.length, 1);
    assert.equal(signals.dismissed.length, 1);
    assert.equal(signals.notes[0].body.includes("sk-secret"), false);
    assert.equal(signals.notes[0].body.includes("xsec_token"), false);

    // Case A: LLM reports no substantive changes (only case/order variation) -> no noisy proposal
    const sameProfileAgent = createLocalAgentClient({
      completer: async () =>
        JSON.stringify({
          hasChanges: true,
          proposed: {
            focusTopics: ["agent 工程", "Local-first AI"],
            activeQuestions: ["如何在 Mac 本地低成本做中文播客转写？"],
            preferredSources: ["xiaoyuzhou"],
            avoidList: ["纯情绪宣泄"],
          },
          diffSummary: "无变化",
          evidence: [],
        }),
    });
    const noChangeRes = await proposePreferenceUpdate(db, sameProfileAgent);
    assert.equal(noChangeRes.created, false);
    assert.equal(noChangeRes.reason, "no_change");
    assert.equal(listProposals(db).length, 0);

    // Case B: LLM proposes substantive update -> creates pending proposal
    const proposingAgent = createLocalAgentClient({
      completer: async () =>
        JSON.stringify({
          hasChanges: true,
          proposed: {
            focusTopics: ["Local-first AI", "Agent 工程", "SQLite 轻同步"],
            activeQuestions: [
              "如何在 Mac 本地低成本做中文播客转写？",
              "SQLite WAL 如何在多端同步中保持幂等？",
            ],
            preferredSources: ["xiaoyuzhou", "x_twitter"],
            avoidList: ["纯情绪宣泄", "标题党营销号"],
          },
          diffSummary:
            "新增关注主题「SQLite 轻同步」、信源「x_twitter」与避坑项「标题党营销号」",
          evidence: [
            {
              type: "bookmark",
              itemId: bookmarkedItem.id,
              title: bookmarkedItem.title,
              detail: "收藏并撰写了关于 SQLite 轻同步的观点卡片",
            },
            {
              type: "dismiss",
              itemId: dismissedItem.id,
              title: dismissedItem.title,
              detail: "因「标题党营销号」跳过",
            },
          ],
        }),
    });

    const prop1Res = await proposePreferenceUpdate(db, proposingAgent);
    assert.equal(prop1Res.created, true);
    assert.ok(prop1Res.proposal);
    assert.equal(prop1Res.proposal.status, "pending");
    assert.equal(prop1Res.proposal.baseVersion, 1);
    assert.ok(prop1Res.proposal.diffSummary.includes("SQLite 轻同步"));
    assert.equal(prop1Res.proposal.evidence.length, 2);

    // Calling again without resolving deduplicates identical pending proposal
    const dupRes = await proposePreferenceUpdate(db, proposingAgent);
    assert.equal(dupRes.created, false);
    assert.equal(dupRes.reason, "duplicate_pending");
    assert.equal(listProposals(db, { status: "pending" }).length, 1);

    // Resolve action 1: accept -> bumps profile to v2
    const prop1Id = prop1Res.proposal.id;
    const accepted = resolveProposal(db, prop1Id, "accept");
    assert.equal(accepted.proposal.status, "accepted");
    assert.ok(accepted.proposal.resolvedAt);
    assert.equal(accepted.profile.version, 2);
    assert.ok(accepted.profile.profile.focusTopics.includes("SQLite 轻同步"));
    assert.equal(getLatestProfile(db).version, 2);

    // Re-resolving already resolved proposal throws
    assert.throws(() => resolveProposal(db, prop1Id, "reject"));

    // Resolve action 2: edit -> bumps profile to v3 with user-edited profile
    const prop2Agent = createLocalAgentClient({
      completer: async () =>
        JSON.stringify({
          hasChanges: true,
          proposed: {
            ...accepted.profile.profile,
            focusTopics: [...accepted.profile.profile.focusTopics, "Rust 编译器"],
          },
          diffSummary: "新增关注主题「Rust 编译器」",
          evidence: [{ type: "read", detail: "近期阅读相关内容" }],
        }),
    });
    const prop2Res = await proposePreferenceUpdate(db, prop2Agent);
    assert.equal(prop2Res.created, true);
    assert.ok(prop2Res.proposal);

    const edited = resolveProposal(db, prop2Res.proposal.id, "edit", {
      ...accepted.profile.profile,
      focusTopics: [...accepted.profile.profile.focusTopics, "本地模型推理"],
    });
    assert.equal(edited.proposal.status, "edited");
    assert.equal(edited.profile.version, 3);
    assert.ok(edited.profile.profile.focusTopics.includes("本地模型推理"));
    assert.equal(edited.profile.profile.focusTopics.includes("Rust 编译器"), false);

    // Resolve action 3: reject -> marks rejected and keeps profile at v3
    const prop3Agent = createLocalAgentClient({
      completer: async () =>
        JSON.stringify({
          hasChanges: true,
          proposed: {
            ...edited.profile.profile,
            avoidList: [...edited.profile.profile.avoidList, "长视频"],
          },
          diffSummary: "新增避坑项「长视频」",
          evidence: [{ type: "dismiss", detail: "跳过长视频" }],
        }),
    });
    const prop3Res = await proposePreferenceUpdate(db, prop3Agent);
    assert.equal(prop3Res.created, true);
    assert.ok(prop3Res.proposal);

    const rejected = resolveProposal(db, prop3Res.proposal.id, "reject");
    assert.equal(rejected.proposal.status, "rejected");
    assert.equal(rejected.profile.version, 3);
    assert.equal(getLatestProfile(db).version, 3);
    assert.equal(listProposals(db).length, 3);
    assert.equal(listProposals(db, { status: "rejected" }).length, 1);
  } finally {
    db.close();
  }
});

// ============================================================================
// 5. SyncClient Preferences Endpoints Contract Unit Tests
// ============================================================================

test("SyncClient getPreferences and postPreferenceProposal align with PROTOCOL.md", async () => {
  const requests: Array<{
    method: string;
    url: string;
    auth: string;
    body?: Record<string, unknown>;
  }> = [];

  const mockFetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : undefined;
    requests.push({
      method,
      url,
      auth: headers.Authorization ?? "",
      body,
    });

    if (method === "GET" && url.endsWith("/v1/preferences")) {
      return new Response(
        JSON.stringify({
          ok: true,
          current: {
            version: 2,
            profile: {
              focusTopics: ["Local-first AI"],
              activeQuestions: [],
              preferredSources: ["xiaoyuzhou"],
              avoidList: [],
            },
            updated_at: "2026-12-30T10:00:00.000Z",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    if (method === "GET" && url.endsWith("/v1/preferences?history=1")) {
      return new Response(
        JSON.stringify({
          ok: true,
          current: {
            version: 2,
            profile: {
              focusTopics: ["Local-first AI"],
              activeQuestions: [],
              preferredSources: ["xiaoyuzhou"],
              avoidList: [],
            },
            updated_at: "2026-12-30T10:00:00.000Z",
          },
          history: [
            {
              version: 2,
              profile: {
                focusTopics: ["Local-first AI"],
                activeQuestions: [],
                preferredSources: ["xiaoyuzhou"],
                avoidList: [],
              },
              updated_at: "2026-12-30T10:00:00.000Z",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    if (method === "POST" && url.endsWith("/v1/preferences/proposals")) {
      if (String(body?.diffSummary ?? "").includes("LEAK")) {
        return new Response(
          JSON.stringify({
            ok: false,
            code: "PRIVACY_VIOLATION",
            error: "提议载荷包含敏感字段",
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          proposal: {
            id: "prp_sync_001",
            base_version: body?.baseVersion ?? 2,
            proposed: body?.proposed,
            diff_summary: body?.diffSummary,
            evidence: body?.evidence ?? [],
            status: "pending",
            resolved_profile_version: null,
            created_at: "2026-12-30T10:05:00.000Z",
            resolved_at: null,
          },
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      );
    }

    return new Response(
      JSON.stringify({ ok: false, code: "NOT_FOUND", error: "not found" }),
      { status: 404 },
    );
  };

  const client = new SyncClient({
    syncUrl: "https://sync.example.com/",
    token: "pfs_run_testtoken",
    fetch: mockFetch,
  });

  const pref = await client.getPreferences();
  assert.equal(pref.ok, true);
  assert.equal(pref.current.version, 2);
  assert.deepEqual(pref.current.profile.focusTopics, ["Local-first AI"]);

  const prefWithHistory = await client.getPreferences({ history: true });
  assert.equal(prefWithHistory.history?.length, 1);

  const posted = await client.postPreferenceProposal({
    baseVersion: 2,
    proposed: {
      focusTopics: ["Local-first AI", "Agent 工程"],
      activeQuestions: [],
      preferredSources: ["xiaoyuzhou"],
      avoidList: ["标题党"],
    },
    diffSummary: "新增 Agent 工程与避坑项",
    evidence: [{ type: "bookmark", detail: "收藏 3 篇相关文章" }],
  });
  assert.equal(posted.ok, true);
  assert.equal(posted.proposal.id, "prp_sync_001");
  assert.equal(posted.proposal.status, "pending");
  assert.equal(posted.proposal.base_version, 2);

  // Verify privacy violation error propagation
  await assert.rejects(
    () =>
      client.postPreferenceProposal({
        baseVersion: 2,
        proposed: {
          focusTopics: [],
          activeQuestions: [],
          preferredSources: [],
          avoidList: [],
        },
        diffSummary: "LEAK",
      }),
    (err: unknown) => {
      assert.ok(err instanceof SyncClientError);
      assert.equal(err.status, 400);
      assert.equal(err.code, "PRIVACY_VIOLATION");
      return true;
    },
  );

  assert.equal(requests[0].method, "GET");
  assert.equal(requests[0].url, "https://sync.example.com/v1/preferences");
  assert.equal(requests[0].auth, "Bearer pfs_run_testtoken");
  assert.equal(
    requests[1].url,
    "https://sync.example.com/v1/preferences?history=1",
  );
  assert.equal(requests[2].method, "POST");
  assert.equal(
    requests[2].url,
    "https://sync.example.com/v1/preferences/proposals",
  );
});
