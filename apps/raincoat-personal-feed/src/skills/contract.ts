import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { appRoot } from "../db/index.js";
import type { Runtime } from "../collectors/runtime.js";
import {
  CollectorError,
  type Channel,
  type FailureCode,
  type FetchJob,
  type FetchMethod,
  type FetchMode,
  type JobSpec,
  type MediaMeta,
  type MediaType,
  type RawItem,
  type ScanResult,
  type SkillId,
} from "../types.js";

export interface SkillManifest {
  id: SkillId;
  channel: Channel;
  name: string;
  version: string;
  minAppVersion: string;
  description: string;
  urlPatterns: string[];
  requiresAuth: boolean;
  capabilities: {
    ingestUrl: boolean;
    scanFeed: boolean;
    mediaTypes: MediaType[];
  };
  authHint: string;
}

export interface SkillContext {
  runtime: Runtime;
  rawShareText?: string;
  browserEngine?: "auto" | "ego" | "cdp";
  signal?: AbortSignal;
}

export interface SkillIngestResult {
  skillId: SkillId;
  channel: Channel;
  fetchMode: FetchMode;
  actualFetchMethod?: FetchMethod;
  item: RawItem;
  mediaType: MediaType;
  mediaMeta: MediaMeta;
  /** Local-only secrets/tokens (e.g. XHS xsec_token). Never synced to cloud or stored in canonical_url. */
  localMeta?: Record<string, unknown>;
}

export interface SkillHealth {
  ok: boolean;
  skillId: SkillId;
  status: "ready" | "degraded" | "unavailable";
  message: string;
  details?: Record<string, unknown>;
}

export interface ChannelSkill {
  readonly manifest: SkillManifest;
  matchUrl(url: string): boolean;
  normalizeUrl?(url: string): string;
  ingestUrl(url: string, ctx: SkillContext): Promise<SkillIngestResult>;
  scanFeed?(
    job: JobSpec & Partial<FetchJob>,
    ctx: SkillContext,
  ): Promise<ScanResult>;
  healthCheck?(ctx: SkillContext): Promise<SkillHealth>;
}

export function loadSkillManifest(
  moduleUrl: string,
  skillDirName: string,
): SkillManifest {
  const localPath = new URL("./manifest.json", moduleUrl);
  const path = existsSync(localPath)
    ? localPath
    : resolve(appRoot, "src/skills", skillDirName, "manifest.json");
  return JSON.parse(readFileSync(path, "utf8")) as SkillManifest;
}

export function sanitizeSecretText(text: string): string {
  return text
    .replace(
      /([?&](?:xsec_token|xsec_source|pass_ticket|token|auth_token|ct0|cookie|access_token|api_key)=)[^&\s"'<>]+/gi,
      "$1[redacted]",
    )
    .replace(
      /((?:authorization|cookie|x-pfeed-token)\s*[:=]\s*)(?:bearer\s+)?[^\s,;'"\n]+/gi,
      "$1[redacted]",
    )
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{16,})\b/g, "[redacted]");
}

export function detectSourceLang(text: string): string {
  const sample = text.slice(0, 2000);
  if (!sample.trim()) return "unknown";
  const cjk = (sample.match(/[\u4E00-\u9FFF]/g) ?? []).length;
  const kana = (sample.match(/[\u3040-\u30FF]/g) ?? []).length;
  const hangul = (sample.match(/[\uAC00-\uD7AF]/g) ?? []).length;
  const latin = (sample.match(/[A-Za-z]/g) ?? []).length;
  if (kana >= 8 && kana >= cjk * 0.15) return "ja";
  if (hangul >= 8) return "ko";
  if (cjk >= 12 && cjk * 2 >= latin) return "zh";
  if (latin >= 20) return "en";
  if (cjk > 0) return "zh";
  if (latin > 0) return "en";
  return "unknown";
}

export function parseDurationSeconds(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    // Some platforms (e.g. XHS video metadata) report milliseconds when > 10h in seconds.
    return value > 36000 ? Math.round(value / 1000) : Math.round(value);
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) ? Math.round(n) : undefined;
  }
  const parts = trimmed.split(":").map((part) => Number(part.trim()));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return undefined;
  if (parts.length === 3) return Math.round(parts[0] * 3600 + parts[1] * 60 + parts[2]);
  if (parts.length === 2) return Math.round(parts[0] * 60 + parts[1]);
  return undefined;
}

export function classifySkillError(
  error: unknown,
  skill?: ChannelSkill,
): { failureCode: FailureCode; failureMessage: string } {
  const skillName = skill?.manifest.name ?? "目标站点";
  const authHint =
    skill?.manifest.authHint ??
    "请回到 Mac 上使用 ego-browser 或已登录的 Chrome 打开原链接刷新登录态，完成后点击重试。";

  let failureCode: FailureCode = "upstream_error";
  let rawMessage =
    error instanceof Error ? error.message : String(error ?? "未知错误");

  if (error instanceof CollectorError) {
    failureCode = error.failureCode ?? error.status;
  } else if (/429|rate.?limit|限流|访问过于频繁|请求过于频繁/i.test(rawMessage)) {
    failureCode = "rate_limited";
  } else if (
    /login|auth|unauthorized|cookie|登录|验证码|滑块|安全验证|人机验证|captcha/i.test(
      rawMessage,
    )
  ) {
    failureCode = "auth_expired";
  }

  const safeDetail = sanitizeSecretText(rawMessage).slice(0, 260).trim();

  if (failureCode === "auth_expired") {
    return {
      failureCode,
      failureMessage: `${skillName}需要登录或人工验证。${authHint}`,
    };
  }
  if (failureCode === "rate_limited") {
    return {
      failureCode,
      failureMessage: `${skillName}暂时限流，已保留原始分享卡片，请稍后回到 Mac 点击重试。`,
    };
  }
  if (failureCode === "schema_broken") {
    return {
      failureCode,
      failureMessage: `${skillName}页面结构暂未解析成功，已保留原始分享卡片（${safeDetail || "未提取到正文"}）。请回到 Mac 用浏览器核对原链接后点击重试。`,
    };
  }
  if (failureCode === "media_missing") {
    return {
      failureCode,
      failureMessage: `${skillName}未找到可访问的音视频资源，已保留原始分享卡片，请稍后在 Mac 检查原链接后重试。`,
    };
  }
  if (failureCode === "unsupported") {
    return {
      failureCode,
      failureMessage: `${skillName}暂不支持该链接格式，已保留原始分享卡片。`,
    };
  }
  return {
    failureCode: "upstream_error",
    failureMessage: `${skillName}暂时无法抓取，已保留原始分享卡片（${safeDetail || "网络或本机工具不可用"}）。请回到 Mac 检查网络/登录态后点击重试。`,
  };
}
