import type { Item } from "../types.js";
import { FeedDB } from "../db/index.js";
import { canonicalizeUrl, extractFirstHttpUrl } from "../collectors/normalize.js";
import { defaultRuntime, type Runtime } from "../collectors/runtime.js";
import { fetchArticle } from "./extract.js";
import { scoreItem } from "../scoring/index.js";
export async function ingestUrl(
  input: { url: string; topicId?: string; note?: string },
  db?: FeedDB,
  runtime: Runtime = defaultRuntime,
): Promise<{ status: "ok"; duplicate: boolean; item: Item; extractedUrl: string }> {
  if (!db) {
    const connection = new FeedDB();
    try {
      return await ingestUrl(input, connection, runtime);
    } finally {
      connection.close();
    }
  }
  const extracted = extractFirstHttpUrl(input.url);
  if (!extracted) throw new Error("未找到有效的 http 或 https 链接");
  const requestUrl = new URL(extracted);
  requestUrl.username = "";
  requestUrl.password = "";
  requestUrl.hash = "";
  const url = canonicalizeUrl(requestUrl.href),
    existing = db.byUrl(url);
  const topic = db.topic(input.topicId || existing?.topic_id || "manual");
  if (!topic) throw new Error("Unknown topicId");
  if (existing) {
    db.sql
      .prepare(
        "UPDATE items SET is_manual_ingest=1,is_read=0,score_tier='featured',is_dismissed=0,dismiss_reason=NULL,topic_id=?,updated_at=? WHERE id=?",
      )
      .run(topic.id, new Date().toISOString(), existing.id);
    if (input.note)
      db.addFeedback(topic.id, existing.id, "positive", "手动收录", input.note);
    return {
      status: "ok" as const,
      duplicate: true,
      item: db.item(existing.id)!,
      extractedUrl: requestUrl.href,
    };
  }
  const isWechat = new URL(url).hostname === "mp.weixin.qq.com";
  const raw = await fetchArticle(requestUrl.href, runtime, { wechatBrowser: isWechat });
  const score = await scoreItem(
    { ...raw, is_manual_ingest: 1 },
    topic,
    db.recentFeedback(topic.id),
    { fetch: runtime.fetch },
  );
  // A concurrent ingestion may already have stored this URL while we fetched/scored.
  const raced = db.byUrl(url);
  if (raced) return ingestUrl(input, db, runtime);
  const item = db.insertItem(
    raw,
    {
      topic_id: topic.id,
      channel:
        new URL(url).hostname === "mp.weixin.qq.com" ? "wechat" : "web_list",
      fetch_mode: "api",
      source_label: "手动收录",
      is_manual_ingest: 1,
    },
    score,
  );
  if (input.note)
    db.addFeedback(topic.id, item.id, "positive", "手动收录", input.note);
  return {
    status: "ok" as const,
    duplicate: false,
    item,
    extractedUrl: requestUrl.href,
  };
}
