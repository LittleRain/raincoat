import { parseHTML } from "linkedom";
import { Readability } from "@mozilla/readability";
import { CollectorError, type RawItem } from "../types.js";
import { rawItem, isoDate, canonicalizeUrl } from "../collectors/normalize.js";
import {
  defaultRuntime,
  request,
  type Runtime,
} from "../collectors/runtime.js";
import { readWechatInBrowser } from "../collectors/browser.js";

const wechatVerification = /环境异常|访问过于频繁|请(?:先|完成|进行|通过|在).{0,32}验证|访问验证|安全验证|captcha/i;

export function htmlToMarkdown(html: string, base: string): string {
  const { document } = parseHTML(`<html><body>${html}</body></html>`);
  document
    .querySelectorAll("script,style,noscript,nav,footer,form")
    .forEach((n) => n.remove());
  for (const img of document.querySelectorAll("img")) {
    const src = img.getAttribute("data-src") || img.getAttribute("src");
    if (!src?.trim()) { img.remove(); continue; }
    try {
      img.replaceWith(
        `![${img.getAttribute("alt") ?? ""}](${new URL(src, base).href})`,
      );
    } catch {
      img.remove();
    }
  }
  for (const a of document.querySelectorAll("a[href]")) {
    try {
      a.replaceWith(
        `[${a.textContent}](${new URL(a.getAttribute("href")!, base).href})`,
      );
    } catch {}
  }
  for (const n of document.querySelectorAll("br")) n.replaceWith("\n");
  for (const n of document.querySelectorAll("h1,h2,h3,h4,h5,h6"))
    n.textContent = `\n${"#".repeat(Number(n.tagName[1]))} ${n.textContent}\n`;
  for (const n of document.querySelectorAll("li"))
    n.textContent = `\n- ${n.textContent}`;
  for (const n of document.querySelectorAll("pre"))
    n.textContent = `\n\`\`\`\n${n.textContent}\n\`\`\`\n`;
  for (const n of document.querySelectorAll(
    "p,div,section,article,blockquote,ul,ol,pre",
  ))
    n.append("\n\n");
  return (document.body.textContent ?? "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
export function extractArticle(html: string, url: string): RawItem {
  const { document } = parseHTML(html);
  const wechat = new URL(url).hostname === "mp.weixin.qq.com";
  const media = (root: Element | Document) =>
    [...root.querySelectorAll("img")]
      .map((n) => n.getAttribute("data-src") || n.getAttribute("src"))
      .filter((s): s is string => !!s)
      .flatMap((s) => {
        try {
          return [new URL(s, url).href];
        } catch {
          return [];
        }
      });
  if (wechat) {
    const content = document.querySelector("#js_content");
    const body = content ? htmlToMarkdown(content.innerHTML, url) : "";
    const pageText = document.body?.textContent || document.documentElement?.textContent || "";
    if (!body && /访问过于频繁|请求过于频繁/.test(pageText))
      throw new CollectorError("rate_limited", "公众号页面提示访问过于频繁");
    if (wechatVerification.test(document.title) ||
        document.querySelector("#js_verify, #captcha, #js_captcha") ||
        (!body && wechatVerification.test(pageText)))
      throw new CollectorError("auth_expired", "公众号页面需要人工验证");
    if (!body)
      throw new CollectorError("schema_broken", "公众号页面没有可收录的正文");
    const timestamp = html.match(
      /(?:var\s+)?(?:ct|create_time)\s*[=:]\s*["']?(\d{10})/i,
    )?.[1];
    const date =
      document.querySelector("#publish_time")?.textContent?.trim() ?? timestamp;
    return rawItem({
      canonical_url: url,
      title:
        document.querySelector("#activity-name")?.textContent?.trim() ??
        document.title,
      author: document.querySelector("#js_name")?.textContent?.trim() ?? null,
      published_at: timestamp ? isoDate(Number(timestamp)) : isoDate(date),
      body_markdown: body,
      media_urls: media(content as unknown as Element),
    });
  }
  // Readability expects a DOM with documentURI; linkedom supports the required tree APIs.
  Object.defineProperty(document, "documentURI", {
    value: url,
    configurable: true,
  });
  const article = new Readability(document as unknown as Document, {
    charThreshold: 80,
  }).parse();
  const content = article?.content;
  if (!content || !article?.textContent?.trim())
    throw new CollectorError(
      "schema_broken",
      "Page contained no readable article body",
    );
  return rawItem({
    canonical_url: url,
    title: article.title ?? "",
    author: article.byline ?? null,
    published_at: isoDate(article.publishedTime),
    body_markdown: htmlToMarkdown(content, url),
    summary_one_liner: article.excerpt ?? "",
    media_urls: media(parseHTML(content).document as unknown as Document),
  });
}
export async function fetchArticle(
  url: string,
  runtime: Runtime = defaultRuntime,
  options: { wechatBrowser?: boolean } = {},
): Promise<RawItem> {
  try {
    const response = await request(runtime, url);
    if (new URL(url).hostname === "mp.weixin.qq.com" && response.url &&
        new URL(response.url).hostname !== "mp.weixin.qq.com")
      throw new CollectorError("schema_broken", "公众号链接未打开微信文章页面");
    return extractArticle(await response.text(), url);
  } catch (error) {
    if (new URL(url).hostname !== "mp.weixin.qq.com") throw error;
    if (options.wechatBrowser && error instanceof CollectorError && error.status === "rate_limited")
      throw new CollectorError("rate_limited", "微信暂时限流，请稍后重新收录。");
    try {
      const text = await (
        await request(runtime, `https://r.jina.ai/${canonicalizeUrl(url)}`)
      ).text();
      const body = text.split(/^Markdown Content:\s*/m)[1];
      const title = text.match(/^Title:[ \t]*(.*)$/m)?.[1] ?? "";
      if (title.trim() && body?.trim() && !wechatVerification.test(title) &&
          !wechatVerification.test(body.trim().slice(0, 240)) &&
          !/^Warning:.*(?:captcha|blocked|HTTP (?:401|403|429))/im.test(text))
        return rawItem({
          canonical_url: url,
          title,
          body_markdown: body.trim(),
        });
    } catch {
      /* Continue to explicitly configured local hook. */
    }
    let failure = error;
    if (process.env.PFEED_WECHAT_COMMAND) {
      try {
        const value = JSON.parse(
          await runtime.command(process.env.PFEED_WECHAT_COMMAND, [
            JSON.stringify({ url, action: "extract" }),
          ]),
        );
        if (typeof value?.body_markdown === "string" && value.body_markdown.trim())
          return rawItem({ ...value, canonical_url: url });
      } catch (hookError) {
        if (!options.wechatBrowser) throw hookError;
        failure = hookError;
      }
    }
    if (options.wechatBrowser) {
      try {
        return extractArticle(await readWechatInBrowser(runtime, url), url);
      } catch (browserError) {
        if (browserError instanceof CollectorError && ["auth_expired", "rate_limited"].includes(browserError.status))
          failure = browserError;
        else if (!(failure instanceof CollectorError && failure.status === "auth_expired"))
          failure = browserError;
      }
    }
    if (runtime.allowBuck !== false && process.env.PFEED_ENABLE_BUCK === "true") {
      const { runBuck } = await import("../collectors/adapters.js");
      const rows = await runBuck(`Extract this WeChat URL: ${url}`, runtime);
      if (rows[0]?.body_markdown) return rows[0];
    }
    if (!options.wechatBrowser) throw failure;
    if (failure instanceof CollectorError && failure.status === "auth_expired")
      throw new CollectorError("auth_expired", "微信要求人工验证。请在运行 Feed 的电脑上，用 ego-browser 或已配置的 Chrome 打开原链接，完成验证后重新收录。");
    if (failure instanceof CollectorError && failure.status === "rate_limited")
      throw new CollectorError("rate_limited", "微信暂时限流，请稍后重新收录。");
    if (!(failure instanceof CollectorError) || failure.status === "upstream_error")
      throw new CollectorError("upstream_error", "直连未能取到公众号正文，本机浏览器也未能完成读取。请确认运行 Feed 的电脑上已启动 ego-browser，或已启用 Chrome 远程调试。");
    throw new CollectorError("schema_broken", "未能取到公众号正文。请确认原链接在电脑浏览器中能正常打开，再复制完整链接重新收录。");
  }
}
