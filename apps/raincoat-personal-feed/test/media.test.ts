import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  FeedDB,
  LocalCrispAsrProvider,
  MEDIA_TEMP_BASE_DIR,
  MediaTranscriptionError,
  appRoot,
  buildHeuristicGuide,
  cleanSubtitleText,
  computeAsrTimeoutMs,
  decodeHtmlEntities,
  defaultCommandExecutor,
  deserializeSegmentsFromDb,
  detectMediaTools,
  extractNormalizedWav,
  generateTranscriptGuide,
  parseCrispAsrOutput,
  parsePodcastJsonTranscript,
  parseSilenceDetectOutput,
  parseSrt,
  parseSubtitle,
  parseVtt,
  planAudioChunks,
  processMediaItem,
  rawItem,
  readItemTranscript,
  sanitizeTaskId,
  serializeReadyResultForCloud,
  validateCloudResultPayload,
  validateTranscriptGuide,
  withTempMediaDir,
  type CommandExecOptions,
  type CommandExecResult,
  type CommandExecutor,
  type Item,
  type MediaMeta,
} from "../src/index.js";

const FIXTURES_DIR = resolve(appRoot, "test/fixtures/media");

function loadFixture(name: string): string {
  return readFileSync(join(FIXTURES_DIR, name), "utf8");
}

function createTestItem(
  db: FeedDB,
  overrides: {
    url?: string;
    title?: string;
    channel?: Item["channel"];
    mediaType?: Item["media_type"];
    mediaMeta?: MediaMeta;
    sourceLang?: string;
  } = {},
): Item {
  const url =
    overrides.url ?? `https://example.com/media/${Math.random().toString(36).slice(2)}`;
  const raw = rawItem({
    canonical_url: url,
    external_id: null,
    title: overrides.title ?? "测试音视频单集",
    author: "测试主播",
    published_at: "2026-12-30T08:00:00.000Z",
    body_markdown: "Shownotes 简介",
    summary_one_liner: "Shownotes 简介",
    media_urls: [],
    engagement: {},
    source_lang: overrides.sourceLang ?? "zh",
    media_type: overrides.mediaType ?? "podcast",
    media_meta: overrides.mediaMeta ?? {},
  });
  return db.insertItem(raw, {
    topic_id: "manual",
    channel: overrides.channel ?? "podcast",
    fetch_mode: "skill",
    source_label: "测试频道",
    is_manual_ingest: 1,
    media_type: overrides.mediaType ?? "podcast",
    media_meta: overrides.mediaMeta ?? {},
    source_lang: overrides.sourceLang ?? "zh",
  });
}

test("subtitle parser handles WebVTT, SRT, and Podcasting 2.0 JSON with HTML entity cleaning and fragment merging", () => {
  assert.equal(
    decodeHtmlEntities("A &amp; B &lt;C&gt; &#39;ok&#x27; &mdash; &quot;hi&quot;"),
    `A & B <C> 'ok' — "hi"`,
  );
  assert.deepEqual(cleanSubtitleText("<v Host><b>Hello</b> &amp; welcome"), {
    text: "Hello & welcome",
    speaker: "Host",
  });

  // 1. WebVTT
  const vttRaw = loadFixture("sample.vtt");
  const vttParsed = parseSubtitle(vttRaw, {
    contentType: "text/vtt",
    url: "https://cdn.example.com/ep1.vtt",
  });
  assert.equal(vttParsed.format, "vtt");
  assert.equal(vttParsed.segments.length, 3);
  assert.equal(vttParsed.segments[0].speaker, "Host");
  assert.equal(vttParsed.segments[0].startSec, 0.5);
  assert.equal(vttParsed.segments[0].endSec, 4.8);
  assert.equal(vttParsed.segments[0].text, "Welcome to Local-First AI & Systems '26!");
  assert.equal(vttParsed.segments[1].speaker, "Guest");
  assert.equal(vttParsed.segments[1].startSec, 6.5);
  assert.equal(vttParsed.segments[1].endSec, 13.4);
  assert.ok(vttParsed.segments[1].text.includes("—"));
  assert.ok(!vttParsed.segments[1].text.includes("<c.highlight>"));
  assert.equal(vttParsed.segments[2].speaker, "Guest");
  assert.equal(vttParsed.segments[2].startSec, 13.6);
  assert.equal(vttParsed.segments[2].endSec, 15);
  assert.equal(vttParsed.segments[2].text, "Because privacy <matters> most.");

  // Unmerged VTT preserves individual cues
  const vttUnmerged = parseVtt(vttRaw, { merge: false });
  assert.equal(vttUnmerged.length, 5);

  // 2. SRT (CJK fragment merging without inserting stray spaces between Chinese chars)
  const srtRaw = loadFixture("sample.srt");
  const srtParsed = parseSubtitle(srtRaw, {
    url: "https://cdn.example.com/ep1.srt",
  });
  assert.equal(srtParsed.format, "srt");
  assert.equal(srtParsed.segments.length, 3);
  assert.equal(
    srtParsed.segments[0].text,
    "大家好，今天分享本地音视频转写的核心原则。",
  );
  assert.equal(srtParsed.segments[0].startSec, 0);
  assert.equal(srtParsed.segments[0].endSec, 5.2);
  assert.equal(
    srtParsed.segments[1].text,
    "第一，优先解析官方字幕 & 避免无意义下载。",
  );
  assert.equal(
    srtParsed.segments[2].text,
    "第二，音频只放临时目录，处理完立刻删除！",
  );
  assert.equal(parseSrt(srtRaw, { merge: false }).length, 4);

  // 3. Podcasting 2.0 JSON
  const jsonRaw = loadFixture("sample-podcast2.json");
  const jsonParsed = parseSubtitle(jsonRaw, {
    contentType: "application/json",
  });
  assert.equal(jsonParsed.format, "podcast_json");
  assert.equal(jsonParsed.segments.length, 3);
  assert.equal(jsonParsed.segments[0].speaker, "Alice");
  assert.equal(
    jsonParsed.segments[0].text,
    "Local-first agents keep credentials & raw media on your Mac.",
  );
  assert.equal(jsonParsed.segments[1].speaker, "Bob");
  assert.ok(!jsonParsed.segments[1].text.includes("<i>"));
  // Missing endTime on final segment gets synthesized cleanly
  const unmergedJson = parsePodcastJsonTranscript(jsonRaw, { merge: false });
  assert.equal(unmergedJson.length, 4);
  assert.equal(unmergedJson[3].startSec, 15);
  assert.equal(unmergedJson[3].endSec, 17);
});

test("ffmpeg silencedetect log parsing, silence-aligned chunk planning, and offset timestamp synthesis", () => {
  const silenceLog = loadFixture("ffmpeg-silencedetect.txt");
  const silences = parseSilenceDetectOutput(silenceLog, 78.5);
  assert.equal(silences.length, 4);
  assert.deepEqual(silences[0], {
    startSec: 11.2,
    endSec: 11.75,
    durationSec: 0.55,
  });
  assert.deepEqual(silences[1], {
    startSec: 23.4,
    endSec: 24.2,
    durationSec: 0.8,
  });
  assert.deepEqual(silences[2], {
    startSec: 49.1,
    endSec: 50.1,
    durationSec: 1,
  });
  // Trailing open silence_start is closed at totalDurationSec
  assert.deepEqual(silences[3], {
    startSec: 77.9,
    endSec: 78.5,
    durationSec: 0.6,
  });

  const chunks = planAudioChunks(78.5, silences, {
    minChunkSec: 15,
    targetChunkSec: 25,
    maxChunkSec: 30,
  });
  assert.equal(chunks.length, 3);
  // First cut picks silence midpoint (23.4 + 24.2) / 2 = 23.8
  assert.deepEqual(chunks[0], {
    index: 0,
    offsetStartSec: 0,
    offsetEndSec: 23.8,
    durationSec: 23.8,
  });
  // Second cut picks silence midpoint (49.1 + 50.1) / 2 = 49.6
  assert.deepEqual(chunks[1], {
    index: 1,
    offsetStartSec: 23.8,
    offsetEndSec: 49.6,
    durationSec: 25.8,
  });
  // Final chunk covers remainder to 78.5 with zero gaps/overlaps
  assert.deepEqual(chunks[2], {
    index: 2,
    offsetStartSec: 49.6,
    offsetEndSec: 78.5,
    durationSec: 28.9,
  });

  // Synthesize segment-level timestamps from plain-text Qwen3 output and relative-timestamp JSON output
  const plain = parseCrispAsrOutput("第二段聚焦本地静音切分方案。", chunks[1]);
  assert.deepEqual(plain.segments, [
    {
      startSec: 23.8,
      endSec: 49.6,
      text: "第二段聚焦本地静音切分方案。",
    },
  ]);

  const relativeJson = parseCrispAsrOutput(
    JSON.stringify({
      language: "zh",
      segments: [
        { start: 1.2, end: 8.5, text: "子句一" },
        { start: 8.5, end: 20.0, text: "子句二" },
      ],
    }),
    chunks[2],
  );
  assert.equal(relativeJson.language, "zh");
  assert.deepEqual(relativeJson.segments, [
    { startSec: 50.8, endSec: 58.1, text: "子句一" },
    { startSec: 58.1, endSec: 69.6, text: "子句二" },
  ]);
});

test("detectMediaTools honors PFEED_CRISPASR_BIN and extractNormalizedWav passes exact 16kHz mono PCM flags", async () => {
  const calls: Array<{ command: string; args: string[] }> = [];
  const mockExec: CommandExecutor = async (command, args) => {
    calls.push({ command, args });
    if (command === "ffmpeg" && args[0] === "-version") {
      return {
        exitCode: 0,
        stdout: "ffmpeg version 7.1 Copyright (c) FFmpeg",
        stderr: "",
        signal: null,
        command,
        args,
        shell: false,
      };
    }
    if (command === "ffprobe" && args[0] === "-version") {
      return {
        exitCode: 0,
        stdout: "ffprobe version 7.1",
        stderr: "",
        signal: null,
        command,
        args,
        shell: false,
      };
    }
    if (command === "/opt/local/bin/crispasr") {
      return {
        exitCode: 0,
        stdout: "=== build info ===\n  version       : 0.8.61\n  backends      : cpu,metal,blas\n",
        stderr: "",
        signal: null,
        command,
        args,
        shell: false,
      };
    }
    return {
      exitCode: 0,
      stdout: "",
      stderr: "",
      signal: null,
      command,
      args,
      shell: false,
    };
  };

  const tools = await detectMediaTools({
    exec: mockExec,
    env: { PFEED_CRISPASR_BIN: "/opt/local/bin/crispasr" },
  });
  assert.equal(tools.ffmpeg.available, true);
  assert.equal(tools.ffmpeg.source, "path");
  assert.equal(tools.ffprobe.available, true);
  assert.equal(tools.crispasr.available, true);
  assert.equal(tools.crispasr.source, "env");
  assert.equal(tools.crispasr.bin, "/opt/local/bin/crispasr");
  assert.equal(tools.crispasr.version, "0.8.61");

  const toolsFallback = await detectMediaTools({
    exec: async (command, args) => ({
      exitCode: 0,
      stdout: command === "crispasr" ? "crispasr 0.4.0 (metal)" : `${command} 7.1`,
      stderr: "",
      signal: null,
      command,
      args,
      shell: false,
    }),
    env: {},
  });
  assert.equal(toolsFallback.crispasr.version, "crispasr 0.4.0 (metal)");

  calls.length = 0;
  await extractNormalizedWav("/tmp/in.mp4", "/tmp/out.wav", { exec: mockExec });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "ffmpeg");
  assert.deepEqual(calls[0].args, [
    "-hide_banner",
    "-y",
    "-i",
    "/tmp/in.mp4",
    "-vn",
    "-ac",
    "1",
    "-ar",
    "16000",
    "-c:a",
    "pcm_s16le",
    "/tmp/out.wav",
  ]);
});

test("L1 official subtitle priority skips audio download and ASR completely", async () => {
  const db = new FeedDB(":memory:");
  const tempRoot = await mkdtemp(join(tmpdir(), "pfeed-media-test-l1-"));
  try {
    const item = createTestItem(db, {
      title: "官方字幕播客测试",
      channel: "podcast",
      mediaType: "podcast",
      sourceLang: "en",
      mediaMeta: {
        audioUrl: "https://cdn.example.com/should-not-download.mp3",
        transcriptUrl: "https://cdn.example.com/ep1.vtt",
        transcriptType: "text/vtt",
        durationSeconds: 18,
      },
    });

    const fetchedUrls: string[] = [];
    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url === "https://cdn.example.com/ep1.vtt") {
        return new Response(loadFixture("sample.vtt"), {
          status: 200,
          headers: { "content-type": "text/vtt; charset=utf-8" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    let execCalled = 0;
    const mockExec: CommandExecutor = async () => {
      execCalled += 1;
      throw new Error("ASR/ffmpeg must not run when L1 official subtitle succeeds");
    };

    let createdDir = "";
    const result = await processMediaItem(item, db, {
      fetch: mockFetch,
      exec: mockExec,
      mediaTempDir: tempRoot,
      onTempDirCreated: (dir) => {
        createdDir = dir;
      },
    });

    assert.deepEqual(fetchedUrls, ["https://cdn.example.com/ep1.vtt"]);
    assert.equal(execCalled, 0);
    assert.equal(result.transcript.sourceType, "official");
    assert.equal(result.record.source_type, "official");
    assert.equal(result.transcript.segments.length, 3);
    assert.ok(createdDir && !existsSync(createdDir));

    // Re-running without force reuses persisted transcript without network calls.
    const cached = await processMediaItem(item, db, {
      fetch: async () => {
        throw new Error("Should not fetch when transcript already cached");
      },
      exec: mockExec,
      mediaTempDir: tempRoot,
    });
    assert.equal(cached.reusedExisting, true);
    assert.equal(cached.record.source_type, "official");
  } finally {
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("L2 crispasr Qwen3 primary -> Whisper fallback -> L3 optional cloud ASR fallback with shell:false & dynamic timeout", async () => {
  const db = new FeedDB(":memory:");
  const tempRoot = await mkdtemp(join(tmpdir(), "pfeed-media-test-l2l3-"));
  try {
    // Dynamic timeout formula: max(5min, duration * 1.5)
    assert.equal(computeAsrTimeoutMs(30, {}), 300_000);
    assert.equal(computeAsrTimeoutMs(600, {}), 900_000);

    const silenceLog = loadFixture("ffmpeg-silencedetect.txt");

    const buildMockPipeline = (
      behavior: "qwen3_ok" | "qwen3_fail_whisper_ok" | "both_local_fail",
    ) => {
      const invoked: Array<{
        command: string;
        args: string[];
        timeoutMs?: number;
        shell: false;
      }> = [];

      const mockFetch: typeof globalThis.fetch = async (input, init) => {
        const url = String(input);
        if (url === "https://cdn.example.com/xhs-video.mp4") {
          return new Response(Buffer.from("fake-mp4-binary"), {
            status: 200,
            headers: { "content-type": "video/mp4" },
          });
        }
        if (url === "https://asr.example.com/v1/audio/transcriptions") {
          const auth =
            init?.headers instanceof Headers
              ? init.headers.get("authorization")
              : (init?.headers as Record<string, string> | undefined)?.Authorization;
          assert.equal(auth, "Bearer test-cloud-key");
          return new Response(
            JSON.stringify({
              language: "zh",
              segments: [{ start: 0.5, end: 8.5, text: "云端兜底识别文本。" }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      };

      const mockExec: CommandExecutor = async (
        command: string,
        args: string[],
        options?: CommandExecOptions,
      ): Promise<CommandExecResult> => {
        invoked.push({
          command,
          args: [...args],
          timeoutMs: options?.timeoutMs,
          shell: false,
        });

        if (command === "ffmpeg" && args.includes("-vn")) {
          const outPath = args[args.length - 1];
          await writeFile(outPath, Buffer.from("RIFF-WAV"));
          return { exitCode: 0, stdout: "", stderr: "", signal: null, command, args, shell: false };
        }
        if (command === "ffprobe") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              format: { duration: "78.5", format_name: "wav" },
              streams: [{ codec_type: "audio", codec_name: "pcm_s16le", sample_rate: "16000", channels: 1 }],
            }),
            stderr: "",
            signal: null,
            command,
            args,
            shell: false,
          };
        }
        if (command === "ffmpeg" && args.some((a) => a.startsWith("silencedetect="))) {
          return { exitCode: 0, stdout: "", stderr: silenceLog, signal: null, command, args, shell: false };
        }
        if (command === "ffmpeg" && args.includes("-ss")) {
          const outPath = args[args.length - 1];
          await writeFile(outPath, Buffer.from("RIFF-CHUNK"));
          return { exitCode: 0, stdout: "", stderr: "", signal: null, command, args, shell: false };
        }
        if (command.endsWith("crispasr")) {
          const isQwen3 = args.includes("--backend") && args.includes("qwen3");
          if (isQwen3) {
            if (behavior === "qwen3_ok") {
              const fileArg = args[args.indexOf("-f") + 1] ?? "";
              return {
                exitCode: 0,
                stdout: `片段内容 ${fileArg.split("/").pop()}`,
                stderr: "",
                signal: null,
                command,
                args,
                shell: false,
              };
            }
            return {
              exitCode: 134,
              stdout: "",
              stderr: "qwen3 model failed to load",
              signal: null,
              command,
              args,
              shell: false,
            };
          }
          // Whisper path
          if (behavior === "qwen3_fail_whisper_ok") {
            return {
              exitCode: 0,
              stdout: "Whisper 兜底识别结果，核心原则是本地优先。",
              stderr: "",
              signal: null,
              command,
              args,
              shell: false,
            };
          }
          return {
            exitCode: 1,
            stdout: "",
            stderr: "whisper model missing",
            signal: null,
            command,
            args,
            shell: false,
          };
        }

        throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
      };

      return { invoked, mockFetch, mockExec };
    };

    // Case A: L2 Qwen3 primary succeeds across 3 silence-sliced chunks
    const itemA = createTestItem(db, {
      title: "小红书 AI 工作流实操视频",
      channel: "xiaohongshu",
      mediaType: "video",
      mediaMeta: {
        videoUrl: "https://cdn.example.com/xhs-video.mp4",
        needsTranscription: true,
      },
    });
    const pipeA = buildMockPipeline("qwen3_ok");
    const resA = await processMediaItem(itemA, db, {
      fetch: pipeA.mockFetch,
      exec: pipeA.mockExec,
      mediaTempDir: tempRoot,
      env: {},
    });
    assert.equal(resA.transcript.sourceType, "local_crisp_asr");
    assert.equal(resA.transcript.engine, "qwen3");
    assert.equal(resA.transcript.model, "auto");
    assert.equal(resA.transcript.segments.length, 3);
    assert.deepEqual(
      resA.transcript.segments.map((s) => [s.startSec, s.endSec]),
      [
        [0, 23.8],
        [23.8, 49.6],
        [49.6, 78.5],
      ],
    );
    const qwenCalls = pipeA.invoked.filter((c) => c.command === "crispasr");
    assert.equal(qwenCalls.length, 3);
    assert.deepEqual(qwenCalls[0].args.slice(0, 5), [
      "--backend",
      "qwen3",
      "-m",
      "auto",
      "-f",
    ]);
    assert.equal(qwenCalls[0].shell, false);
    assert.equal(qwenCalls[0].timeoutMs, 300_000);

    // Case B: L2 Qwen3 fails -> automatically falls back to Whisper on the same crispasr binary
    const itemB = createTestItem(db, {
      title: "Qwen3 失败自动回退 Whisper 测试",
      channel: "xiaoyuzhou",
      mediaType: "podcast",
      mediaMeta: { audioUrl: "https://cdn.example.com/xhs-video.mp4" },
    });
    const pipeB = buildMockPipeline("qwen3_fail_whisper_ok");
    const resB = await processMediaItem(itemB, db, {
      fetch: pipeB.mockFetch,
      exec: pipeB.mockExec,
      mediaTempDir: tempRoot,
      env: { PFEED_CRISPASR_BIN: "/usr/local/bin/crispasr" },
    });
    assert.equal(resB.transcript.sourceType, "local_whisper_cpp");
    assert.equal(resB.transcript.engine, "whisper");
    assert.equal(resB.transcript.model, "auto");
    assert.equal(resB.transcript.segments.length, 3);
    assert.ok(resB.transcript.warnings.some((w) => w.includes("qwen3")));
    const whisperCalls = pipeB.invoked.filter(
      (c) =>
        c.command === "/usr/local/bin/crispasr" &&
        c.args.includes("--backend") &&
        c.args.includes("whisper"),
    );
    assert.equal(whisperCalls.length, 3);
    assert.deepEqual(whisperCalls[0].args.slice(0, 5), [
      "--backend",
      "whisper",
      "-m",
      "auto",
      "-f",
    ]);

    // Case C: Both local engines fail + L3 disabled by default -> fails cleanly without calling cloud
    const itemC = createTestItem(db, {
      title: "L3 默认关闭测试",
      mediaType: "podcast",
      mediaMeta: { audioUrl: "https://cdn.example.com/xhs-video.mp4" },
    });
    const pipeC = buildMockPipeline("both_local_fail");
    await assert.rejects(
      () =>
        processMediaItem(itemC, db, {
          fetch: pipeC.mockFetch,
          exec: pipeC.mockExec,
          mediaTempDir: tempRoot,
          env: {},
        }),
      (err: unknown) => err instanceof MediaTranscriptionError,
    );

    // Case D: Both local engines fail + L3 explicitly configured -> falls back to OpenAI-compatible Cloud ASR
    const pipeD = buildMockPipeline("both_local_fail");
    const resD = await processMediaItem(itemC, db, {
      fetch: pipeD.mockFetch,
      exec: pipeD.mockExec,
      mediaTempDir: tempRoot,
      env: {
        PFEED_CLOUD_ASR_API_KEY: "test-cloud-key",
        PFEED_CLOUD_ASR_BASE_URL: "https://asr.example.com/v1",
      },
    });
    assert.equal(resD.transcript.sourceType, "cloud_asr");
    assert.equal(resD.record.source_type, "cloud_asr");
    assert.ok(resD.transcript.segments.some((s) => s.text.includes("云端兜底识别文本")));

    // Direct PFEED_ASR_ENGINE=whisper skips qwen3 completely
    const itemE = createTestItem(db, {
      title: "强制 Whisper 引擎测试",
      mediaType: "podcast",
      mediaMeta: { audioUrl: "https://cdn.example.com/xhs-video.mp4" },
    });
    const pipeE = buildMockPipeline("qwen3_fail_whisper_ok");
    const resE = await processMediaItem(itemE, db, {
      fetch: pipeE.mockFetch,
      exec: pipeE.mockExec,
      mediaTempDir: tempRoot,
      env: {
        PFEED_ASR_ENGINE: "whisper",
        PFEED_ASR_MODEL: "custom-whisper.bin",
      },
    });
    assert.equal(resE.transcript.sourceType, "local_whisper_cpp");
    assert.equal(resE.transcript.model, "custom-whisper.bin");
    const qwenAttempted = pipeE.invoked.some((c) => c.args.includes("qwen3"));
    assert.equal(qwenAttempted, false);
  } finally {
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("withTempMediaDir enforces 0700 permissions, safe path containment, and cleans up on success, error, and AbortSignal", async () => {
  assert.equal(MEDIA_TEMP_BASE_DIR, join(tmpdir(), "pfeed-media"));
  assert.equal(sanitizeTaskId("../../etc/passwd?token=1"), "etc_passwd_token_1");
  assert.equal(sanitizeTaskId("   "), "task");

  const tempRoot = await mkdtemp(join(tmpdir(), "pfeed-media-cleanup-"));
  try {
    // 1. Success path: dir has 0700 inside tempRoot and is deleted on return
    let successDir = "";
    const val = await withTempMediaDir(
      "item/../../safe-1",
      async (dir) => {
        successDir = dir;
        assert.ok(dir.startsWith(resolve(tempRoot)));
        const mode = statSync(dir).mode & 0o777;
        assert.equal(mode, 0o700);
        await writeFile(join(dir, "audio.wav"), "temp-audio-bytes");
        assert.equal(existsSync(join(dir, "audio.wav")), true);
        return "ok";
      },
      { baseDir: tempRoot },
    );
    assert.equal(val, "ok");
    assert.equal(existsSync(successDir), false);

    // 2. Thrown error path: dir is still removed immediately
    let errorDir = "";
    await assert.rejects(
      () =>
        withTempMediaDir(
          "error-task",
          async (dir) => {
            errorDir = dir;
            await writeFile(join(dir, "video.mp4"), "partial-video");
            throw new Error("ASR crashed mid-flight");
          },
          { baseDir: tempRoot },
        ),
      /ASR crashed mid-flight/,
    );
    assert.equal(existsSync(errorDir), false);

    // 3. AbortSignal cancellation mid-flight: dir is removed immediately
    let abortedDir = "";
    const ac = new AbortController();
    await assert.rejects(
      () =>
        withTempMediaDir(
          "abort-task",
          async (dir) => {
            abortedDir = dir;
            await writeFile(join(dir, "chunk_0000.wav"), "secret-audio");
            setTimeout(() => ac.abort(new Error("user cancelled")), 20);
            await new Promise((r) => setTimeout(r, 2000));
            return "never";
          },
          { baseDir: tempRoot, signal: ac.signal },
        ),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.equal(existsSync(abortedDir), false);

    // 4. Already-aborted signal creates nothing
    const preAborted = new AbortController();
    preAborted.abort();
    let createdOnPreAbort = false;
    await assert.rejects(
      () =>
        withTempMediaDir(
          "pre-abort",
          async () => "never",
          {
            baseDir: tempRoot,
            signal: preAborted.signal,
            onCreated: () => {
              createdOnPreAbort = true;
            },
          },
        ),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.equal(createdOnPreAbort, false);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("generateTranscriptGuide validates LLM JSON strictly and falls back deterministically without LLM", async () => {
  const sampleTranscript = {
    durationSec: 240,
    language: "zh",
    segments: [
      {
        startSec: 0,
        endSec: 25,
        text: "大家好，欢迎来到今天的播客节目，我们聊聊本地 Agent 的架构选择。",
      },
      {
        startSec: 25,
        endSec: 85,
        text: "核心结论是：不要把用户 Cookie 和音频传到中心服务器，因为隐私和成本都会失控。",
      },
      {
        startSec: 85,
        endSec: 160,
        text: "第二步是音频预处理，先用 ffmpeg 抽成 16kHz 单声道 WAV，再靠静音检测切出 20 到 30 秒片段。",
      },
      {
        startSec: 160,
        endSec: 240,
        text: "最后建议默认使用 CrispASR 跑 Qwen3-ASR 0.6B，异常时自动回退到 Whisper 模型。",
      },
    ],
  };

  // 1. Valid LLM JSON wrapped in prose and markdown code fence
  const llmGuide = await generateTranscriptGuide(sampleTranscript, {
    title: "本地音视频转写架构",
    llmCompleter: async () =>
      [
        "以下是导读结果：",
        "```json",
        JSON.stringify({
          oneLiner: "本地优先架构用静音切分和 CrispASR 实现低成本、零隐私泄露的播客转写。",
          timeline: [
            { timeSec: "01:25", title: "音频预处理", summary: "转为 16kHz 单声道并静音切片。" },
            { timeSec: 0, title: "核心原则", summary: "凭据和音频全程留在本机。" },
          ],
          keyTakeaways: [
            "音频本地临时处理、用完即删",
            "音频本地临时处理、用完即删",
            "静音切分提供稳定段级时间戳",
          ],
          listenFirst: [
            { startSec: 25, endSec: 85, reason: "直接给出架构核心原则与取舍" },
          ],
        }),
        "```",
      ].join("\n"),
  });
  assert.equal(
    llmGuide.oneLiner,
    "本地优先架构用静音切分和 CrispASR 实现低成本、零隐私泄露的播客转写。",
  );
  // Sorted ascending by timeSec and MM:SS normalized to 85
  assert.deepEqual(
    llmGuide.timeline.map((t) => t.timeSec),
    [0, 85],
  );
  // Deduplicated keyTakeaways
  assert.equal(llmGuide.keyTakeaways.length, 2);
  assert.deepEqual(llmGuide.listenFirst, [
    { startSec: 25, endSec: 85, reason: "直接给出架构核心原则与取舍" },
  ]);

  // 2. Invalid/malformed LLM response falls back cleanly to heuristic guide
  const fallbackFromBadJson = await generateTranscriptGuide(sampleTranscript, {
    title: "本地音视频转写架构",
    llmCompleter: async () => '{"oneLiner": "", "timeline": []}',
  });
  assert.ok(fallbackFromBadJson.oneLiner.includes("本地音视频转写架构"));
  assert.ok(fallbackFromBadJson.timeline.length >= 2);
  assert.ok(fallbackFromBadJson.keyTakeaways.length >= 2);
  assert.ok(fallbackFromBadJson.listenFirst.length >= 1);

  // 3. Throwing LLM completer falls back cleanly
  const fallbackFromThrow = await generateTranscriptGuide(sampleTranscript, {
    title: "本地音视频转写架构",
    llmCompleter: async () => {
      throw new Error("local CLI unavailable");
    },
  });
  assert.deepEqual(fallbackFromThrow, fallbackFromBadJson);

  // 4. Deterministic heuristic without LLM
  const heuristicA = buildHeuristicGuide(sampleTranscript, { title: "本地音视频转写架构" });
  const heuristicB = buildHeuristicGuide(sampleTranscript, { title: "本地音视频转写架构" });
  assert.deepEqual(heuristicA, heuristicB);
  assert.equal(validateTranscriptGuide(heuristicA, 240) !== null, true);
  // Validator rejects broken structures
  assert.equal(validateTranscriptGuide({ oneLiner: "ok" }), null);
  assert.equal(
    validateTranscriptGuide({
      oneLiner: "ok",
      timeline: [{ timeSec: 0, title: "t", summary: "s" }],
      keyTakeaways: ["k"],
      listenFirst: [{ startSec: 50, endSec: 10, reason: "inverted" }],
    }),
    null,
  );
});

test("item_transcripts DB persistence is 1:1 compatible with Runner sanitizer and Cloud Sync allowlist", async () => {
  const db = new FeedDB(":memory:");
  const tempRoot = await mkdtemp(join(tmpdir(), "pfeed-media-sanitizer-"));
  try {
    const item = createTestItem(db, {
      title: "播客联调兼容校验",
      channel: "xiaoyuzhou",
      mediaType: "podcast",
      mediaMeta: {
        audioUrl: "https://cdn.example.com/ep99.mp3",
        transcriptUrl: "https://cdn.example.com/ep99.json",
        transcriptType: "application/json",
        durationSeconds: 20,
      },
    });

    await processMediaItem(item, db, {
      mediaTempDir: tempRoot,
      fetch: async () =>
        new Response(loadFixture("sample-podcast2.json"), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    const dbRow = readItemTranscript(db, item.id);
    assert.ok(dbRow);
    assert.equal(dbRow.item_id, item.id);
    assert.equal(dbRow.source_type, "official");
    assert.equal(dbRow.duration_sec, 20);

    // Segments in DB use snake_case (`start_sec`, `end_sec`) required by sanitizer.ts
    const rawSegments = JSON.parse(dbRow.segments_json) as Array<Record<string, unknown>>;
    assert.ok(rawSegments.length > 0);
    assert.equal(typeof rawSegments[0].start_sec, "number");
    assert.equal(typeof rawSegments[0].end_sec, "number");
    assert.equal(typeof rawSegments[0].text, "string");
    assert.equal(deserializeSegmentsFromDb(dbRow.segments_json).length, rawSegments.length);

    // Serialize through Runner sanitizer & assert zero privacy/allowlist violations
    const readyPayload = serializeReadyResultForCloud({
      queueId: "que_media_1",
      itemId: "itm_media_1",
      runnerId: "mac-test",
      leaseToken: "lse_1",
      item,
      skillId: "xiaoyuzhou",
      transcript: dbRow,
    });
    const violations = validateCloudResultPayload(
      readyPayload as unknown as Record<string, unknown>,
    );
    assert.deepEqual(violations, []);
    assert.equal(readyPayload.transcript?.sourceType, "official");
    assert.equal(readyPayload.transcript?.durationSec, 20);
    assert.equal(readyPayload.transcript?.segments?.length, rawSegments.length);
    assert.equal(readyPayload.transcript?.segments?.[0].start_sec, 0);
    assert.ok((readyPayload.transcript?.segments?.[0].end_sec ?? 0) > 0);
    assert.ok(
      typeof readyPayload.transcript?.guide?.oneLiner === "string" &&
        (readyPayload.transcript.guide.oneLiner as string).length > 0,
    );
  } finally {
    db.close();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("defaultCommandExecutor enforces shell:false and cancels running child via AbortSignal", async () => {
  // Shell metacharacters must be passed literally, never interpreted by a shell.
  const literalArg = "$(echo SHELL_INJECTED)";
  const res = await defaultCommandExecutor(process.execPath, [
    "-e",
    "process.stdout.write(process.argv[1])",
    literalArg,
  ]);
  assert.equal(res.exitCode, 0);
  assert.equal(res.shell, false);
  assert.equal(res.stdout, literalArg);

  // AbortSignal terminates a long-running child promptly
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 40);
  await assert.rejects(
    () =>
      defaultCommandExecutor(
        process.execPath,
        ["-e", "setTimeout(() => {}, 10000)"],
        { signal: ac.signal },
      ),
    (err: unknown) => err instanceof Error && err.name === "AbortError",
  );
  // Sanity check exported provider class instantiation
  assert.equal(new LocalCrispAsrProvider().sourceType, "local_crisp_asr");
});
