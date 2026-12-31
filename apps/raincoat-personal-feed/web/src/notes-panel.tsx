import React, { useEffect, useRef, useState } from "react";
import type { FeedApiClient, ItemNoteItem } from "./api";
import { relative } from "./workflows";

export function NotesPanel({
  client,
  itemId,
  initialNotes,
  incomingQuote,
  onClearIncomingQuote,
  onNotesChanged,
}: {
  client: FeedApiClient;
  itemId: string;
  initialNotes: ItemNoteItem[];
  incomingQuote: string;
  onClearIncomingQuote: () => void;
  onNotesChanged?: (notes: ItemNoteItem[]) => void;
}) {
  const [notes, setNotes] = useState<ItemNoteItem[]>(initialNotes);
  const [quote, setQuote] = useState("");
  const [body, setBody] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editQuote, setEditQuote] = useState("");
  const [editBody, setEditBody] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  const sectionRef = useRef<HTMLElement>(null);
  const bodyInputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setNotes(initialNotes);
    setEditingId(null);
    setError("");
  }, [itemId, initialNotes]);

  useEffect(() => {
    if (!incomingQuote) return;
    setQuote(incomingQuote);
    onClearIncomingQuote();
    sectionRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    setTimeout(() => bodyInputRef.current?.focus(), 120);
  }, [incomingQuote, onClearIncomingQuote]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!body.trim()) return;
    setSaving(true);
    setError("");
    try {
      const created = await client.createNote(itemId, {
        body_markdown: body.trim(),
        quote_excerpt: quote.trim(),
      });
      const next = [created, ...notes];
      setNotes(next);
      onNotesChanged?.(next);
      setBody("");
      setQuote("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const startEdit = (note: ItemNoteItem) => {
    setEditingId(note.id);
    setEditQuote(note.quote_excerpt);
    setEditBody(note.body_markdown);
    setError("");
  };

  const handleUpdate = async (noteId: string) => {
    if (!editBody.trim()) return;
    setBusyId(noteId);
    setError("");
    try {
      const updated = await client.updateNote(itemId, noteId, {
        body_markdown: editBody.trim(),
        quote_excerpt: editQuote.trim(),
      });
      const next = notes.map((n) => (n.id === noteId ? updated : n));
      setNotes(next);
      onNotesChanged?.(next);
      setEditingId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (noteId: string) => {
    if (!confirm("确定删除这条观点卡片？")) return;
    setBusyId(noteId);
    setError("");
    try {
      await client.deleteNote(itemId, noteId);
      const next = notes.filter((n) => n.id !== noteId);
      setNotes(next);
      onNotesChanged?.(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section
      className="notes-panel"
      aria-label="内容观点卡片"
      ref={sectionRef}
    >
      <div className="notes-header">
        <div>
          <h3>我的观点卡片</h3>
          <p className="muted">
            内容级纯文字笔记，支持追加多条并引用一段原文摘录
            {client.dataPlane === "browser_local"
              ? "（保存在当前浏览器本地，刷新不丢）。"
              : client.dataPlane === "local_server"
                ? "（持久化保存于本机）。"
                : "（跨端同步）。"}
          </p>
        </div>
        <span className="notes-count">{notes.length} 条</span>
      </div>

      <form className="note-composer" onSubmit={(e) => void handleCreate(e)}>
        <div className="note-quote-field">
          <div className="note-quote-head">
            <label htmlFor="note-quote-input">引用原文摘录（选填）</label>
            {quote && (
              <button
                type="button"
                className="note-clear-btn"
                onClick={() => setQuote("")}
              >
                清除摘录
              </button>
            )}
          </div>
          <textarea
            id="note-quote-input"
            rows={2}
            placeholder="可在正文选中一段文字后点击「引用到观点」，或手动粘贴原文摘录…"
            value={quote}
            onChange={(e) => setQuote(e.target.value)}
            disabled={saving}
          />
        </div>
        <label className="note-body-label" htmlFor="note-body-input">
          写下你的思考与判断
        </label>
        <textarea
          ref={bodyInputRef}
          id="note-body-input"
          rows={3}
          required
          placeholder="这条内容启发了什么？与你当前关心的问题有什么联系？"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          disabled={saving}
        />
        <div className="note-composer-actions">
          <span className="muted">支持随时追加多条观点</span>
          <button
            type="submit"
            className="primary"
            disabled={saving || !body.trim()}
          >
            {saving ? "保存中…" : "保存观点"}
          </button>
        </div>
      </form>

      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}

      {notes.length === 0 ? (
        <p className="notes-empty">
          还没有记录观点。选中正文中触动你的句子，随时写下第一条卡片。
        </p>
      ) : (
        <div className="notes-list">
          {notes.map((note) => (
            <article className="note-card" key={note.id}>
              {editingId === note.id ? (
                <div className="note-edit-form">
                  <textarea
                    rows={2}
                    placeholder="引用原文摘录（选填）"
                    value={editQuote}
                    onChange={(e) => setEditQuote(e.target.value)}
                    disabled={busyId === note.id}
                  />
                  <textarea
                    rows={3}
                    value={editBody}
                    onChange={(e) => setEditBody(e.target.value)}
                    disabled={busyId === note.id}
                  />
                  <div className="note-card-actions">
                    <button
                      type="button"
                      className="primary"
                      disabled={busyId === note.id || !editBody.trim()}
                      onClick={() => void handleUpdate(note.id)}
                    >
                      {busyId === note.id ? "保存中…" : "保存修改"}
                    </button>
                    <button
                      type="button"
                      disabled={busyId === note.id}
                      onClick={() => setEditingId(null)}
                    >
                      取消
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  {note.quote_excerpt && (
                    <blockquote className="note-quote-box">
                      {note.quote_excerpt}
                    </blockquote>
                  )}
                  <p className="note-body-text">{note.body_markdown}</p>
                  <footer className="note-card-footer">
                    <time dateTime={note.updated_at || note.created_at}>
                      {relative(note.updated_at || note.created_at)}
                    </time>
                    <div className="note-card-actions">
                      <button
                        type="button"
                        disabled={busyId === note.id}
                        onClick={() => startEdit(note)}
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        className="danger-link"
                        disabled={busyId === note.id}
                        onClick={() => void handleDelete(note.id)}
                      >
                        删除
                      </button>
                    </div>
                  </footer>
                </>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
