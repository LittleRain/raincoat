import type { FailureCode, IngestStatus, MediaType, Tier } from "../types.js";

export interface SyncClientOptions {
  syncUrl: string;
  token: string;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

export interface RunnerHeartbeatRequest {
  runnerId: string;
  deviceName?: string;
  appVersion?: string;
  capabilities?: string[];
  status?: "online" | "offline" | string;
}

export interface RunnerHeartbeatRecord {
  runner_id: string;
  user_id: string;
  device_name: string;
  app_version: string;
  capabilities: string[];
  status: string;
  last_seen_at: string;
  updated_at: string;
}

export interface RunnerStatusSummary {
  runnerOnline: boolean;
  lastSeenAt: string | null;
  thresholdSeconds: number;
  runners: Array<RunnerHeartbeatRecord & { online: boolean }>;
}

export interface RunnerHeartbeatResponse extends RunnerStatusSummary {
  ok: true;
  heartbeat: RunnerHeartbeatRecord;
}

export interface RunnerLeaseRequest {
  runnerId: string;
  limit?: number;
  leaseSeconds?: number;
}

export interface SyncQueueTask {
  queueId: string;
  itemId: string;
  userId?: string;
  rawShareText: string;
  extractedUrl: string | null;
  detectedChannel: string;
  topicId: string;
  status: IngestStatus;
  failureCode?: FailureCode | null;
  failureMessage?: string | null;
  retryCount: number;
  leaseOwner: string | null;
  leaseToken: string | null;
  leaseUntil: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RunnerLeaseResponse {
  ok: true;
  leasedAt: string;
  leaseUntil: string;
  tasks: SyncQueueTask[];
}

export interface CloudMediaMeta {
  durationSec?: number;
  audioUrl?: string;
  videoUrl?: string;
  coverUrl?: string;
  episodeTitle?: string;
  podcastTitle?: string;
  hasTranscript?: boolean;
  mimeType?: string;
  width?: number;
  height?: number;
  tags?: string[];
}

export interface CloudItemPayload {
  title?: string;
  author?: string;
  publishedAt?: string;
  canonicalUrl?: string;
  channel?: string;
  bodyMarkdown?: string;
  summaryOneLiner?: string;
  keyPoints?: string[];
  mediaType?: MediaType;
  mediaUrls?: string[];
  mediaMeta?: CloudMediaMeta;
  sourceLang?: string;
  score?: number;
  scoreTier?: Tier;
  scoreReason?: string;
  guide?: Record<string, unknown>;
}

export interface CloudTranslationPayload {
  targetLang?: string;
  summaryZh?: string;
  glossary?: unknown[];
  paragraphs?: Array<{ idx: number; orig: string; trans: string }>;
  status?: string;
}

export interface CloudTranscriptPayload {
  sourceType?: string;
  language?: string;
  durationSec?: number;
  segments?: Array<{
    start_sec: number;
    end_sec: number;
    text: string;
    speaker?: string;
  }>;
  guide?: Record<string, unknown>;
}

export interface RunnerProcessingResultPayload {
  queueId: string;
  itemId?: string;
  runnerId: string;
  leaseToken?: string;
  status: "processing";
  extendLeaseSeconds?: number;
}

export interface RunnerReadyResultPayload {
  queueId: string;
  itemId?: string;
  runnerId: string;
  leaseToken?: string;
  status: "ready";
  item: CloudItemPayload;
  translation?: CloudTranslationPayload;
  transcript?: CloudTranscriptPayload;
}

export interface RunnerFailureResultPayload {
  queueId: string;
  itemId?: string;
  runnerId: string;
  leaseToken?: string;
  status: "needs_local_action" | "failed";
  failureCode: FailureCode;
  failureMessage: string;
  item?: Pick<CloudItemPayload, "title" | "channel">;
}

export type RunnerResultPayload =
  | RunnerProcessingResultPayload
  | RunnerReadyResultPayload
  | RunnerFailureResultPayload;

export interface RunnerResultResponse {
  ok: true;
  queueId: string;
  itemId: string;
  status: IngestStatus;
  updatedAt: string;
}

export interface CloudPreferenceProfileData {
  focusTopics: string[];
  activeQuestions: string[];
  preferredSources: string[];
  avoidList: string[];
}

export interface CloudPreferenceProfileRecord {
  version: number;
  profile: CloudPreferenceProfileData;
  updated_at: string;
}

export interface CloudPreferencesResponse {
  ok: true;
  current: CloudPreferenceProfileRecord;
  history?: CloudPreferenceProfileRecord[];
}

export interface CloudPreferenceProposalRequest {
  baseVersion?: number;
  proposed: CloudPreferenceProfileData;
  diffSummary: string;
  evidence?: unknown[];
}

export interface CloudPreferenceProposalRecord {
  id: string;
  base_version: number;
  proposed: CloudPreferenceProfileData;
  diff_summary: string;
  evidence: unknown[];
  status: "pending" | "accepted" | "rejected" | "edited";
  resolved_profile_version: number | null;
  created_at: string;
  resolved_at: string | null;
}

export interface CloudPreferenceProposalResponse {
  ok: true;
  proposal: CloudPreferenceProposalRecord;
}

export class SyncClientError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "SyncClientError";
  }
}

export function normalizeSyncBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("syncUrl is required");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("syncUrl must be a valid http or https URL");
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("syncUrl must use http or https protocol");
  }
  parsed.username = "";
  parsed.password = "";
  parsed.hash = "";
  parsed.search = "";
  let pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname === "/v1" || pathname.endsWith("/v1")) {
    pathname = pathname.slice(0, -3).replace(/\/+$/, "");
  }
  return `${parsed.origin}${pathname}`;
}

function buildAbortSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!external) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([external, timeoutSignal]);
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (external.aborted) {
    controller.abort();
  } else {
    external.addEventListener("abort", onAbort, { once: true });
    timeoutSignal.addEventListener("abort", onAbort, { once: true });
  }
  return controller.signal;
}

export interface MacCompanionLoginResponse {
  ok: true;
  user: {
    id: string;
    username: string;
    handle: string;
    displayName: string;
    avatarUrl?: string;
    wechatBound?: boolean;
  };
  device: {
    id: string;
    deviceType: string;
    deviceName: string;
    createdAt: string;
  };
  credential: string;
}

export class SyncClient {
  public readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;

  static async loginMacCompanion(options: {
    syncUrl: string;
    username: string;
    password: string;
    deviceName?: string;
    timeoutMs?: number;
    fetch?: typeof globalThis.fetch;
  }): Promise<{ syncUrl: string } & MacCompanionLoginResponse> {
    const baseUrl = normalizeSyncBaseUrl(options.syncUrl);
    const fetchImpl = options.fetch ?? globalThis.fetch;
    const timeoutMs = options.timeoutMs ?? 15_000;
    const res = await fetchImpl(`${baseUrl}/v1/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Accept: "application/json",
      },
      body: JSON.stringify({
        username: options.username.trim(),
        password: options.password,
        deviceType: "mac_companion",
        deviceName: options.deviceName?.trim() || "Mac 本机同步",
      }),
      signal: buildAbortSignal(timeoutMs),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> | null = null;
    if (text.trim()) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
    }
    if (!res.ok || parsed?.ok === false) {
      throw new SyncClientError(
        res.status,
        typeof parsed?.code === "string" ? parsed.code : `HTTP_${res.status}`,
        typeof parsed?.error === "string"
          ? parsed.error
          : `账号登录失败（HTTP ${res.status}）`,
        parsed?.details,
      );
    }
    if (
      !parsed ||
      typeof parsed.credential !== "string" ||
      !parsed.credential.trim()
    ) {
      throw new SyncClientError(
        502,
        "INVALID_RESPONSE",
        "同步服务未返回有效的设备会话凭据",
      );
    }
    return {
      syncUrl: baseUrl,
      ...(parsed as unknown as MacCompanionLoginResponse),
    };
  }

  static async logoutSession(options: {
    syncUrl: string;
    credential: string;
    timeoutMs?: number;
    fetch?: typeof globalThis.fetch;
  }): Promise<void> {
    const baseUrl = normalizeSyncBaseUrl(options.syncUrl);
    const fetchImpl = options.fetch ?? globalThis.fetch;
    const timeoutMs = options.timeoutMs ?? 10_000;
    try {
      await fetchImpl(`${baseUrl}/v1/auth/logout`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.credential.trim()}`,
          Accept: "application/json",
        },
        signal: buildAbortSignal(timeoutMs),
      });
    } catch {
      /* Best-effort remote revocation */
    }
  }

  constructor(options: SyncClientOptions) {
    this.baseUrl = normalizeSyncBaseUrl(options.syncUrl);
    const token = options.token.trim();
    if (!token) {
      throw new Error("runner token is required");
    }
    this.token = token;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error("timeoutMs must be a positive number");
    }
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    const url = `${this.baseUrl}${normalizedPath}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/json",
    };
    let serializedBody: string | undefined;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json; charset=utf-8";
      serializedBody = JSON.stringify(body);
    }

    const res = await this.fetchImpl(url, {
      method,
      headers,
      body: serializedBody,
      signal: buildAbortSignal(this.timeoutMs, signal),
    });

    const text = await res.text();
    let parsed: Record<string, unknown> | null = null;
    if (text.trim()) {
      try {
        const json = JSON.parse(text);
        if (json && typeof json === "object" && !Array.isArray(json)) {
          parsed = json as Record<string, unknown>;
        }
      } catch {
        parsed = null;
      }
    }

    if (!res.ok || parsed?.ok === false) {
      const code =
        typeof parsed?.code === "string"
          ? parsed.code
          : `HTTP_${res.status}`;
      const message =
        typeof parsed?.error === "string"
          ? parsed.error
          : `Sync server request failed (${res.status})`;
      throw new SyncClientError(res.status, code, message, parsed?.details);
    }

    if (!parsed) {
      throw new SyncClientError(
        res.status,
        "INVALID_RESPONSE",
        "Sync server returned non-JSON response",
      );
    }

    return parsed as unknown as T;
  }

  async heartbeat(
    payload: RunnerHeartbeatRequest,
    signal?: AbortSignal,
  ): Promise<RunnerHeartbeatResponse> {
    return this.request<RunnerHeartbeatResponse>(
      "POST",
      "/v1/runner/heartbeat",
      payload,
      signal,
    );
  }

  async lease(
    payload: RunnerLeaseRequest,
    signal?: AbortSignal,
  ): Promise<RunnerLeaseResponse> {
    return this.request<RunnerLeaseResponse>(
      "POST",
      "/v1/runner/lease",
      payload,
      signal,
    );
  }

  async submitResult(
    payload: RunnerResultPayload,
    signal?: AbortSignal,
  ): Promise<RunnerResultResponse> {
    return this.request<RunnerResultResponse>(
      "POST",
      "/v1/runner/results",
      payload,
      signal,
    );
  }

  async getRunnerStatus(
    signal?: AbortSignal,
  ): Promise<RunnerStatusSummary & { ok: true }> {
    return this.request<RunnerStatusSummary & { ok: true }>(
      "GET",
      "/v1/runner/status",
      undefined,
      signal,
    );
  }

  async getPreferences(
    options: { history?: boolean; signal?: AbortSignal } = {},
  ): Promise<CloudPreferencesResponse> {
    const query = options.history ? "?history=1" : "";
    return this.request<CloudPreferencesResponse>(
      "GET",
      `/v1/preferences${query}`,
      undefined,
      options.signal,
    );
  }

  async postPreferenceProposal(
    proposal: CloudPreferenceProposalRequest,
    signal?: AbortSignal,
  ): Promise<CloudPreferenceProposalResponse> {
    return this.request<CloudPreferenceProposalResponse>(
      "POST",
      "/v1/preferences/proposals",
      proposal,
      signal,
    );
  }
}
