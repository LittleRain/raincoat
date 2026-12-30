import { spawn } from "node:child_process";
import { CollectorError } from "../types.js";
import type { CdpTransport } from "./browser.js";
export interface CommandOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  cwd?: string;
  includeStderr?: boolean;
}
export interface Runtime {
  allowBuck?: boolean;
  cdpTransport?: (url: string) => Promise<CdpTransport>;
  fetch: typeof fetch;
  command: (
    file: string,
    args: string[],
    options?: CommandOptions,
  ) => Promise<string>;
}
export const defaultRuntime: Runtime = {
  fetch: globalThis.fetch,
  command: async (file, args, options = {}) => {
    try {
      return await new Promise<string>((resolve, reject) => {
        const child = spawn(file, args, {
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
          cwd: options.cwd,
          detached: process.platform !== "win32",
        });
        let stdout = "",
          stderr = "",
          failure: Error | undefined;
        const kill = () => {
          failure ??= new Error("命令超时或已取消");
          try {
            if (process.platform !== "win32" && child.pid)
              process.kill(-child.pid, "SIGKILL");
            else child.kill("SIGKILL");
          } catch {
            /* already exited */
          }
        };
        const timer = setTimeout(kill, options.timeoutMs ?? 45000);
        const consume = (chunk: Buffer, stream: "stdout" | "stderr") => {
          if (stream === "stdout") stdout += chunk;
          else stderr += chunk;
          if (
            Buffer.byteLength(stdout) + Buffer.byteLength(stderr) >
            8 * 1024 * 1024
          ) {
            failure = new Error("命令输出超过 8 MiB");
            kill();
          }
        };
        child.stdout.on("data", (c: Buffer) => consume(c, "stdout"));
        child.stderr.on("data", (c: Buffer) => consume(c, "stderr"));
        options.signal?.addEventListener("abort", kill, { once: true });
        if (options.signal?.aborted) kill();
        child.on("error", (e) => {
          failure = e;
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", kill);
          if (failure) reject(failure);
          else if (code !== 0)
            reject(new Error(`${file} 退出 ${code}: ${stderr} ${stdout}`));
          else resolve(options.includeStderr ? stderr + "\n" + stdout : stdout);
        });
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/429|rate.?limit|限流|请求过于频繁/i.test(msg))
        throw new CollectorError(
          "rate_limited",
          `${file}: 上游限流，请稍后重试`,
        );
      if (
        /login|log.?in|auth|unauthorized|cookie|登录|expired|captcha|人机验证|验证码|滑块/i.test(
          msg,
        )
      )
        throw new CollectorError(
          "auth_expired",
          `${file}: 登录已失效，请重新登录。${msg.slice(0, 500)}`,
        );
      throw new CollectorError(
        "upstream_error",
        `${file}: ${msg.slice(0, 500)}`,
      );
    }
  },
};

export async function request(
  runtime: Runtime,
  url: string,
  init: RequestInit = {},
) {
  let response: Response;
  try {
    response = await runtime.fetch(url, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(15000),
      headers: {
        "User-Agent": "raincoat-personal-feed/0.1 (personal research feed)",
        ...init.headers,
      },
    });
  } catch (e) {
    throw new CollectorError("upstream_error", `Request failed: ${String(e)}`);
  }
  if (response.status === 429)
    throw new CollectorError(
      "rate_limited",
      "Upstream returned 429; reduce frequency and retry later",
    );
  if ([401, 403].includes(response.status))
    throw new CollectorError(
      "auth_expired",
      `Upstream ${response.status}; 登录或访问授权失效，请重新登录对应后端`,
    );
  if (!response.ok && response.status !== 304)
    throw new CollectorError("upstream_error", `HTTP ${response.status}`);
  return response;
}
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new CollectorError(
      /login|log.?in|logged.?in|auth_required|unauthorized|登录|登陆|captcha|人机验证|验证码|滑块/i.test(
        text,
      )
        ? "auth_expired"
        : "schema_broken",
      "Expected structured JSON output; backend may require login",
    );
  }
}
export function classify(error: unknown) {
  return error instanceof CollectorError
    ? error
    : new CollectorError(
        "upstream_error",
        error instanceof Error ? error.message : String(error),
      );
}
