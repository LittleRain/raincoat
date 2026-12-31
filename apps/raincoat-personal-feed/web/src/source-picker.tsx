import React, { useEffect, useState } from "react";
import type { workflowCatalog } from "../../src/workflow/compiler";
import type { Selection, Structured } from "../../src/workflow/structured";
import type { FetchMethod } from "../../src/types";
import type { Api } from "./workflows";

type Catalog = Awaited<ReturnType<typeof workflowCatalog>>;
export function SourcePicker({
  api,
  value,
  onChange,
  disabled,
}: {
  api: Api;
  value: Structured;
  onChange: (s: Structured) => void;
  disabled: boolean;
}) {
  const [catalog, setCatalog] = useState<Catalog>();
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    api<Catalog>("/workflows/catalog")
      .then((data) => {
        if (current) setCatalog(data);
      })
      .catch((e) => {
        if (current) setError(e.message);
      });
    return () => {
      current = false;
    };
  }, [api]);
  const schedule = value.schedule!;
  const times = schedule.times ?? [];
  const channels = value.channels ?? [];
  const setSchedule = (schedule: Structured["schedule"]) =>
    onChange({ ...value, schedule });
  const setTimes = (times: string[]) => setSchedule({ mode: "daily", times });
  function change(channel: Selection["channel"], selection?: Selection) {
    const next = channels.filter((c) => c.channel !== channel);
    if (selection) next.push(selection);
    onChange({ ...value, channels: next.length ? next : undefined });
  }
  return (
    <fieldset className="source-picker" disabled={disabled}>
      <legend>抓取时间</legend>
      <div className="picker-line">
        <select
          aria-label="抓取时间模式"
          value={schedule.mode}
          onChange={(e) =>
            setSchedule(
              e.target.value === "daily"
                ? { mode: "daily", times: ["08:00"] }
                : { mode: "interval", intervalMinutes: 360 },
            )
          }
        >
          <option value="daily">每天定时</option>
          <option value="interval">按间隔</option>
        </select>
        {schedule.mode === "daily" ? (
          <>
            {times.map((time, i) => (
              <span key={i}>
                <input
                  required
                  type="time"
                  aria-label={"本机时间 " + (i + 1)}
                  value={time}
                  onChange={(e) =>
                    setTimes(
                      times.map((t, n) => (n === i ? e.target.value : t)),
                    )
                  }
                />
                {times.length > 1 && (
                  <button
                    type="button"
                    aria-label={"删除时间 " + time}
                    onClick={() => setTimes(times.filter((_, n) => n !== i))}
                  >
                    ×
                  </button>
                )}
              </span>
            ))}
            {times.length < 3 && (
              <button
                type="button"
                onClick={() =>
                  setTimes([
                    ...times,
                    ["20:00", "12:00", "08:00"].find(
                      (t) => !times.includes(t),
                    )!,
                  ])
                }
              >
                ＋ 添加时间
              </button>
            )}
          </>
        ) : (
          <select
            aria-label="抓取间隔"
            value={schedule.intervalMinutes}
            onChange={(e) =>
              setSchedule({
                mode: "interval",
                intervalMinutes: Number(e.target.value),
              })
            }
          >
            {[2, 6, 12, 24].map((h) => (
              <option key={h} value={h * 60}>
                每 {h} 小时
              </option>
            ))}
          </select>
        )}
      </div>
      <h3>抓取渠道</h3>
      <p className="muted">
        可多选，每行一个目标。未勾选渠道时根据意图推荐。本机可用状态不代表账号已登录。
      </p>
      {error ? (
        <p className="error-text" role="alert">
          {error}
        </p>
      ) : !catalog ? (
        <p role="status">正在检测本机抓取方式…</p>
      ) : (
        <>
          {catalog.groups.map((group) => (
            <section key={group.id}>
              <h4>{group.label}</h4>
              {group.channels.map(
                ({
                  id,
                  label,
                  description,
                  placeholder,
                  methods,
                  defaultMethod,
                }) => {
                  const selected = channels.find((s) => s.channel === id);
                  const method = selected?.method ?? defaultMethod;
                  const ready = methods.find((m) => m.method === method)?.ready;
                  const ids = selected?.curatedIds ?? [];
                  return (
                    <div
                      className="source-choice"
                      data-selected={!!selected}
                      key={id}
                    >
                      <div className="picker-line">
                        <label>
                          <input
                            type="checkbox"
                            checked={!!selected}
                            onChange={(e) =>
                              change(
                                id,
                                e.target.checked
                                  ? { channel: id, method }
                                  : undefined,
                              )
                            }
                          />
                          <strong>{label}</strong>
                        </label>
                        <small className={ready ? "method-tag" : "muted"}>
                          {ready ? "可用" : "需检查"}
                        </small>
                        <select
                          aria-label={label + "抓取方式"}
                          value={method}
                          onChange={(e) =>
                            change(id, {
                              ...selected,
                              channel: id,
                              method: e.target.value as FetchMethod,
                            })
                          }
                        >
                          {methods.map((m) => (
                            <option key={m.method} value={m.method}>
                              {m.method.toUpperCase()} ·{" "}
                              {m.ready ? "可用" : "需检查"}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="muted">{description}</div>
                      {selected && (
                        <>
                          <textarea
                            rows={2}
                            aria-label={label + "目标"}
                            placeholder={placeholder}
                            value={selected.targets?.join("\n") ?? ""}
                            onChange={(e) =>
                              change(id, {
                                ...selected,
                                targets: e.target.value.split("\n"),
                              })
                            }
                          />
                          {catalog.curatedSources
                            .filter((s) => s.channel === id)
                            .map((s) => (
                              <label key={s.id}>
                                <input
                                  type="checkbox"
                                  checked={ids.includes(s.id)}
                                  onChange={(e) =>
                                    change(id, {
                                      ...selected,
                                      curatedIds: e.target.checked
                                        ? [...ids, s.id]
                                        : ids.filter((k) => k !== s.id),
                                    })
                                  }
                                />
                                {s.name} · {s.domains.join("、")}
                              </label>
                            ))}
                        </>
                      )}
                    </div>
                  );
                },
              )}
            </section>
          ))}
          {!catalog.curatedSources.length && (
            <p className="muted">
              当前未内置默认信源，可在 data/curated-sources.json 中按规范补充
            </p>
          )}
        </>
      )}
    </fieldset>
  );
}
