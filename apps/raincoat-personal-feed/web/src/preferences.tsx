import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  EMPTY_PREFERENCE_PROFILE,
  type FeedApiClient,
  type PreferenceProfileData,
  type PreferenceProposalItem,
  type PreferencesSnapshot,
} from "./api";
import { relative } from "./workflows";

export type PreferenceCategoryKey = keyof PreferenceProfileData;

export const PREFERENCE_CATEGORIES: Array<{
  key: PreferenceCategoryKey;
  title: string;
  description: string;
  placeholder: string;
}> = [
  {
    key: "focusTopics",
    title: "关注主题",
    description: "长期跟踪的领域、方向或技术议题。",
    placeholder: "例如：Local-first AI、Agent 工程、分布式系统",
  },
  {
    key: "activeQuestions",
    title: "当前关心的问题",
    description: "近期正在琢磨或寻找答案的具体问题。",
    placeholder: "例如：如何在 Mac 本地低成本做高质量中文播客转写？",
  },
  {
    key: "preferredSources",
    title: "偏好信源",
    description: "你信任的作者、播客节目、公众号或社区渠道。",
    placeholder: "例如：xiaoyuzhou、x_twitter、某位长期跟踪的作者",
  },
  {
    key: "avoidList",
    title: "明确不想看的内容",
    description: "希望自动降权或过滤的噪音类型与题材。",
    placeholder: "例如：标题党营销号、无源码纯情绪吐槽",
  },
];

export interface CategoryDiff {
  key: PreferenceCategoryKey;
  title: string;
  added: string[];
  removed: string[];
}

export function diffPreferenceProfiles(
  current: PreferenceProfileData,
  proposed: PreferenceProfileData,
): CategoryDiff[] {
  return PREFERENCE_CATEGORIES.map(({ key, title }) => {
    const curSet = new Set((current[key] ?? []).map((v) => v.trim()).filter(Boolean));
    const propSet = new Set((proposed[key] ?? []).map((v) => v.trim()).filter(Boolean));
    const added = [...propSet].filter((v) => !curSet.has(v));
    const removed = [...curSet].filter((v) => !propSet.has(v));
    return { key, title, added, removed };
  }).filter((d) => d.added.length > 0 || d.removed.length > 0);
}

function formatEvidenceItem(ev: unknown): string {
  if (typeof ev === "string") return ev;
  if (ev && typeof ev === "object") {
    const rec = ev as Record<string, unknown>;
    const parts = [
      rec.signal ?? rec.type,
      rec.title ?? rec.itemTitle,
      rec.reason ?? rec.note ?? rec.summary ?? rec.detail,
    ]
      .filter((v) => typeof v === "string" && v.trim())
      .map((v) => String(v).trim());
    if (parts.length) return parts.join(" · ");
    try {
      return JSON.stringify(rec);
    } catch {
      return String(ev);
    }
  }
  return String(ev ?? "");
}

function CategoryEditor({
  profile,
  disabled,
  onChange,
}: {
  profile: PreferenceProfileData;
  disabled: boolean;
  onChange: (next: PreferenceProfileData) => void;
}) {
  const [drafts, setDrafts] = useState<Record<PreferenceCategoryKey, string>>({
    focusTopics: "",
    activeQuestions: "",
    preferredSources: "",
    avoidList: "",
  });

  const addItem = (key: PreferenceCategoryKey) => {
    const value = drafts[key].trim();
    if (!value) return;
    const existing = profile[key] ?? [];
    if (!existing.includes(value)) {
      onChange({
        ...profile,
        [key]: [...existing, value],
      });
    }
    setDrafts((prev) => ({ ...prev, [key]: "" }));
  };

  const removeItem = (key: PreferenceCategoryKey, index: number) => {
    onChange({
      ...profile,
      [key]: (profile[key] ?? []).filter((_, idx) => idx !== index),
    });
  };

  return (
    <div className="pref-grid">
      {PREFERENCE_CATEGORIES.map((cat) => {
        const items = profile[cat.key] ?? [];
        return (
          <section className="pref-card" key={cat.key}>
            <div className="pref-card-head">
              <h3>{cat.title}</h3>
              <span className="muted">{items.length} 项</span>
            </div>
            <p className="muted">{cat.description}</p>
            <div className="pref-tags">
              {items.length === 0 ? (
                <span className="pref-empty-tag">暂未填写</span>
              ) : (
                items.map((entry, idx) => (
                  <span className="pref-tag" key={`${entry}-${idx}`}>
                    <span>{entry}</span>
                    <button
                      type="button"
                      disabled={disabled}
                      aria-label={`移除 ${entry}`}
                      onClick={() => removeItem(cat.key, idx)}
                    >
                      ×
                    </button>
                  </span>
                ))
              )}
            </div>
            <div className="pref-add-row">
              <input
                type="text"
                disabled={disabled}
                placeholder={cat.placeholder}
                value={drafts[cat.key]}
                onChange={(e) =>
                  setDrafts((prev) => ({ ...prev, [cat.key]: e.target.value }))
                }
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addItem(cat.key);
                  }
                }}
              />
              <button
                type="button"
                disabled={disabled || !drafts[cat.key].trim()}
                onClick={() => addItem(cat.key)}
              >
                添加
              </button>
            </div>
          </section>
        );
      })}
    </div>
  );
}

export function PreferencesView({
  client,
  onOpenSettings,
  onPendingCountChange,
}: {
  client: FeedApiClient;
  onOpenSettings: () => void;
  onPendingCountChange?: (count: number) => void;
}) {
  const [snapshot, setSnapshot] = useState<PreferencesSnapshot | null>(null);
  const [draft, setDraft] = useState<PreferenceProfileData>(EMPTY_PREFERENCE_PROFILE);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null);
  const [editingProposalId, setEditingProposalId] = useState<string | null>(null);
  const [editedProposalProfile, setEditedProposalProfile] =
    useState<PreferenceProfileData>(EMPTY_PREFERENCE_PROFILE);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const data = await client.getPreferences();
      setSnapshot(data);
      setDraft(data.current.profile);
      const pending = data.proposals.filter((p) => p.status === "pending").length;
      onPendingCountChange?.(pending);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client, onPendingCountChange]);

  useEffect(() => {
    void load();
  }, [load]);

  const dirty = useMemo(() => {
    if (!snapshot) return false;
    return JSON.stringify(draft) !== JSON.stringify(snapshot.current.profile);
  }, [draft, snapshot]);

  const pendingProposals = useMemo(
    () => (snapshot?.proposals ?? []).filter((p) => p.status === "pending"),
    [snapshot],
  );

  const resolvedProposals = useMemo(
    () => (snapshot?.proposals ?? []).filter((p) => p.status !== "pending"),
    [snapshot],
  );

  const handleSaveProfile = async () => {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const updated = await client.savePreferences(draft);
      setSnapshot((prev) =>
        prev
          ? {
              ...prev,
              current: updated,
              history: [updated, ...prev.history],
            }
          : prev,
      );
      setDraft(updated.profile);
      setNotice(`偏好档案已保存（版本 v${updated.version}）`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleResolve = async (
    proposal: PreferenceProposalItem,
    action: "accept" | "edit" | "reject",
    editedProfile?: PreferenceProfileData,
  ) => {
    setBusyProposalId(proposal.id);
    setError("");
    setNotice("");
    try {
      const res = await client.resolveProposal(proposal.id, {
        action,
        ...(action === "edit" ? { editedProfile } : {}),
      });
      setEditingProposalId(null);
      setNotice(
        action === "reject"
          ? "已驳回该条偏好更新提议。"
          : `已应用提议并更新至版本 v${res.profile.version}。`,
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyProposalId(null);
    }
  };

  return (
    <div className="preferences-page">
      <section className="channel-heading">
        <div className="edition">
          STRUCTURED TASTE PROFILE <span>可读可改的兴趣档案</span>
        </div>
        <h1>你的偏好档案。</h1>
        <p>
          维护关注主题、当前关心的问题、偏好信源与明确不想看的内容；本机
          Agent 也会根据你的收藏、观点与跳过行为提出带依据的更新提议。
        </p>
      </section>

      {error && (
        <div role="alert" className="error">
          <span>{error}</span>
          <button type="button" onClick={() => void load()}>
            重试
          </button>
        </div>
      )}

      {notice && (
        <p role="status" className="workflow-success">
          {notice}
        </p>
      )}

      {loading ? (
        <div className="empty" role="status">
          正在读取偏好档案…
        </div>
      ) : !snapshot?.supported ? (
        <div className="empty pref-local-empty">
          <h2>当前为纯本地模式，尚未连接云端偏好同步。</h2>
          <p>
            结构化偏好档案（关注主题 / 当前关心的问题 / 偏好信源 / 明确不想看）与
            Agent 提议更新通过 Sync Server 在多端同步。切换至「云端同步模式」并填入
            Sync Server URL 与 Client Token 后即可在此管理与审批。
          </p>
          <div className="pref-empty-actions">
            <button
              type="button"
              className="primary"
              onClick={onOpenSettings}
            >
              前往设置开启云端同步
            </button>
          </div>
        </div>
      ) : (
        <>
          {pendingProposals.length > 0 && (
            <section
              className="proposals-section"
              aria-label="Agent 待审批偏好更新提议"
            >
              <div className="section-subhead">
                <h2>待审批的 Agent 更新提议</h2>
                <span className="status-badge status-queued">
                  {pendingProposals.length} 条待确认
                </span>
              </div>
              <div className="proposals-list">
                {pendingProposals.map((proposal) => {
                  const diffs = diffPreferenceProfiles(
                    snapshot.current.profile,
                    proposal.proposed,
                  );
                  const isEditing = editingProposalId === proposal.id;
                  const isBusy = busyProposalId === proposal.id;
                  return (
                    <article className="proposal-card" key={proposal.id}>
                      <div className="proposal-head">
                        <div>
                          <span className="edition">AGENT PROPOSAL</span>
                          <h3>
                            {proposal.diff_summary || "建议微调当前偏好档案"}
                          </h3>
                        </div>
                        <span className="muted">
                          基于 v{proposal.base_version} ·{" "}
                          {relative(proposal.created_at)}
                        </span>
                      </div>

                      {diffs.length > 0 ? (
                        <div className="proposal-diff-list">
                          {diffs.map((diff) => (
                            <div className="proposal-diff-row" key={diff.key}>
                              <strong>{diff.title}</strong>
                              <div className="proposal-diff-chips">
                                {diff.added.map((val) => (
                                  <span className="diff-add" key={`+${val}`}>
                                    + {val}
                                  </span>
                                ))}
                                {diff.removed.map((val) => (
                                  <span className="diff-del" key={`-${val}`}>
                                    − {val}
                                  </span>
                                ))}
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <p className="muted">
                          提议内容与当前档案一致，无新增或删减差异。
                        </p>
                      )}

                      {proposal.evidence.length > 0 && (
                        <details className="proposal-evidence" open>
                          <summary>
                            变更依据（{proposal.evidence.length} 条）
                          </summary>
                          <ul>
                            {proposal.evidence.map((ev, idx) => (
                              <li key={idx}>{formatEvidenceItem(ev)}</li>
                            ))}
                          </ul>
                        </details>
                      )}

                      {isEditing && (
                        <div className="proposal-edit-box">
                          <p className="muted">
                            先按你的想法调整提议内容，再点击「确认并应用」。
                          </p>
                          <CategoryEditor
                            profile={editedProposalProfile}
                            disabled={isBusy}
                            onChange={setEditedProposalProfile}
                          />
                        </div>
                      )}

                      <footer className="proposal-actions">
                        {isEditing ? (
                          <>
                            <button
                              type="button"
                              className="primary"
                              disabled={isBusy}
                              onClick={() =>
                                void handleResolve(
                                  proposal,
                                  "edit",
                                  editedProposalProfile,
                                )
                              }
                            >
                              {isBusy ? "提交中…" : "确认并应用修改"}
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => setEditingProposalId(null)}
                            >
                              取消编辑
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="primary"
                              disabled={isBusy}
                              onClick={() =>
                                void handleResolve(proposal, "accept")
                              }
                            >
                              {isBusy ? "处理中…" : "接受提议"}
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => {
                                setEditingProposalId(proposal.id);
                                setEditedProposalProfile(proposal.proposed);
                              }}
                            >
                              编辑后接受
                            </button>
                            <button
                              type="button"
                              className="danger-link"
                              disabled={isBusy}
                              onClick={() =>
                                void handleResolve(proposal, "reject")
                              }
                            >
                              驳回
                            </button>
                          </>
                        )}
                      </footer>
                    </article>
                  );
                })}
              </div>
            </section>
          )}

          <section className="profile-editor-section" aria-label="当前偏好档案">
            <div className="section-subhead">
              <div>
                <h2>当前偏好档案</h2>
                <span className="muted">
                  版本 v{snapshot.current.version}
                  {snapshot.current.updated_at
                    ? ` · 最近更新于 ${relative(snapshot.current.updated_at)}`
                    : ""}
                </span>
              </div>
              <div className="pref-save-actions">
                {dirty && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => setDraft(snapshot.current.profile)}
                  >
                    还原更改
                  </button>
                )}
                <button
                  type="button"
                  className="primary"
                  disabled={saving || !dirty}
                  onClick={() => void handleSaveProfile()}
                >
                  {saving ? "保存中…" : dirty ? "保存偏好档案" : "已同步最新"}
                </button>
              </div>
            </div>

            <CategoryEditor
              profile={draft}
              disabled={saving}
              onChange={(next) => {
                setDraft(next);
                setNotice("");
              }}
            />
          </section>

          {(snapshot.history.length > 1 || resolvedProposals.length > 0) && (
            <details className="pref-history">
              <summary>
                历史记录与已处理提议（{snapshot.history.length} 个版本 /{" "}
                {resolvedProposals.length} 条提议）
              </summary>
              {resolvedProposals.length > 0 && (
                <div className="history-block">
                  <h4>已处理提议</h4>
                  <ul>
                    {resolvedProposals.slice(0, 10).map((p) => (
                      <li key={p.id}>
                        <strong>
                          {p.status === "accepted"
                            ? "已接受"
                            : p.status === "edited"
                              ? "编辑后接受"
                              : "已驳回"}
                        </strong>{" "}
                        · {p.diff_summary || "偏好更新提议"}{" "}
                        <span className="muted">
                          （{relative(p.resolved_at ?? p.created_at)}）
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {snapshot.history.length > 1 && (
                <div className="history-block">
                  <h4>档案版本快照</h4>
                  <ul>
                    {snapshot.history.slice(0, 10).map((ver) => (
                      <li key={ver.version}>
                        <strong>v{ver.version}</strong> · 主题{" "}
                        {ver.profile.focusTopics.length} / 问题{" "}
                        {ver.profile.activeQuestions.length} / 信源{" "}
                        {ver.profile.preferredSources.length} / 屏蔽{" "}
                        {ver.profile.avoidList.length}{" "}
                        <span className="muted">
                          （{relative(ver.updated_at)}）
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </details>
          )}
        </>
      )}
    </div>
  );
}
