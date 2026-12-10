// raincoat-kb-desk 浏览器半片：主页面 + 侧栏入口。手写 CJS，无构建步骤。
window.__ModuleLoader__.load({
  id: '@local/raincoat-kb-desk',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React
    const useRefLoose = React.useRef || ((initial) => ({ current: initial }))

    const API = '/kb-desk/api'
    const BUILD = '20261202-1410-kbdesk'
    const TABS = [
      { id: 'ingest', label: '摄入' },
      { id: 'health', label: '健康' },
      { id: 'learn', label: '学习' },
      { id: 'create', label: '创作' },
    ]

    // 重新打开面板要回到上次的位置：只存「看到哪」，不存业务状态。
    const STORE_TAB = 'kbd.panel.tab'
    const STORE_LEARN = 'kbd.learn.state'

    function readStore(key, fallback) {
      try {
        const raw = typeof window !== 'undefined' && window.localStorage ? window.localStorage.getItem(key) : null
        return raw ? JSON.parse(raw) : fallback
      } catch {
        return fallback
      }
    }

    function writeStore(key, value) {
      try {
        if (typeof window !== 'undefined' && window.localStorage) window.localStorage.setItem(key, JSON.stringify(value))
      } catch {
        // 隐私模式或配额满：恢复功能降级，不影响面板本身
      }
    }

    // 正文里的图片是一行 markdown；页面不直连原图，走插件代取（公众号图有防盗链）。
    const IMAGE_LINE = /^!\[([^\]]*)\]\((\S+?)\)$/

    function imageOf(line) {
      const hit = IMAGE_LINE.exec(String(line || '').trim())
      return hit ? { alt: hit[1], url: hit[2] } : null
    }

    function proxied(src, articleUrl) {
      return `${API}/learn/image?u=${encodeURIComponent(src)}${articleUrl ? `&r=${encodeURIComponent(articleUrl)}` : ''}`
    }

    // ───────────────────────── 基础工具 ─────────────────────────

    async function api(path, options = {}) {
      const res = await fetch(API + path, {
        method: options.method || 'GET',
        headers: options.body ? { 'content-type': 'application/json' } : undefined,
        body: options.body ? JSON.stringify(options.body) : undefined,
      })
      const text = await res.text()
      let payload = null
      try {
        payload = text ? JSON.parse(text) : null
      } catch {
        payload = { error: text.slice(0, 300) }
      }
      if (!res.ok) {
        const error = new Error(payload?.error || `请求失败（${res.status}）`)
        error.payload = payload
        error.status = res.status
        throw error
      }
      return payload
    }

    async function readSSE(res, onEvent) {
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let index = buffer.indexOf('\n\n')
        while (index >= 0) {
          const raw = buffer.slice(0, index)
          buffer = buffer.slice(index + 2)
          let event = 'message'
          let data = ''
          for (const line of raw.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim()
            else if (line.startsWith('data:')) data += line.slice(5).trim()
          }
          if (data) {
            try {
              onEvent(event, JSON.parse(data))
            } catch {
              // 单条事件解析失败就跳过，不中断整条流
            }
          }
          index = buffer.indexOf('\n\n')
        }
      }
    }

    async function streamPost(path, payload, onEvent, signal) {
      const res = await fetch(API + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
      })
      if (!res.ok || !res.body) {
        const text = await res.text().catch(() => '')
        let message = `请求失败（${res.status}）`
        try {
          message = JSON.parse(text)?.error || message
        } catch {
          // 保持默认提示
        }
        throw new Error(message)
      }
      await readSSE(res, onEvent)
    }

    function ago(ms) {
      if (!ms) return '—'
      const diff = Date.now() - ms
      if (diff < 60_000) return '刚刚'
      if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
      if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
      const days = Math.floor(diff / 86_400_000)
      return days < 30 ? `${days} 天前` : new Date(ms).toLocaleDateString('zh-CN')
    }

    function duration(ms) {
      if (!ms || ms < 0) return '—'
      if (ms < 1000) return '<1s'
      if (ms < 60_000) return `${Math.round(ms / 1000)}s`
      const minutes = Math.floor(ms / 60_000)
      return minutes < 60 ? `${minutes}m${Math.round((ms % 60_000) / 1000)}s` : `${Math.floor(minutes / 60)}h${minutes % 60}m`
    }

    async function copyText(text) {
      try {
        await navigator.clipboard.writeText(text)
        return true
      } catch {
        return false
      }
    }

    // ───────────────────────── 小部件 ─────────────────────────

    function Btn({ children, onClick, kind = 'ghost', disabled, title, size }) {
      return h('button', {
        type: 'button',
        className: `kbd-btn kbd-btn-${kind}${size === 'sm' ? ' kbd-btn-sm' : ''}`,
        onClick,
        disabled: Boolean(disabled),
        title,
      }, children)
    }

    function Pill({ children, tone = 'idle', onClick, active, title }) {
      return h(onClick ? 'button' : 'span', {
        className: `kbd-pill kbd-pill-${tone}${active ? ' is-active' : ''}`,
        onClick,
        title,
        type: onClick ? 'button' : undefined,
      }, children)
    }

    function Card({ title, value, hint, tone }) {
      return h('div', { className: `kbd-card${tone ? ` kbd-card-${tone}` : ''}` }, [
        h('div', { className: 'kbd-card-label', key: 'l' }, title),
        h('div', { className: 'kbd-card-value', key: 'v' }, value),
        hint ? h('div', { className: 'kbd-card-hint', key: 'h' }, hint) : null,
      ])
    }

    function Empty({ children }) {
      return h('div', { className: 'kbd-empty' }, children)
    }

    // 提示条默认按错误展示：只有明确命中成功文案、且没带失败字样才算成功。
    function noticeKind(text, okPattern) {
      if (!text) return 'error'
      if (/没成功|失败|出错|不可用|拒绝|超时/.test(text)) return 'error'
      return okPattern.test(text) ? 'ok' : 'error'
    }

    function Notice({ kind = 'error', children, onClose }) {
      if (!children) return null
      return h('div', { className: `kbd-notice kbd-notice-${kind}` }, [
        h('span', { key: 't' }, children),
        onClose ? h('button', { key: 'x', type: 'button', className: 'kbd-notice-x', onClick: onClose }, '×') : null,
      ])
    }

    function Spinner({ label = '加载中' }) {
      return h('div', { className: 'kbd-loading' }, [h('span', { className: 'kbd-dot', key: 'd' }), label])
    }

    const LEVEL_META = {
      red: { label: '必须处理', tone: 'error' },
      yellow: { label: '待处理', tone: 'warn' },
      blue: { label: '建议关注', tone: 'idle' },
    }
    const CATEGORY_LABEL = {
      inbox: 'Inbox 待整理',
      frontmatter: 'frontmatter',
      links: '连接度',
      'open-questions': '待确认',
      contradiction: '矛盾',
      threads: 'Open Threads',
      stale: '长期未更新',
      log: '操作日志',
      pipeline: '摄入链路',
    }
    const TRIAGE_META = {
      queued: { label: '排队中', tone: 'idle' },
      running: { label: '整理中', tone: 'warn' },
      proposal: { label: '待确认', tone: 'warn' },
      applied: { label: '已写入', tone: 'ok' },
      failed: { label: '失败', tone: 'error' },
    }
    const STATUS_META = {
      queued: { label: '排队中', tone: 'warn' },
      claimed: { label: '处理中', tone: 'warn' },
      done: { label: '已完成', tone: 'success' },
      failed: { label: '失败', tone: 'error' },
    }

    // ───────────────────────── 摄入 ─────────────────────────

    function IngestTab({ boot, refreshBoot }) {
      const [stats, setStats] = useState(null)
      const [status, setStatus] = useState('queued')
      const [jobs, setJobs] = useState([])
      const [selected, setSelected] = useState(null)
      const [run, setRun] = useState(null)
      const [inbox, setInbox] = useState([])
      const [url, setUrl] = useState('')
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState(null)
      const [preview, setPreview] = useState(null)
      const [triageJobs, setTriageJobs] = useState([])
      const [openJobId, setOpenJobId] = useState(null)
      const [openJob, setOpenJob] = useState(null)
      const [diagnoseJob, setDiagnoseJob] = useState(null)
      const [mechanism, setMechanism] = useState(false)
      const [retrying, setRetrying] = useState(false)
      const [retryNote, setRetryNote] = useState(null)
      const [localRows, setLocalRows] = useState([])
      const [applyingAll, setApplyingAll] = useState(false)
      const [confirmAll, setConfirmAll] = useState(false)
      const alive = useRefLoose(true)

      const loadTriage = useCallback(async () => {
        try {
          const payload = await api('/triage/jobs')
          if (alive.current) setTriageJobs(payload.jobs || [])
          return payload.jobs || []
        } catch {
          return []
        }
      }, [])

      const enqueueTriage = useCallback(async (docs) => {
        const paths = docs.map((doc) => ({ path: doc.path, title: doc.title }))
        if (!paths.length) return
        try {
          const payload = await api('/triage/enqueue', { method: 'POST', body: { paths } })
          if (!alive.current) return
          const skipped = payload.skipped || []
          if (!payload.jobs.length && skipped.length) {
            setNotice(skipped[0].reason || '这些任务已经失败太多次，先停下等人看')
          } else if (skipped.length) {
            setNotice(`已经排上 ${payload.jobs.length} 条；${skipped.length} 条失败次数到上限，先停下等人看`)
          } else {
            setNotice(`已经排上 ${payload.jobs.length} 条，模型在后台跑，可以先去别的页`)
          }
          await loadTriage()
        } catch (error) {
          if (alive.current) setNotice(error.message)
        }
      }, [loadTriage])

      const load = useCallback(async (nextStatus = status) => {
        try {
          const [statsPayload, jobsPayload, localPayload] = await Promise.all([
            api('/ingest/stats'),
            // 服务端按创建时间升序返回并从最早的开始截断，所以多要一些再在前端取最新的
            api(`/ingest/jobs?status=${nextStatus}&limit=120`),
            // 远端队列里没有的摄入（agent 直接落盘 / 手工整理）只存在于 vault，单独列出来
            api('/ingest/local?days=30&limit=20').catch(() => ({ rows: [] })),
          ])
          if (!alive.current) return null
          setStats(statsPayload.stats)
          // 队列按时间倒序：最近的在最前面
          const nextJobs = [...(jobsPayload.jobs || [])]
            .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
            .slice(0, 40)
          setJobs(nextJobs)
          setLocalRows(localPayload?.rows || [])
          return nextJobs
        } catch (error) {
          if (alive.current) setNotice(error.message)
          return null
        }
      }, [status])

      const loadInbox = useCallback(async () => {
        try {
          const payload = await api('/vault/inbox')
          if (alive.current) setInbox(payload.docs || [])
        } catch {
          // Inbox 读不到不影响任务列表
        }
      }, [])

      useEffect(() => {
        alive.current = true
        load(status)
        loadInbox()
        loadTriage()
        const timer = setInterval(() => load(status), 15_000)
        const triageTimer = setInterval(loadTriage, 4_000)
        return () => {
          alive.current = false
          clearInterval(timer)
          clearInterval(triageTimer)
        }
      }, [load, loadInbox, loadTriage, status])

      useEffect(() => {
        if (!openJobId) {
          setOpenJob(null)
          return
        }
        let cancelled = false
        const tick = async () => {
          try {
            const job = await api(`/triage/job?id=${encodeURIComponent(openJobId)}`)
            if (!cancelled) setOpenJob(job)
          } catch (error) {
            if (!cancelled) setOpenJob({ id: openJobId, error: error.message, status: 'failed' })
          }
        }
        tick()
        const timer = setInterval(() => {
          tick().then(() => {})
        }, 3_000)
        return () => {
          cancelled = true
          clearInterval(timer)
        }
      }, [openJobId])

      useEffect(() => {
        if (!selected) {
          setRun(null)
          return
        }
        let cancelled = false
        api(`/ingest/run?jobId=${encodeURIComponent(selected.id)}`)
          .then((payload) => {
            if (!cancelled) setRun(payload.stages || [])
          })
          .catch(() => {
            if (!cancelled) setRun([])
          })
        return () => {
          cancelled = true
        }
      }, [selected])

      async function submit() {
        const target = url.trim()
        if (!target) return
        setBusy(true)
        try {
          const result = await api('/ingest/submit', { method: 'POST', body: { url: target } })
          setUrl('')
          setNotice(result?.duplicate ? '这条链接已经在队列里了（去重命中）' : `已提交：${result?.job_id || 'ok'}`)
          setStatus('queued')
          await load('queued')
          refreshBoot?.()
        } catch (error) {
          setNotice(error.message)
        } finally {
          setBusy(false)
        }
      }

      async function openDoc(path) {
        setPreview({ path, loading: true })
        try {
          const doc = await api(`/vault/doc?path=${encodeURIComponent(path)}`)
          setPreview({ ...doc, loading: false })
        } catch (error) {
          setPreview({ path, loading: false, error: error.message })
        }
      }

      const localJob = selected ? triageJobs.find((item) => item.path === selected.vaultPath) : null
      // 远端 history 里很多记录没有 vault_path（worker 日志回填丢了），本地也没走插件整理；
      // 只要 vault 里有同 URL 的 raw，就按「已落盘」显示，别让它看起来只停在 Inbox。
      const localRecord = selected?.local || null
      const stages = (() => {
        if (!selected) return []
        const rows = (Array.isArray(run) ? run : []).map((stage) => ({
          stage: stage.stage,
          status: stage.status,
          at: stage.at,
          note: stage.note,
          meta: `${stage.actor || 'worker'}${stage.durationSec ? ` · ${duration(stage.durationSec * 1000)}` : ''}`,
        }))
        if (!rows.length) {
          rows.push({ stage: '入队', status: 'ok', at: selected.createdAt, note: '客户端提交后进队列' })
          if (selected.claimedAt) rows.push({ stage: 'worker 领取', status: 'ok', at: selected.claimedAt, note: `worker ${selected.worker || 'mac-mini'}` })
          if (selected.finishedAt) rows.push({ stage: '写入 Inbox', status: selected.status === 'failed' ? 'failed' : 'ok', at: selected.finishedAt, note: selected.vaultPath || selected.error || '' })
          if (selected.status === 'queued') rows.push({ stage: '等待领取', status: 'running', at: Date.now(), note: 'worker 每 60 秒轮询一次' })
        }
        if (localJob) {
          const label = TRIAGE_META[localJob.status]?.label || localJob.status
          rows.push({
            stage: '本地整理',
            status: localJob.status === 'failed' ? 'failed' : localJob.status === 'applied' ? 'ok' : 'running',
            at: localJob.startedAt || localJob.createdAt,
            note: localJob.status === 'applied' ? `${label}：raw + 摘要 + 概念页` : label,
            meta: localJob.status === 'applied' ? '插件' : '插件',
          })
        } else if (localRecord?.raw) {
          rows.push({
            stage: '写入本地',
            status: 'ok',
            at: null,
            note: localRecord.summary ? `${localRecord.raw} · ${localRecord.summary}` : localRecord.raw,
            meta: 'vault',
          })
        }
        return rows
      })()
      /**
       * 失败框的说明分三档：已重新提交（历史记录换成新任务）、历史归档（远端队列已经
       * 清理掉，只能重新摄入）、普通失败（队列里还能重排）。
       */
      const failText = (() => {
        if (!selected) return ''
        if (selected.resubmitted) {
          const when = selected.resubmitted.at ? ago(selected.resubmitted.at) : ''
          const target = selected.resubmitted.jobId
            ? `新任务 ${selected.resubmitted.jobId}`
            : '队列里已有的那条（去重命中）'
          return `${when ? `已于 ${when} ` : '已'}重新提交为${target}；这条历史失败记录不用再处理。${selected.error ? ` 原错误：${selected.error}` : ''}`
        }
        if (selected.archived) {
          return `${selected.error || '远端没留错误文本'} 这条来自历史归档：远端队列已经把它清理掉了，没法原地重排；点「重新摄入」会按原链接新建一条任务。`
        }
        return selected.error || '点「排查原因」，把本机 vault、阶段记录和源站一起对一遍。'
      })()
      const automation = boot?.automation || {}
      const watcher = boot?.triage?.watcher || {}
      const pendingProposals = triageJobs.filter((job) => job.status === 'proposal')
      // 行的读法：状态 → 动作 → 唯一真实选择（写入方式）→ 上一轮干了什么。
      const writeHint = automation.autoApply === false
        ? pendingProposals.length ? `${pendingProposals.length} 条提案等你确认` : '提案会停在待确认'
        : '模型出完提案直接落盘'
      const automationHint = (() => {
        if (automation.autoIngest === false) return '新文件会留在 Inbox，同步与推送照常'
        if (watcher.ticking) return '正在跑一轮…'
        if (watcher.lastError) return `上轮出错：${watcher.lastError}`
        if (!watcher.lastRunAt) return '等第一轮…'
        const report = watcher.lastReport || {}
        const bits = []
        if (report.pulled) bits.push(`拉取 ${report.pulled}`)
        if (report.enqueued) bits.push(`整理 ${report.enqueued}`)
        if (report.applied) bits.push(`写入 ${report.applied}`)
        if (report.pushed) bits.push('已推送')
        return `上次 ${ago(watcher.lastRunAt)}${bits.length ? `：${bits.join('，')}` : '：没有新内容'}`
      })()
      const saveAutomation = async (patch) => {
        try {
          await api('/settings', { method: 'POST', body: patch })
          refreshBoot?.()
        } catch (error) {
          setNotice(error.message)
        }
      }

      /**
       * 「先给我确认」模式下提案会排队等人。「全部写入」是两步：
       * 第一次点只把按钮变成确认态，再点一次才真写，避免误触批量落盘。
       */
      const applyAll = async () => {
        const pending = triageJobs.filter((job) => job.status === 'proposal')
        if (!pending.length || applyingAll) return
        if (!confirmAll) {
          setConfirmAll(true)
          return
        }
        setConfirmAll(false)
        setApplyingAll(true)
        try {
          const failed = []
          for (const job of pending) {
            try {
              await api('/triage/apply', { method: 'POST', body: { id: job.id } })
            } catch (error) {
              failed.push(error.message)
            }
          }
          const ok = pending.length - failed.length
          if (!ok) {
            setNotice(`一条都没写成功：${failed[0] || '未知原因'}`)
          } else {
            const commit = await api('/triage/commit', { method: 'POST', body: { message: `kb: 批量写入 ${ok} 条提案` } })
            setNotice(failed.length
              ? `已写入 ${ok} 条，${failed.length} 条没成功：${failed[0]}`
              : commit.ok ? `已写入 ${ok} 条并推送` : `已写入 ${ok} 条，推送没成功：${commit.message || '未知原因'}`)
          }
          await Promise.all([loadTriage(), loadInbox()])
          refreshBoot?.()
        } catch (error) {
          setNotice(error.message)
        } finally {
          setApplyingAll(false)
        }
      }

      /**
       * 重试失败任务。不传 ids 时由宿主把远端当前所有 failed 重新排队，
       * 不受前端只加载了最近 40 条的限制；逐条重试，部分失败如实报出来。
       *
       * 历史归档里的失败记录已经不在远端队列，重排接口会拒绝，宿主会改成按原链接
       * 重新提交；结果里把这两类分开说，并在点了按钮的位置也留一条说明——提示条在
       * 面板顶部，滚到下面点「重试」时很容易看不见。
       */
      const retryFailed = async (ids) => {
        if (retrying) return
        setRetrying(true)
        setRetryNote(null)
        try {
          const hints = ids
            ? jobs.filter((job) => ids.includes(job.id)).map((job) => ({ id: job.id, url: job.url, title: job.title }))
            : []
          const payload = await api('/ingest/retry', { method: 'POST', body: ids ? { ids, jobs: hints } : {} })
          const ok = payload.retried?.length || 0
          const subs = payload.resubmitted || []
          const bad = payload.failed || []
          const bits = []
          if (!payload.total) {
            bits.push('远端队列里没有失败任务；历史归档里的记录只能逐条重新摄入')
          } else {
            if (ok) bits.push(`已重新排队 ${ok} 条，worker 一分钟内会来领`)
            if (subs.length) bits.push(`${subs.length} 条历史记录已按原链接重新提交`)
            if (bad.length) bits.push(`${bad.length} 条没成功：${bad[0].error}`)
          }
          const text = bits.join('；')
          setNotice(text)
          setRetryNote({ text, tone: bad.length ? 'error' : 'ok' })
          const refreshed = await load('failed')
          // 单条重试后把刷新到的那条留在右侧：归档记录重新提交完还会留在失败列表里
          // （带「已重新提交」），用户能直接在原地看到结果，而不是以为点了没反应。
          if (ids?.length === 1) {
            setSelected((refreshed || []).find((job) => job.id === ids[0]) || null)
          } else if (!bad.length) {
            setSelected(null)
          }
          loadInbox()
          refreshBoot?.()
        } catch (error) {
          setNotice(error.message)
          setRetryNote({ text: error.message, tone: 'error' })
        } finally {
          setRetrying(false)
        }
      }

      const statCards = [
        { title: '排队中', value: stats?.queued ?? '—', hint: stats?.oldestQueuedAt ? `最早已等 ${duration(Date.now() - stats.oldestQueuedAt)}` : '队列是空的', tone: stats?.queued ? 'warn' : null },
        { title: '处理中', value: stats?.claimed ?? '—', hint: 'worker 已领取' },
        (() => {
          const live = stats?.workers?.workers?.[0] || null
          const agoOf = (sec) => (sec == null ? null : sec < 90 ? `${sec} 秒前` : `${Math.round(sec / 60)} 分钟前`)
          const ago = live?.ageSec == null ? null : agoOf(live.ageSec)
          const lastDoneAgo = stats?.lastDoneAt ? agoOf(Math.round((Date.now() - stats.lastDoneAt) / 1000)) : null
          return {
            title: '抓取端',
            value: !live ? '—' : live.online ? '在线' : '离线',
            // 心跳是 0.9.7 才有的：mini 上还是旧 worker 时，退回「最近一次抓取」判断
            hint: live
              ? `${live.name || 'worker'} · ${live.online ? `心跳 ${ago}` : `最后心跳 ${ago}`}`
              : lastDoneAgo
                ? `旧版 worker · 最近抓取 ${lastDoneAgo}`
                : '没有心跳记录',
            tone: !live ? null : live.online ? null : 'warn',
          }
        })(),
        { title: '已完成', value: stats?.done ?? '—', hint: stats?.archived?.done ? `含历史归档 ${stats.archived.done}` : '累计写入 vault' },
        {
          title: '失败',
          value: stats?.failed ?? '—',
          // 全部落在历史归档里时，远端队列已经没有可重排的任务，只能重新摄入；
          // 这一点必须写在卡片上，否则「失败 7 / 全部重试 0 条」看起来像按钮坏了。
          hint: !stats?.failed
            ? '没有失败'
            : stats.archived?.failed === stats.failed
              ? '都在历史归档，队列里没有可重试的'
              : stats.archived?.failed
                ? `含历史归档 ${stats.archived.failed}`
                : '队列里还能重试',
          tone: stats?.failed ? 'error' : null,
        },
        { title: 'Inbox 待整理', value: inbox.length || (boot?.vault?.inboxCount ?? 0), hint: inbox.length ? '等 triage' : '已经清空', tone: inbox.length > 5 ? 'warn' : null },
      ]
      const liveFailed = jobs.filter((job) => !job.archived).length

      return h('div', { className: 'kbd-tab' }, [
        notice ? h(Notice, { key: 'n', kind: noticeKind(notice, /已提交|去重|已重新排队|已重新提交|已经跑了一轮/), onClose: () => setNotice(null) }, notice) : null,
        h('div', { className: 'kbd-cards', key: 'cards' }, statCards.map((card, index) => h(Card, { key: index, ...card }))),

        h('div', { className: 'kbd-submit', key: 'submit' }, [
          h('input', {
            key: 'i',
            className: 'kbd-input',
            value: url,
            placeholder: '粘贴一个链接，交给远端 worker 抓进 Inbox',
            onChange: (event) => setUrl(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') submit()
            },
          }),
          h(Btn, { key: 'b', kind: 'primary', onClick: submit, disabled: busy || !url.trim() }, busy ? '提交中…' : '提交摄入'),
          h(Btn, { key: 'm', onClick: () => setMechanism(true) }, '机制说明'),
          h('span', { key: 'h', className: 'kbd-muted kbd-small' }, '手机也能用同一套接口：POST /api/ingest'),
        ]),

        h('div', { key: 'auto', className: 'kbd-auto' }, [
          h(Pill, { key: 'state', tone: automation.autoIngest === false ? 'warn' : 'success' }, automation.autoIngest === false ? '已暂停' : '自动处理中'),
          automation.autoIngest === false
            ? h(Btn, { key: 'resume', size: 'sm', kind: 'primary', onClick: () => saveAutomation({ autoIngest: true }) }, '继续')
            : h(Btn, { key: 'pause', size: 'sm', onClick: () => saveAutomation({ autoIngest: false }) }, '暂停'),
          h('span', { key: 'wl', className: 'kbd-small kbd-muted' }, '写入方式'),
          h(Pill, { key: 'w-auto', active: automation.autoApply !== false, onClick: () => saveAutomation({ autoApply: true }) }, '直接写入'),
          h(Pill, { key: 'w-ask', active: automation.autoApply === false, onClick: () => saveAutomation({ autoApply: false }) }, '先给我确认'),
          h('span', { key: 'wh', className: `kbd-small ${automation.autoApply === false ? 'kbd-warn-text' : 'kbd-muted'}` }, writeHint),
          h('span', { key: 'hint', className: `kbd-small ${watcher.lastError ? 'kbd-warn-text' : 'kbd-muted'}` }, automationHint),
        ]),

        localRows.length
          ? h('section', { key: 'local', className: 'kbd-pane kbd-local' }, [
            h('div', { key: 'h', className: 'kbd-pane-head' }, [
              h('div', { key: 't', className: 'kbd-section-title' }, `本地摄入 · ${localRows.length} 条`),
              h('span', { key: 'hint', className: 'kbd-small kbd-muted' }, '没走远端队列，只在 vault 里有（agent 直接落盘 / 手工整理）'),
            ]),
            h('div', { key: 'l', className: 'kbd-list' }, localRows.map((row) => h('button', {
              key: row.raw,
              type: 'button',
              className: 'kbd-row',
              title: row.url,
              onClick: () => openDoc(row.summary || row.raw),
            }, [
              h('span', { key: 'dot', className: 'kbd-dot kbd-dot-success' }),
              h('span', { key: 'main', className: 'kbd-row-main' }, [
                h('span', { key: 't', className: 'kbd-row-title' }, row.title),
                h('span', { key: 'u', className: 'kbd-row-sub' }, `${row.platform || row.space || 'local'} · ${ago(row.ingestedAt)} · ${row.summary ? 'raw + 摘要' : '仅 raw'}`),
              ]),
              h(Pill, { key: 'p', tone: 'idle' }, '本地'),
            ]))),
          ])
          : null,

        h('div', { className: 'kbd-split', key: 'split' }, [
          h('section', { className: 'kbd-pane', key: 'left' }, [
            h('div', { className: 'kbd-pane-head', key: 'h' }, [
              h('div', { className: 'kbd-pills', key: 'p' }, Object.entries(STATUS_META).map(([id, meta]) => {
                const count = stats?.[id]
                return h(Pill, {
                  key: id,
                  tone: meta.tone,
                  active: status === id,
                  onClick: () => setStatus(id),
                }, count === undefined ? meta.label : `${meta.label} ${count}`)
              })),
              h('div', { key: 'side', className: 'kbd-pane-side' }, [
                status === 'failed' && jobs.length
                  ? liveFailed
                    ? h(Btn, { key: 'retry', size: 'sm', kind: 'primary', disabled: retrying, onClick: () => retryFailed() }, retrying ? '重试中…' : '全部重试')
                    : h('span', { key: 'arch', className: 'kbd-muted kbd-small' }, '只剩历史记录，逐条重新摄入')
                  : null,
                h('span', { key: 'c', className: 'kbd-muted kbd-small' }, `${jobs.length} 条`),
              ]),
            ]),
            h('div', { className: 'kbd-list', key: 'l' }, jobs.length
              ? jobs.map((job) => h('button', {
                key: job.id,
                type: 'button',
                className: `kbd-row${selected?.id === job.id ? ' is-active' : ''}`,
                onClick: () => {
                  setSelected(job)
                  setRetryNote(null)
                },
              }, [
                h('span', { key: 'dot', className: `kbd-dot kbd-dot-${STATUS_META[job.status]?.tone || 'idle'}` }),
                h('span', { key: 'main', className: 'kbd-row-main' }, [
                  h('span', { key: 't', className: 'kbd-row-title' }, job.title || job.url),
                  h('span', { key: 'u', className: 'kbd-row-sub' }, `${job.client || 'unknown'} · ${ago(job.createdAt)}${job.attempts ? ` · 第 ${job.attempts} 次` : ''}`),
                ]),
                job.local ? h(Pill, { key: 'loc', tone: 'success' }, '已摄入') : null,
                job.archived ? h(Pill, { key: 'a', tone: 'idle' }, '历史') : null,
                job.resubmitted ? h(Pill, { key: 'rs', tone: 'success' }, '已重新提交') : null,
                job.duplicate ? h(Pill, { key: 'd', tone: 'idle' }, '重复') : null,
              ]))
              : h(Empty, { key: 'e' }, status === 'queued' ? '队列空了。粘一个链接试试。' : '这一栏暂时没有任务。')),
          ]),

          h('section', { className: 'kbd-pane', key: 'right' }, selected
            ? h('div', { className: 'kbd-detail' }, [
              h('div', { className: 'kbd-detail-head', key: 'h' }, [
                h(Pill, { key: 's', tone: STATUS_META[selected.status]?.tone || 'idle' }, STATUS_META[selected.status]?.label || selected.status),
                h('span', { key: 'w', className: 'kbd-muted kbd-small' }, selected.worker || '未领取'),
                h('span', { key: 'i', className: 'kbd-muted kbd-small' }, selected.id),
              ]),
              h('h3', { key: 't', className: 'kbd-detail-title' }, selected.title || '（还没拿到标题）'),
              h('a', { key: 'u', className: 'kbd-link', href: selected.url, target: '_blank', rel: 'noreferrer' }, selected.url),
              h('div', { key: 'meta', className: 'kbd-kv' }, [
                ['创建', ago(selected.createdAt)],
                ['领取', selected.claimedAt ? ago(selected.claimedAt) : '—'],
                ['结束', selected.finishedAt ? ago(selected.finishedAt) : '—'],
                ['耗时', duration(selected.elapsedMs)],
              ].map(([k, v]) => h('div', { key: k, className: 'kbd-kv-item' }, [h('span', { key: 'k' }, k), h('b', { key: 'v' }, v)]))),

              selected.error && selected.status !== 'failed' ? h('div', { key: 'err', className: 'kbd-error-box' }, [
                h('div', { key: 't', className: 'kbd-error-title' }, '失败原因'),
                h('div', { key: 'm' }, selected.error),
              ]) : null,

              selected.status === 'failed' ? h('div', { key: 'fail', className: 'kbd-fail' }, [
                h('div', { key: 'row', className: 'kbd-fail-row' }, [
                  h('div', { key: 'box', className: `kbd-error-box${selected.resubmitted ? ' kbd-box-ok' : ''}` }, [
                    h('div', { key: 't', className: 'kbd-error-title' }, selected.resubmitted
                      ? '已重新提交'
                      : selected.archived
                        ? '历史失败记录'
                        : selected.error ? '失败原因' : '远端没留错误文本'),
                    h('div', { key: 'm' }, failText),
                  ]),
                  h('div', { key: 'acts', className: 'kbd-fail-actions' }, [
                    h(Btn, { key: 'd', kind: 'primary', onClick: () => setDiagnoseJob(selected) }, '排查原因'),
                    h(Btn, {
                      key: 'r',
                      disabled: retrying,
                      onClick: () => retryFailed([selected.id]),
                    }, retrying
                      ? '重试中…'
                      : selected.archived
                        ? selected.resubmitted ? '再提交一次' : '重新摄入'
                        : '重试这条'),
                  ]),
                ]),
                retryNote ? h('div', { key: 'note', className: `kbd-small ${retryNote.tone === 'error' ? 'kbd-warn-text' : 'kbd-muted'}` }, retryNote.text) : null,
              ]) : null,

              (localRecord?.raw || selected.vaultPath) ? h('div', { key: 'vp', className: 'kbd-line' }, [
                h('span', { key: 'k', className: 'kbd-muted' }, '落盘位置 '),
                h('button', { key: 'b', type: 'button', className: 'kbd-link', onClick: () => openDoc(localRecord?.raw || selected.vaultPath) }, localRecord?.raw || selected.vaultPath),
              ]) : null,

              localRecord?.summary ? h('div', { key: 'sm', className: 'kbd-line' }, [
                h('span', { key: 'k', className: 'kbd-muted' }, '摘要 '),
                h('button', { key: 'b', type: 'button', className: 'kbd-link', onClick: () => openDoc(localRecord.summary) }, localRecord.summary),
              ]) : null,

              h('div', { key: 'stages', className: 'kbd-stages' }, [
                h('div', { key: 't', className: 'kbd-section-title' }, '摄入进度'),
                run === null && !selected.finishedAt
                  ? h(Spinner, { key: 's', label: '读运行记录' })
                  : !stages.length
                    ? h('div', { key: 'e', className: 'kbd-muted kbd-small' }, '还没有阶段记录。')
                    : h('ol', { key: 'ol', className: 'kbd-timeline' }, stages.map((stage, index) => h('li', { key: index, className: `kbd-stage kbd-stage-${stage.status}` }, [
                      h('span', { key: 'd', className: 'kbd-stage-dot' }),
                      h('div', { key: 'b' }, [
                        h('div', { key: 'n', className: 'kbd-stage-name' }, [stage.stage, stage.meta ? h('span', { key: 'a', className: 'kbd-muted kbd-small' }, ` · ${stage.meta}`) : null]),
                        h('div', { key: 's', className: 'kbd-small kbd-muted' }, `${stage.status}${stage.at ? ` · ${ago(stage.at)}` : ''}`),
                        stage.note ? h('div', { key: 'note', className: 'kbd-stage-note' }, stage.note) : null,
                      ]),
                    ]))),
              ]),
            ])
            : h(Empty, { key: 'e' }, '左边选一条任务看详情和进度。')),

          mechanism ? h(MechanismModal, { key: 'mech', onClose: () => setMechanism(false) }) : null,
          preview ? h(DocPreview, { key: 'pv', doc: preview, onClose: () => setPreview(null) }) : null,
          openJobId ? h(TriageModal, {
            key: 'tri',
            job: openJob,
            jobId: openJobId,
            onClose: () => setOpenJobId(null),
            onChanged: (job) => setOpenJob(job),
            onDone: () => {
              setOpenJobId(null)
              loadInbox()
              loadTriage()
              refreshBoot?.()
            },
          }) : null,
          diagnoseJob ? h(DiagnoseModal, {
            key: 'diag',
            job: diagnoseJob,
            onClose: () => setDiagnoseJob(null),
          }) : null,
        ]),

        h('section', { className: 'kbd-section', key: 'inbox' }, [
          h('div', { key: 'h', className: 'kbd-section-head' }, [
            h('h3', { key: 't' }, 'Inbox 待整理'),
            h('span', { key: 'c', className: 'kbd-muted kbd-small' }, '这些是落盘了但还没 triage 的原文'),
            inbox.length
              ? h(Btn, { key: 'all', size: 'sm', onClick: () => enqueueTriage(inbox.filter((doc) => !triageJobs.some((job) => job.path === doc.path && (job.status === 'queued' || job.status === 'running' || job.status === 'proposal')))) }, '全部整理')
              : null,
            pendingProposals.length
              ? h(Btn, {
                key: 'aw',
                size: 'sm',
                kind: confirmAll ? 'primary' : 'ghost',
                disabled: applyingAll,
                onClick: applyAll,
              }, applyingAll ? '写入中…' : confirmAll ? `再点一次，写入 ${pendingProposals.length} 条` : `全部写入 ${pendingProposals.length} 条提案`)
              : null,
          ]),
          inbox.length
            ? h('div', { key: 'l', className: 'kbd-inbox' }, inbox.map((doc) => {
              const job = triageJobs.find((item) => item.path === doc.path)
              const state = job ? TRIAGE_META[job.status] : null
              const canOpen = job && (job.status === 'proposal' || job.status === 'applied')
              return h('div', {
                key: doc.path,
                className: 'kbd-inbox-item',
              }, [
                h('button', {
                  key: 'b',
                  type: 'button',
                  className: 'kbd-inbox-open',
                  onClick: () => (canOpen ? setOpenJobId(job.id) : openDoc(doc.path)),
                }, [
                  h('div', { key: 't', className: 'kbd-row-title' }, doc.title),
                  h('div', { key: 'm', className: 'kbd-small kbd-muted' }, `${doc.ageDays === null ? '时间未知' : `停留 ${doc.ageDays} 天`} · ${doc.source || '来源未知'}`),
                  h('div', { key: 'e', className: 'kbd-inbox-excerpt' }, doc.excerpt),
                ]),
                h('div', { key: 'a', className: 'kbd-inbox-actions' }, [
                  state ? h(Pill, { key: 's', tone: state.tone }, state.label) : null,
                  h(Btn, {
                    key: 'tr',
                    size: 'sm',
                    disabled: Boolean(state) && job.status !== 'failed',
                    kind: job?.status === 'proposal' ? 'primary' : 'ghost',
                    onClick: () => (canOpen ? setOpenJobId(job.id) : enqueueTriage([doc])),
                  }, job?.status === 'proposal' ? '看提案' : job?.status === 'failed' ? '重试' : state ? state.label : '整理'),
                ]),
              ])
            }))
            : h(Empty, { key: 'e' }, 'Inbox 是空的，摄入链路是通的。'),
        ]),
      ])
    }

    const MECH_STEPS = [
      {
        n: '01',
        who: '远端 · rainpark.cn',
        title: '接住你粘的链接',
        body: 'POST /api/ingest 只做三件事：按 URL 去重、落一条 job、把 job 交给排队。提交完就可以关页面，手机、浏览器插件、命令行走的是同一个接口。',
      },
      {
        n: '02',
        who: 'mac-mini worker · 每 60 秒',
        title: '抓成原文，写进 Inbox',
        body: 'worker 领取 job，抓取正文和元信息，写到 00 Inbox/YYYY/MM/DD/标题.md，然后把结果上报给 /api/runs。这一步不判断内容，只保证原文完整落盘——所以你在 Inbox 里看到的永远是原样，不是压缩过的摘要。',
      },
      {
        n: '03',
        who: '插件宿主 · 本机 · 每 60 秒',
        title: '收提交、排队、让模型出提案',
        body: '先 fetch + pull 把 worker 刚推上来的提交收进本地（工作区有未提交改动就跳过，不动你手写的内容）；Inbox 里没排过队的文件逐个入队；模型读原文和 vault 里已有的概念页，给出判定（raw / idea / drop）、归到哪个 space、抽象成哪几条概念。',
      },
      {
        n: '04',
        who: '插件宿主 · 本地代码',
        title: '按提案落盘，再同步索引',
        body: '写 00 raw/<space>/<年>/<月>/、01 wiki/<space>/summaries/S-<编号>-<slug>.md，概念页只追加段落 + Timeline + 回链（不整页重写），然后重算 01 wiki/index.md 的计数、往 _index.md 的摘要列表补一行、往 log.md 记一条。',
      },
      {
        n: '05',
        who: '插件宿主 · 队列空了才跑',
        title: '提交并推送',
        body: '只 git add 五个路径：00 Inbox、00 raw、01 wiki、02 outputs/health、02 outputs/drafts。commit 后 pull --rebase 再 push，被拒就重来一次。你的手写笔记不会被卷进这次提交。',
      },
    ]

    function MechanismModal({ onClose }) {
      return h('div', { className: 'kbd-overlay', onClick: onClose }, [
        h('div', { className: 'kbd-modal kbd-modal-wide', key: 'm', onClick: (event) => event.stopPropagation() }, [
          h('div', { key: 'h', className: 'kbd-modal-head' }, [
            h('div', { key: 't' }, [
              h('div', { key: 'a', className: 'kbd-modal-title' }, '这套摄入是怎么跑的'),
              h('div', { key: 'b', className: 'kbd-small kbd-muted' }, '从你粘贴一个链接，到 vault 里出现一篇可引用的笔记'),
            ]),
            h('div', { key: 'r' }, h(Btn, { size: 'sm', onClick: onClose }, '关闭')),
          ]),
          h('div', { key: 'body', className: 'kbd-mech' }, MECH_STEPS.map((step) => h('div', { key: step.n, className: 'kbd-mech-step' }, [
            h('div', { key: 'n', className: 'kbd-mech-n' }, step.n),
            h('div', { key: 'b', className: 'kbd-mech-body' }, [
              h('div', { key: 'w', className: 'kbd-mech-who' }, step.who),
              h('div', { key: 't', className: 'kbd-mech-title' }, step.title),
              h('div', { key: 'd', className: 'kbd-small kbd-muted' }, step.body),
            ]),
          ]))),
          h('div', { key: 'notes', className: 'kbd-mech-notes' }, [
            h('div', { key: 'a', className: 'kbd-mech-note' }, [
              h('strong', { key: 's' }, '幂等 '),
              '摘要按 slug 和标题双重匹配，同一篇重投不会长出第二条；已存在的原文不覆盖；同一段内容已经在页面里就跳过。',
            ]),
            h('div', { key: 'b', className: 'kbd-mech-note' }, [
              h('strong', { key: 's' }, '冲突 '),
              'push 被拒就 rebase 后重试一次；本地脏就跳过 pull，宁可慢一轮也不覆盖你的编辑。',
            ]),
            h('div', { key: 'c', className: 'kbd-mech-note' }, [
              h('strong', { key: 's' }, '人工关卡 '),
              '「写入方式」选「先给我确认」，提案会停在待确认：逐条打开弹窗确认，或在 Inbox 区点「全部写入」批量落盘。选「直接写入」则由模型出完提案就落盘。',
            ]),
            h('div', { key: 'd', className: 'kbd-mech-note' }, [
              h('strong', { key: 's' }, '暂停 '),
              '「暂停」只停「整理新摄入」这一步，git 拉取和推送照常跑；顶栏的「落后 origin N」点一下可以立刻同步一轮。',
            ]),
          ]),
          h('div', { key: 'f', className: 'kbd-modal-foot' }, [
            h('span', { key: 's', className: 'kbd-small kbd-muted' }, '更细的字段和文件规范见插件目录的 README.md'),
            h(Btn, { key: 'c', kind: 'primary', onClick: onClose }, '知道了'),
          ]),
        ]),
      ])
    }

    function TriageModal({ job, jobId, onClose, onChanged, onDone }) {
      const [applying, setApplying] = useState(false)
      const [committing, setCommitting] = useState(false)
      const [commitMsg, setCommitMsg] = useState(null)
      const [localError, setLocalError] = useState(null)
      const [result, setResult] = useState(null)
      const proposal = job?.proposal
      const status = job?.status || 'queued'
      const meta = TRIAGE_META[status] || TRIAGE_META.queued

      const apply = async () => {
        setApplying(true)
        setLocalError(null)
        try {
          const payload = await api('/triage/apply', { method: 'POST', body: { id: jobId } })
          setResult(payload)
          onChanged?.({ ...job, status: 'applied', result: payload })
        } catch (error) {
          setLocalError(error.message)
        } finally {
          setApplying(false)
        }
      }

      const commit = async () => {
        setCommitting(true)
        try {
          const payload = await api('/triage/commit', {
            method: 'POST',
            body: { message: `kb: 整理「${proposal?.title || job?.title || ''}」` },
          })
          setCommitMsg(payload.ok ? '已提交并推送' : `没推上去：${payload.message}`)
          if (payload.ok) onDone?.()
        } catch (error) {
          setCommitMsg(error.message)
        } finally {
          setCommitting(false)
        }
      }

      const decisionLabel = proposal?.decision === 'drop' ? '丢弃' : proposal?.decision === 'idea' ? '只留灵感' : '归档为 raw'
      const changes = result?.changes || job?.result?.changes || []

      const body = job?.error
        ? h(Notice, { key: 'e', kind: 'error' }, job.error)
        : status === 'queued' || status === 'running'
          ? h('div', { key: 'b', className: 'kbd-triage-busy' }, [
            h('div', { key: 's', className: 'kbd-spinner' }),
            h('div', { key: 't' }, [
              h('div', { key: 'a', className: 'kbd-small' }, status === 'queued' ? '排队中，前面还有别的任务…' : '模型在读这篇原文，按 vault 规范出整理提案…'),
              h('div', { key: 'b', className: 'kbd-small kbd-muted' }, '可以关掉这个窗口，跑完会在 Inbox 卡片上标「待确认」。'),
            ]),
          ])
          : proposal
            ? h('div', { key: 'b', className: 'kbd-triage-body' }, [
              h('div', { key: 'meta', className: 'kbd-triage-meta' }, [
                h(Pill, { key: 'd', tone: proposal.decision === 'drop' ? 'warn' : 'ok' }, decisionLabel),
                h(Pill, { key: 's' }, `space: ${proposal.space}`),
                h('code', { key: 'slug', className: 'kbd-file' }, proposal.slug),
              ]),
              proposal.reason ? h('p', { key: 'r', className: 'kbd-triage-reason' }, proposal.reason) : null,

              h('section', { key: 'sum', className: 'kbd-section' }, [
                h('div', { key: 'h', className: 'kbd-section-head' }, [h('h3', { key: 't' }, '摘要')]),
                h('p', { key: 'tl', className: 'kbd-triage-tldr' }, proposal.summary?.tldr || '（模型没给摘要）'),
                Array.isArray(proposal.summary?.keyPoints) && proposal.summary.keyPoints.length
                  ? h('ul', { key: 'kp', className: 'kbd-triage-list' }, proposal.summary.keyPoints.map((line, i) => h('li', { key: i }, line)))
                  : null,
                proposal.summary?.judgement ? h('p', { key: 'j', className: 'kbd-triage-judgement' }, proposal.summary.judgement) : null,
                Array.isArray(proposal.summary?.openQuestions) && proposal.summary.openQuestions.length
                  ? h('div', { key: 'oq', className: 'kbd-triage-oq' }, [
                    h('span', { key: 'l', className: 'kbd-small kbd-muted' }, '待验证：'),
                    ...proposal.summary.openQuestions.map((line, i) => h('div', { key: i, className: 'kbd-small' }, `· ${line}`)),
                  ])
                  : null,
              ]),

              h('section', { key: 'con', className: 'kbd-section' }, [
                h('div', { key: 'h', className: 'kbd-section-head' }, [
                  h('h3', { key: 't' }, '概念页改动'),
                  h('span', { key: 'c', className: 'kbd-small kbd-muted' }, '只做增量，不重写既有段落'),
                ]),
                proposal.concepts?.length
                  ? h('div', { key: 'l', className: 'kbd-triage-concepts' }, proposal.concepts.map((item, i) => h('div', { key: i, className: 'kbd-triage-concept' }, [
                    h('div', { key: 'p', className: 'kbd-small kbd-file' }, item.action === 'create' ? `新建：${item.title || '（未命名）'}` : item.path),
                    h('div', { key: 's', className: 'kbd-small kbd-muted' }, `写入 ${item.section || 'State'}${item.heading ? ` · ${item.heading}` : ''}`),
                    h('p', { key: 'x', className: 'kbd-triage-text' }, item.text),
                  ])))
                  : h('div', { key: 'e', className: 'kbd-muted kbd-small' }, '这篇没有触发概念页改动。'),
              ]),

              changes.length
                ? h('section', { key: 'res', className: 'kbd-section' }, [
                  h('div', { key: 'h', className: 'kbd-section-head' }, [h('h3', { key: 't' }, '已写入')]),
                  h('ul', { key: 'l', className: 'kbd-triage-changes' }, changes.map((item, i) => h('li', { key: i }, [
                    h('code', { key: 'p', className: 'kbd-file' }, item.path),
                    h('span', { key: 'n', className: 'kbd-small kbd-muted' }, ` ${item.note}`),
                  ]))),
                  job?.warnings?.length
                    ? h('div', { key: 'w', className: 'kbd-small kbd-warn-text' }, job.warnings.join('；'))
                    : null,
                  commitMsg ? h('div', { key: 'cm', className: 'kbd-small kbd-muted' }, commitMsg) : null,
                ])
                : null,
            ])
            : h('div', { key: 'e', className: 'kbd-muted' }, '没有提案内容。')

      const written = status === 'applied' || Boolean(changes.length)

      return h('div', { className: 'kbd-overlay', onClick: onClose }, [
        h('div', { className: 'kbd-modal kbd-modal-wide', key: 'm', onClick: (event) => event.stopPropagation() }, [
          h('div', { key: 'h', className: 'kbd-modal-head' }, [
            h('div', { key: 't' }, [
              h('div', { key: 'a', className: 'kbd-modal-title' }, '整理这篇 Inbox'),
              h('div', { key: 'b', className: 'kbd-small kbd-muted' }, job?.title || job?.path || '读取中…'),
            ]),
            h('div', { key: 'r', className: 'kbd-triage-meta' }, [
              h(Pill, { key: 's', tone: meta.tone }, meta.label),
              h(Btn, { key: 'c', size: 'sm', onClick: onClose }, '关闭'),
            ]),
          ]),
          localError ? h(Notice, { key: 'le', kind: 'error' }, localError) : null,
          body,
          h('div', { key: 'f', className: 'kbd-modal-foot' }, [
            written
              ? h(Btn, { key: 'cm', onClick: commit, disabled: committing }, committing ? '推送中…' : '提交并推送 git')
              : null,
            written
              ? h(Btn, { key: 'd', kind: 'primary', onClick: onDone }, '完成')
              : h(Btn, {
                key: 'a',
                kind: 'primary',
                onClick: apply,
                disabled: applying || status !== 'proposal' || !proposal,
              }, applying ? '写入中…' : status === 'proposal' ? '确认写入 vault' : '等模型跑完'),
          ]),
        ]),
      ])
    }

    function inlineRich(text) {
      const parts = []
      const pattern = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/g
      let last = 0
      let match
      let key = 0
      while ((match = pattern.exec(text))) {
        if (match.index > last) parts.push(text.slice(last, match.index))
        const token = match[0]
        if (token.startsWith('**')) parts.push(h('b', { key: `b${key++}` }, token.slice(2, -2)))
        else parts.push(h('code', { key: `c${key++}` }, token.slice(1, -1)))
        last = match.index + token.length
      }
      if (last < text.length) parts.push(text.slice(last))
      return parts
    }

    function DiagnosisBody({ text }) {
      const nodes = []
      String(text || '').split('\n').forEach((line, index) => {
        const trimmed = line.trim()
        if (!trimmed) return
        const heading = /^#{2,4}\s+(.*)$/.exec(trimmed)
        if (heading) nodes.push(h('div', { key: index, className: 'kbd-diag-h' }, heading[1]))
        else if (/^[-*]\s+/.test(trimmed)) nodes.push(h('div', { key: index, className: 'kbd-diag-li' }, inlineRich(trimmed.replace(/^[-*]\s+/, ''))))
        else if (/^\d+[.、]\s*/.test(trimmed)) nodes.push(h('div', { key: index, className: 'kbd-diag-li kbd-diag-num' }, inlineRich(trimmed)))
        else nodes.push(h('p', { key: index, className: 'kbd-diag-p' }, inlineRich(trimmed)))
      })
      return h('div', { className: 'kbd-diag-body' }, nodes)
    }

    const SIGNAL_TONE = { error: 'error', warn: 'warn', ok: 'success', info: 'idle' }

    function DiagnoseModal({ job, onClose }) {
      const [context, setContext] = useState(null)
      const [text, setText] = useState('')
      const [phase, setPhase] = useState('collect')
      const [error, setError] = useState(null)
      const [note, setNote] = useState('')
      const [runId, setRunId] = useState(0)
      const [copied, setCopied] = useState(false)
      const alive = useRefLoose(true)

      useEffect(() => {
        alive.current = true
        const controller = new AbortController()
        setContext(null)
        setText('')
        setError(null)
        setPhase('collect')
        setCopied(false)
        streamPost('/ingest/diagnose', { jobId: job.id, job, note }, (event, data) => {
          if (!alive.current) return
          if (event === 'context') {
            setContext(data)
            setPhase('stream')
          } else if (event === 'delta') {
            setText((prev) => prev + (data?.text || ''))
            setPhase('stream')
          } else if (event === 'done') {
            setText(data?.text || '')
            setPhase('done')
          } else if (event === 'error') {
            setError(data?.message || '排查失败')
            setPhase('error')
          }
        }, controller.signal).catch((err) => {
          if (!alive.current || err?.name === 'AbortError') return
          setError(err.message)
          setPhase('error')
        })
        return () => {
          alive.current = false
          controller.abort()
        }
        // 只在换任务或手动重跑时重开；note 通过按钮显式提交，避免打字时反复调模型
      }, [job.id, runId])

      const busy = phase === 'collect' || phase === 'stream'
      const facts = context?.job || job
      const signals = context?.signals || []
      const stages = context?.stages || []

      const copyAll = async () => {
        const lines = [
          `# 排查：${facts.title || facts.url || job.id}`,
          '',
          `- 任务：${job.id}`,
          `- 状态：${facts.status || 'failed'}｜尝试 ${facts.attempts || 0} 次｜worker ${facts.worker || '未知'}`,
          `- 链接：${facts.url || '—'}`,
          `- 错误：${facts.error || '（无）'}`,
          context?.errorClass ? `- 机器归类：${context.errorClass.label}（${context.errorClass.code}）` : '',
          '',
          '## 机器证据',
          ...(signals.length ? signals.map((item) => `- [${item.level}] ${item.title}${item.detail ? ` —— ${item.detail}` : ''}`) : ['- （还没收到证据）']),
          '',
          '## 模型排查',
          text || '（还没出结论）',
        ].filter((line) => line !== '')
        if (await copyText(lines.join('\n'))) {
          setCopied(true)
          setTimeout(() => setCopied(false), 1600)
        }
      }

      return h('div', { className: 'kbd-overlay', onClick: onClose }, [
        h('div', { className: 'kbd-modal kbd-modal-wide', key: 'm', onClick: (event) => event.stopPropagation() }, [
          h('div', { key: 'h', className: 'kbd-modal-head' }, [
            h('div', { key: 't', style: { minWidth: 0 } }, [
              h('div', { key: 'a', className: 'kbd-modal-title' }, '排查失败原因'),
              h('div', { key: 'b', className: 'kbd-small kbd-muted', style: { wordBreak: 'break-all' } }, `${job.id} · ${job.url || '（无链接）'}`),
            ]),
            h('div', { key: 'r', className: 'kbd-triage-meta' }, [
              h(Pill, { key: 's', tone: 'error' }, '失败'),
              h(Btn, { key: 'x', size: 'sm', onClick: onClose }, '关闭'),
            ]),
          ]),

          !context
            ? h('div', { key: 'collect', className: 'kbd-diag-collect' }, [
              h('span', { key: 's', className: 'kbd-spinner' }),
              h('span', { key: 't' }, phase === 'error' ? '证据没收齐' : '正在核对远端记录、本机 vault / git 和源站…'),
            ])
            : h('div', { key: 'ctx', className: 'kbd-diag-context' }, [
              h('div', { key: 'kv', className: 'kbd-kv' }, [
                ['尝试', `${facts.attempts || 0} 次`],
                ['worker', facts.worker || '未领取'],
                ['耗时', duration(facts.elapsedMs)],
                ['归类', context.errorClass?.label || '未归类'],
              ].map(([k, v]) => h('div', { key: k, className: 'kbd-kv-item' }, [h('span', { key: 'k' }, k), h('b', { key: 'v' }, v)]))),

              facts.error ? h('div', { key: 'err', className: 'kbd-error-box' }, [
                h('div', { key: 't', className: 'kbd-error-title' }, '远端错误'),
                h('div', { key: 'm' }, facts.error),
              ]) : null,

              h('div', { key: 'sig', className: 'kbd-diag-signals' }, signals.map((item, index) => h('div', {
                key: index,
                className: `kbd-diag-signal kbd-diag-signal-${item.level}`,
              }, [
                h('span', { key: 'd', className: `kbd-dot kbd-dot-${SIGNAL_TONE[item.level] || 'idle'}` }),
                h('div', { key: 'b' }, [
                  h('div', { key: 't', className: 'kbd-diag-signal-title' }, item.title),
                  item.detail ? h('div', { key: 'd', className: 'kbd-small kbd-muted' }, item.detail) : null,
                ]),
              ]))),

              stages.length ? h('details', { key: 'st', className: 'kbd-diag-stages' }, [
                h('summary', { key: 's', className: 'kbd-small kbd-muted' }, `阶段记录 ${stages.length} 条`),
                h('ol', { key: 'ol', className: 'kbd-timeline' }, stages.map((stage, index) => h('li', { key: index, className: `kbd-stage kbd-stage-${stage.status}` }, [
                  h('span', { key: 'd', className: 'kbd-stage-dot' }),
                  h('div', { key: 'b' }, [
                    h('div', { key: 'n', className: 'kbd-stage-name' }, stage.stage),
                    h('div', { key: 's', className: 'kbd-small kbd-muted' }, `${stage.status}${stage.at ? ` · ${ago(stage.at)}` : ''}${stage.durationSec ? ` · ${duration(stage.durationSec * 1000)}` : ''}`),
                    stage.note ? h('div', { key: 'note', className: 'kbd-stage-note' }, stage.note) : null,
                  ]),
                ]))),
              ]) : null,
            ]),

          h('div', { key: 'model', className: 'kbd-diag-model' }, [
            h('div', { key: 'h', className: 'kbd-diag-model-head' }, [
              h('span', { key: 't' }, '模型排查'),
              h('span', { key: 'm', className: 'kbd-small kbd-muted' }, phase === 'done' ? '结论已出' : busy ? '在读证据…' : ''),
            ]),
            error ? h(Notice, { key: 'e', kind: 'error' }, error) : null,
            text ? h(DiagnosisBody, { key: 'b', text }) : null,
            busy && !text && !error ? h(Spinner, { key: 's', label: context ? '模型在读证据，给原因和处置步骤…' : '先收证据' }) : null,
          ]),

          h('div', { key: 'note', className: 'kbd-diag-note' }, [
            h('textarea', {
              key: 't',
              className: 'kbd-textarea',
              rows: 2,
              value: note,
              placeholder: '有模型看不到的信息就写在这里：比如「刚重启了 mac-mini 上的 worker」「这份 vault 有两台机器在推」',
              onChange: (event) => setNote(event.target.value),
            }),
            h(Btn, { key: 'r', size: 'sm', onClick: () => setRunId((value) => value + 1), disabled: busy }, busy ? '排查中…' : '带上补充重新排查'),
          ]),

          h('div', { key: 'f', className: 'kbd-modal-foot' }, [
            h('span', { key: 'h', className: 'kbd-small kbd-muted' }, copied ? '已复制' : '证据是现场快照，修完后再排查一次看变化'),
            h(Btn, { key: 'c', onClick: copyAll, disabled: !context }, '复制结论'),
            h(Btn, { key: 'd', kind: 'primary', onClick: onClose }, '关闭'),
          ]),
        ]),
      ])
    }

    function DocPreview({ doc, onClose }) {
      return h('div', { className: 'kbd-overlay', onClick: onClose }, [
        h('div', { className: 'kbd-modal', key: 'm', onClick: (event) => event.stopPropagation() }, [
          h('div', { key: 'h', className: 'kbd-modal-head' }, [
            h('div', { key: 't' }, [
              h('div', { key: 'ti', className: 'kbd-modal-title' }, doc.title || doc.path),
              h('div', { key: 'p', className: 'kbd-small kbd-muted' }, doc.path),
            ]),
            h('button', { key: 'x', type: 'button', className: 'kbd-notice-x', onClick: onClose }, '×'),
          ]),
          doc.loading
            ? h(Spinner, { key: 'l' })
            : doc.error
              ? h('div', { key: 'e', className: 'kbd-error-box' }, doc.error)
              : h('pre', { key: 'b', className: 'kbd-pre' }, doc.body || '（空文件）'),
        ]),
      ])
    }

    // ───────────────────────── 健康 ─────────────────────────

    function HealthTab({ boot }) {
      const [result, setResult] = useState(null)
      const [loading, setLoading] = useState(false)
      const [saving, setSaving] = useState(false)
      const [notice, setNotice] = useState(null)
      const alive = useRefLoose(true)

      const scan = useCallback(async () => {
        setLoading(true)
        try {
          const payload = await api('/health')
          if (alive.current) {
            setResult(payload)
            setNotice(null)
          }
        } catch (error) {
          if (alive.current) setNotice(error.message)
        } finally {
          if (alive.current) setLoading(false)
        }
      }, [])

      useEffect(() => {
        alive.current = true
        scan()
        return () => {
          alive.current = false
        }
      }, [scan])

      async function saveReport() {
        setSaving(true)
        try {
          const payload = await api('/health/report', { method: 'POST', body: {} })
          setNotice(`报告已写入 ${payload.report?.path}`)
        } catch (error) {
          setNotice(error.message)
        } finally {
          setSaving(false)
        }
      }

      const grouped = useMemo(() => {
        if (!result) return []
        const map = new Map()
        for (const issue of result.issues) {
          if (!map.has(issue.category)) map.set(issue.category, [])
          map.get(issue.category).push(issue)
        }
        return [...map.entries()].sort((a, b) => {
          const rank = { red: 0, yellow: 1, blue: 2 }
          return rank[a[1][0].level] - rank[b[1][0].level]
        })
      }, [result])

      return h('div', { className: 'kbd-tab' }, [
        notice ? h(Notice, { key: 'n', kind: /报告已写入/.test(notice) ? 'ok' : 'error', onClose: () => setNotice(null) }, notice) : null,
        h('div', { className: 'kbd-cards', key: 'cards' }, [
          h(Card, { key: 'r', title: '🔴 必须处理', value: result?.counts?.red ?? '—', tone: result?.counts?.red ? 'error' : null, hint: '矛盾、孤儿页、卡住摄入的阻塞' }),
          h(Card, { key: 'y', title: '🟡 待处理', value: result?.counts?.yellow ?? '—', tone: result?.counts?.yellow ? 'warn' : null, hint: '待确认、Inbox 积压、过期 thread' }),
          h(Card, { key: 'b', title: '🔵 建议关注', value: result?.counts?.blue ?? '—', hint: '长期未更新的页、日志断更' }),
          h(Card, { key: 'f', title: '扫描文件', value: result?.files ?? '—', hint: result ? ago(result.generatedAt) : '还没扫描' }),
        ]),
        h('div', { key: 'actions', className: 'kbd-actions' }, [
          h(Btn, { key: 'r', kind: 'primary', onClick: scan, disabled: loading }, loading ? '体检中…' : '重新体检'),
          h(Btn, { key: 's', onClick: saveReport, disabled: saving || !result }, saving ? '写入中…' : '写入 health-check 报告'),
          result?.git ? h('span', { key: 'g', className: 'kbd-muted kbd-small' }, result.git.dirty ? `vault 有 ${result.git.dirty} 个未提交文件` : 'vault 工作区干净') : null,
        ]),
        loading && !result
          ? h(Spinner, { key: 'l', label: '扫描 vault' })
          : result?.issues?.length
            ? h('div', { key: 'groups', className: 'kbd-groups' }, grouped.map(([category, items]) => h('section', { key: category, className: 'kbd-group' }, [
              h('div', { key: 'h', className: 'kbd-group-head' }, [
                h('h3', { key: 't' }, CATEGORY_LABEL[category] || category),
                h('span', { key: 'c', className: 'kbd-muted kbd-small' }, `${items.length} 条`),
              ]),
              h('div', { key: 'l', className: 'kbd-group-list' }, items.map((issue, index) => h('div', { key: `${issue.file || 'x'}-${index}`, className: 'kbd-issue' }, [
                h(Pill, { key: 'p', tone: LEVEL_META[issue.level].tone }, LEVEL_META[issue.level].label),
                h('div', { key: 'b', className: 'kbd-issue-body' }, [
                  h('div', { key: 't', className: 'kbd-issue-title' }, issue.title),
                  h('div', { key: 'd', className: 'kbd-small kbd-muted' }, issue.detail),
                  issue.file ? h('code', { key: 'f', className: 'kbd-file' }, `${issue.file}${issue.line ? `:${issue.line}` : ''}`) : null,
                ]),
              ]))),
            ])))
            : result
              ? h(Empty, { key: 'e' }, '这次体检没有发现问题。')
              : null,
      ])
    }

    // ───────────────────────── 学习 ─────────────────────────

    const LEARN_VIEWS = [
      { id: 'read', label: '阅读' },
      { id: 'marks', label: '标记' },
      { id: 'topics', label: '观点' },
    ]

    const INGEST_LABEL = {
      unfiled: '原文未入库',
      pending: '等摄入',
      queued: '排队中',
      running: '摄入中',
      ingested: '已摄入',
      failed: '摄入失败',
    }

    const MARK_LABEL = { marked: '已标记', discussing: '讨论中', concluded: '已成观点' }

    function useNarrow() {
      const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(max-width: 1080px)').matches : false)
      useEffect(() => {
        if (!window.matchMedia) return undefined
        const mql = window.matchMedia('(max-width: 1080px)')
        const onChange = (event) => setNarrow(event.matches)
        mql.addEventListener('change', onChange)
        return () => mql.removeEventListener('change', onChange)
      }, [])
      return narrow
    }

    function clip(text, size) {
      const value = String(text || '').replace(/\s+/g, ' ').trim()
      return value.length > size ? `${value.slice(0, size)}…` : value
    }

    /** 段内选句：拿选区相对整段正文的起止偏移，跨段或空选都返回 null。 */
    function selectionOf(root) {
      const selection = window.getSelection()
      if (!selection || selection.isCollapsed || !selection.rangeCount) return null
      const range = selection.getRangeAt(0)
      const startPara = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement
      const endPara = range.endContainer.nodeType === 1 ? range.endContainer : range.endContainer.parentElement
      const paraEl = startPara && startPara.closest ? startPara.closest('.kbd-para') : null
      const endEl = endPara && endPara.closest ? endPara.closest('.kbd-para') : null
      if (!paraEl || paraEl !== endEl || !root.contains(paraEl)) return null
      const pre = document.createRange()
      pre.selectNodeContents(paraEl)
      pre.setEnd(range.startContainer, range.startOffset)
      const start = pre.toString().length
      const mid = document.createRange()
      mid.selectNodeContents(paraEl)
      mid.setEnd(range.endContainer, range.endOffset)
      const end = mid.toString().length
      const quote = String(selection.toString()).trim()
      if (!quote || end <= start) return null
      const rect = range.getBoundingClientRect()
      return {
        para: Number(paraEl.dataset.para),
        range: [start, end],
        quote,
        rect: { top: rect.top, left: rect.left, width: rect.width, bottom: rect.bottom },
      }
    }

    /** 正文配图：走插件代取，加载失败给一条可点的原图链接，不占一个可标记的段落。 */
    function ArticleImage({ src, alt, articleUrl }) {
      const [failed, setFailed] = useState(false)
      if (failed) {
        return h('div', { className: 'kbd-figure is-broken' }, [
          h('span', { key: 't' }, '这张图没加载出来'),
          h('button', {
            key: 'b',
            type: 'button',
            className: 'kbd-link',
            onClick: () => window.open(src, '_blank', 'noreferrer'),
          }, '打开原图'),
        ])
      }
      return h('figure', { className: 'kbd-figure' }, [
        h('img', {
          key: 'i',
          src: proxied(src, articleUrl),
          alt: alt || '原文配图',
          loading: 'lazy',
          referrerPolicy: 'no-referrer',
          onError: () => setFailed(true),
          onClick: () => window.open(src, '_blank', 'noreferrer'),
        }),
        alt ? h('figcaption', { key: 'c' }, alt) : null,
      ])
    }

    function LearnShell({ boot }) {
      const narrow = useNarrow()
      const saved = useRefLoose(readStore(STORE_LEARN, null) || {})
      const [view, setView] = useState(() => (LEARN_VIEWS.some((item) => item.id === saved.current.view) ? saved.current.view : 'read'))
      const [urlInput, setUrlInput] = useState('')
      const [article, setArticle] = useState(null)
      const [loading, setLoading] = useState(false)
      const [notice, setNotice] = useState(null)
      const [activeId, setActiveId] = useState(null)
      const [sel, setSel] = useState(null)
      const [toast, setToast] = useState(null)
      const [recent, setRecent] = useState(null)
      const [marksData, setMarksData] = useState(null)
      const [marksFilter, setMarksFilter] = useState('open')
      const [topics, setTopics] = useState(null)
      const [topicKey, setTopicKey] = useState(null)
      const [topicData, setTopicData] = useState(null)
      const readerRef = useRefLoose(null)

      // 恢复：文章和滚动位置。hydrated 之前不落盘，免得空状态把上次的记录盖掉。
      const hydrated = useRefLoose(!saved.current.learning)
      const pendingScroll = useRefLoose(0)
      const scrollTop = useRefLoose(0)
      const userMoved = useRefLoose(false)
      const lastSave = useRefLoose(0)
      const snap = useRefLoose({ view: 'read', learning: null, markId: null })
      snap.current = { view, learning: article?.learning || null, markId: activeId || null }

      const persist = useCallback(() => {
        if (!hydrated.current) return
        const current = snap.current
        const scroll = pendingScroll.current || readerRef.current?.scrollTop || scrollTop.current || 0
        writeStore(STORE_LEARN, {
          view: current.view,
          learning: current.learning,
          markId: current.markId,
          scroll: Math.round(scroll),
        })
      }, [])

      const activeMark = useMemo(() => {
        if (!article || !activeId) return null
        return (article.marks || []).find((mark) => mark.id === activeId) || null
      }, [article, activeId])

      const flash = useCallback((text) => {
        setToast(text)
        window.setTimeout(() => setToast((current) => (current === text ? null : current)), 1800)
      }, [])

      const loadRecent = useCallback(async () => {
        try {
          setRecent(await api('/learn/recent?limit=12'))
        } catch {
          setRecent({ total: 0, items: [] })
        }
      }, [])

      const loadMarks = useCallback(async (filter) => {
        try {
          setMarksData(await api(`/learn/marks?status=${encodeURIComponent(filter)}&limit=40`))
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        }
      }, [])

      const loadTopics = useCallback(async () => {
        try {
          const payload = await api('/learn/topics')
          setTopics(Array.isArray(payload?.topics) ? payload.topics : [])
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        }
      }, [])

      useEffect(() => {
        loadRecent()
      }, [loadRecent])

      // 重新打开面板：回到上次那篇文章（学习文件被删或挪走就安静回到空状态）。
      useEffect(() => {
        const target = saved.current.learning
        if (!target) return undefined
        let alive = true
        void (async () => {
          const ok = await openLearning(target, saved.current.markId || null, { silent: true })
          if (!alive) return
          if (ok) {
            if (LEARN_VIEWS.some((item) => item.id === saved.current.view)) setView(saved.current.view)
            pendingScroll.current = Math.max(0, Number(saved.current.scroll) || 0)
          }
          hydrated.current = true
        })()
        return () => {
          alive = false
        }
      }, [])

      // 回到上次读到的地方：图片是后加载的，首帧之后再对两次；用户一动就不再抢滚动条。
      useEffect(() => {
        if (!article || !pendingScroll.current) return undefined
        const target = pendingScroll.current
        pendingScroll.current = 0
        // 先记下来：persist 可能在本帧之前跑，别把「读到一半」写成 0。
        scrollTop.current = target
        let alive = true
        const apply = () => {
          const el = readerRef.current
          if (!alive || !el || userMoved.current) return
          const max = Math.max(0, el.scrollHeight - el.clientHeight)
          el.scrollTop = Math.min(target, max)
          scrollTop.current = el.scrollTop
        }
        const frame = window.requestAnimationFrame(apply)
        const timers = [220, 700].map((ms) => window.setTimeout(apply, ms))
        return () => {
          alive = false
          window.cancelAnimationFrame(frame)
          timers.forEach((timer) => window.clearTimeout(timer))
        }
      }, [article])

      useEffect(() => {
        persist()
      }, [view, article, activeId, persist])

      useEffect(() => () => persist(), [persist])

      useEffect(() => {
        if (view === 'marks') loadMarks(marksFilter)
        if (view === 'topics') loadTopics()
      }, [view, marksFilter, loadMarks, loadTopics])

      const applyArticle = useCallback((next, { openId } = {}) => {
        setArticle(next)
        if (openId !== undefined) setActiveId(openId)
        setSel(null)
        // 换了一篇就从顶部开始；要恢复位置时由 restore 逻辑在这之后再写 pendingScroll。
        pendingScroll.current = 0
        scrollTop.current = 0
        if (readerRef.current) readerRef.current.scrollTop = 0
      }, [])

      async function openUrl(target) {
        const value = String(target || urlInput).trim()
        if (!value) return
        setLoading(true)
        setNotice(null)
        try {
          const payload = await api('/learn/open', { method: 'POST', body: { url: value } })
          applyArticle(payload.article, { openId: null })
          setUrlInput(payload.article.url || value)
          setView('read')
          if (!payload.article.paragraphs.length) setNotice({ kind: 'error', text: '这篇没抽到正文段落，可能是登录墙；先在原文里读，再回来标能抽到的段。' })
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        } finally {
          setLoading(false)
        }
      }

      async function openLearning(path, markId, options = {}) {
        if (!options.silent) {
          setLoading(true)
          setNotice(null)
        }
        try {
          const payload = await api('/learn/open', { method: 'POST', body: { learning: path } })
          applyArticle(payload.article, { openId: markId || null })
          if (!options.silent) setView('read')
          return true
        } catch (error) {
          if (!options.silent) setNotice({ kind: 'error', text: error.message })
          return false
        } finally {
          if (!options.silent) setLoading(false)
        }
      }

      async function addMark({ para, range, quote, thought }) {
        if (!article) return null
        try {
          const payload = await api('/learn/mark', {
            method: 'POST',
            body: {
              url: article.url,
              raw: articleMeta?.raw || article.raw || undefined,
              title: article.title,
              paragraphs: article.paragraphs,
              space: article.space,
              para,
              range: range || null,
              quote: quote || '',
              thought: thought || '',
            },
          })
          applyArticle(payload.article, { openId: payload.mark.id })
          setSel(null)
          flash(payload.created ? '已标记，原文已进 00 raw，摘要稍后自动补' : '已标记')
          loadRecent()
          return payload.mark
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
          return null
        }
      }

      async function queueIngest() {
        if (!article) return
        try {
          const payload = await api('/learn/ingest', { method: 'POST', body: { learning: article.learning } })
          applyArticle({ ...article, ingest: payload.ingest })
          flash('已排队，摘要和概念页会自动补上')
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        }
      }

      async function deleteMark(mark) {
        if (!article) return
        if (!window.confirm('删掉这条标记？它下面的讨论和观点会一起消失，原文不动。')) return
        try {
          await api('/learn/mark', { method: 'DELETE', body: { learning: article.learning, markId: mark.id } })
          const reopened = await api('/learn/open', { method: 'POST', body: { learning: article.learning } })
          applyArticle(reopened.article, { openId: null })
          loadRecent()
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        }
      }

      function onReaderMouseUp(event) {
        if (!readerRef.current) return
        const picked = selectionOf(readerRef.current)
        if (picked) setSel(picked)
      }

      function paraClick(index) {
        const selection = window.getSelection()
        if (selection && !selection.isCollapsed) return
        if (!article) return
        const existing = (article.marks || []).find((mark) => mark.para === index)
        if (existing) {
          setActiveId(existing.id)
          return
        }
        addMark({ para: index })
      }

      const markedByPara = useMemo(() => {
        const map = new Map()
        for (const mark of article?.marks || []) {
          if (!map.has(mark.para)) map.set(mark.para, [])
          map.get(mark.para).push(mark)
        }
        return map
      }, [article])

      const openCount = useMemo(() => (article?.marks || []).filter((mark) => mark.status !== 'concluded').length, [article])

      // ── 顶部：一个输入框 + 三段视图 ──
      const bar = h('div', { key: 'bar', className: 'kbd-learn-bar' }, [
        h('input', {
          key: 'i',
          className: 'kbd-input',
          value: urlInput,
          placeholder: '粘贴要读的链接（公众号 / 博客 / 文档）',
          onChange: (event) => setUrlInput(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter') openUrl()
          },
        }),
        h(Btn, { key: 'b', kind: 'primary', onClick: () => openUrl(), disabled: loading || !urlInput.trim() }, loading ? '抓取中…' : '打开'),
        h('div', { key: 'v', className: 'kbd-pills kbd-learn-views' }, LEARN_VIEWS.map((item) =>
          h(Pill, {
            key: item.id,
            tone: 'idle',
            active: view === item.id,
            onClick: () => setView(item.id),
          }, item.label))),
      ])

      // ── 阅读 ──
      const reader = article
        ? h('section', { key: 'reader', className: 'kbd-reader' }, [
          h('div', { key: 'h', className: 'kbd-reader-head' }, [
            h('div', { key: 't', className: 'kbd-reader-main' }, [
              h('div', { key: 'ti', className: 'kbd-reader-title' }, article.title),
              h('div', { key: 'm', className: 'kbd-small kbd-muted' }, [
                article.space,
                `· ${(article.marks || []).length} 条标记`,
                article.ingest?.status ? `· ${INGEST_LABEL[article.ingest.status] || article.ingest.status}` : '',
                article.ingest?.summary ? '· 摘要已写' : '',
              ].join(' ')),
            ]),
            h('div', { key: 'a', className: 'kbd-pills' }, [
              h(Pill, { key: 'w', onClick: () => window.open(article.url, '_blank', 'noreferrer') }, '原文'),
              article.ingest?.summary
                ? h(Pill, { key: 's', onClick: () => window.open(`/kb-desk/api/file?path=${encodeURIComponent(article.ingest.summary)}`, '_blank', 'noreferrer') }, '看摘要')
                : article.raw
                  ? h(Pill, { key: 'q', tone: 'brand', onClick: () => queueIngest() }, article.ingest?.status === 'failed' ? '重试摄入' : '排队摄入')
                  : null,
            ]),
          ]),
          article.ingest?.status === 'failed'
            ? h('div', { key: 'e', className: 'kbd-notice kbd-notice-warn' }, `摘要没写成功：${article.ingest.job?.error || '模型调用失败'}（原文已经在 00 raw，下次补）`)
            : null,
          h('div', {
            key: 'body',
            className: 'kbd-read-scroll',
            ref: readerRef,
            onMouseUp: onReaderMouseUp,
            onScroll: () => {
              const el = readerRef.current
              if (!el) return
              scrollTop.current = el.scrollTop
              const now = Date.now()
              if (now - lastSave.current < 500) return
              lastSave.current = now
              persist()
            },
            onWheel: () => { userMoved.current = true },
            onTouchStart: () => { userMoved.current = true },
            onKeyDown: () => { userMoved.current = true },
          }, (article.paragraphs || []).map((line, index) => {
            const image = imageOf(line)
            if (image) return h(ArticleImage, { key: index, src: image.url, alt: image.alt, articleUrl: article.url })
            const marks = markedByPara.get(index) || []
            const classes = ['kbd-para']
            if (marks.length) classes.push('is-marked')
            if (marks.some((mark) => mark.id === activeId)) classes.push('is-active')
            return h('p', {
              key: index,
              className: classes.join(' '),
              'data-para': index,
              onClick: () => paraClick(index),
              title: marks.length ? '这条已标记，点开看讨论' : '点一下标记这一段（可先划选句子）',
            }, [
              line,
              marks.length
                ? h('span', { key: 'b', className: 'kbd-para-marks' }, marks.map((mark) =>
                  h('span', {
                    key: mark.id,
                    className: `kbd-para-mark is-${mark.status}`,
                    title: mark.claim || clip(mark.quote, 40),
                  }, mark.status === 'concluded' ? '◆' : mark.status === 'discussing' ? '●' : '○')))
                : null,
            ])
          })),
        ])
        : h('section', { key: 'reader', className: 'kbd-reader' }, [
          h('div', { key: 'e', className: 'kbd-learn-empty' }, [
            h(Empty, { key: 'x' }, recent && recent.items.length ? '接着上一篇，或粘一个新链接。' : '粘一个链接进来：读到哪句想记，点那一段就行。'),
            h('div', { key: 'r', className: 'kbd-learn-recent' }, (recent?.items || []).map((item) =>
              h('button', {
                key: item.path,
                type: 'button',
                className: 'kbd-recent-row',
                onClick: () => openLearning(item.path),
              }, [
                h('span', { key: 't', className: 'kbd-recent-title' }, item.title || item.path),
                h('span', { key: 'c', className: 'kbd-small kbd-muted' }, [
                  item.counts.concluded ? `◆${item.counts.concluded}` : '',
                  item.counts.discussing ? `●${item.counts.discussing}` : '',
                  item.counts.marked ? `○${item.counts.marked}` : '',
                ].join(' ') || '—'),
              ]))),
          ]),
        ])

      // ── 右栏：线程 / 本篇标记 / 提示 ──
      let side = null
      if (view === 'read') {
        side = h('section', { key: 'side', className: `kbd-learn-side${activeMark ? ' is-thread' : ''}` }, [
          activeMark
            ? h(LearnThread, {
              key: activeMark.id,
              article,
              mark: activeMark,
              narrow,
              onClose: () => setActiveId(null),
              onArticle: applyArticle,
              onDelete: () => deleteMark(activeMark),
              onFlash: flash,
            })
            : h(LearnSideList, {
              key: 'list',
              article,
              onOpen: (markId) => setActiveId(markId),
            }),
        ])
      }

      // ── 标记视图 ──
      const marksView = h('div', { key: 'marks', className: 'kbd-learn-pane' }, [
        h('div', { key: 'h', className: 'kbd-pane-head' }, [
          h('span', { key: 't' }, '只标了还没深入的'),
          h('div', { key: 'f', className: 'kbd-pills' }, [
            h(Pill, { key: 'o', active: marksFilter === 'open', onClick: () => setMarksFilter('open') }, '待深入'),
            h(Pill, { key: 'a', active: marksFilter === 'all', onClick: () => setMarksFilter('all') }, '全部'),
            h(Pill, { key: 'c', active: marksFilter === 'concluded', onClick: () => setMarksFilter('concluded') }, '已成观点'),
          ]),
        ]),
        marksData
          ? (marksData.total
            ? h('div', { key: 'l', className: 'kbd-pane-scroll' }, marksData.groups.map((group) =>
              h('div', { key: group.path, className: 'kbd-mark-group' }, [
                h('div', { key: 'g', className: 'kbd-mark-group-head' }, [
                  h('span', { key: 't' }, group.title),
                  h('span', { key: 'c', className: 'kbd-small kbd-muted' }, `${group.marks.length} 条`),
                ]),
                ...group.marks.map((mark) => h('button', {
                  key: mark.id,
                  type: 'button',
                  className: 'kbd-mark-row',
                  onClick: () => openLearning(group.path, mark.id),
                }, [
                  h('span', { key: 'q', className: 'kbd-mark-quote' }, `「${clip(mark.quote, 60)}」`),
                  mark.thought ? h('span', { key: 't', className: 'kbd-small kbd-muted' }, `想法：${clip(mark.thought, 50)}`) : null,
                  h('span', { key: 'm', className: 'kbd-mark-meta' }, [
                    h('span', { key: 's', className: `kbd-sdot is-${mark.status}` }, MARK_LABEL[mark.status] || mark.status),
                    mark.claim ? h('span', { key: 'c' }, clip(mark.claim, 40)) : null,
                    mark.createdAt ? h('span', { key: 'd', className: 'kbd-muted' }, String(mark.createdAt).slice(0, 10)) : null,
                  ]),
                ])),
              ])))
            : h(Empty, { key: 'e' }, '没有待深入的标记。阅读时点一段就能标。'))
          : h('div', { key: 'l', className: 'kbd-loading' }, '在读索引…'),
      ])

      // ── 观点视图 ──
      const topicsView = h('div', { key: 'topics', className: 'kbd-learn-pane' }, [
        h('div', { key: 'h', className: 'kbd-pane-head' }, [
          h('span', { key: 't' }, topicKey ? `${basename(topicKey)} 的观点` : '我的观点'),
          topicKey
            ? h(Btn, { key: 'b', size: 'sm', onClick: () => { setTopicKey(null); setTopicData(null) } }, '← 全部主题')
            : h('span', { key: 'c', className: 'kbd-small kbd-muted' }, topics ? `${topics.length} 个主题` : ''),
        ]),
        topicKey
          ? (topicData
            ? h('div', { key: 'l', className: 'kbd-pane-scroll' }, [
              h('div', { key: 'k', className: 'kbd-small kbd-muted' }, `${topicData.topic.startsWith('new:') ? '未建页主题' : '已挂概念页'}：${topicData.topic}`),
              ...(topicData.claims || []).map((claim) => h('div', { key: `${claim.markId}`, className: 'kbd-claim-row' }, [
                h('div', { key: 'd', className: 'kbd-small kbd-muted' }, `${claim.confirmed || '—'} · ${claim.article?.title || ''}`),
                h('div', { key: 'x', className: 'kbd-claim-text' }, claim.text),
                h('button', {
                  key: 'o',
                  type: 'button',
                  className: 'kbd-link',
                  onClick: () => openLearning(claim.article.path, claim.markId),
                }, '打开原文 →'),
              ])),
            ])
            : h('div', { key: 'l', className: 'kbd-loading' }, '在读观点…'))
          : (topics
            ? (topics.length
              ? h('div', { key: 'l', className: 'kbd-pane-scroll' }, topics.map((topic) =>
                h('button', {
                  key: topic.key,
                  type: 'button',
                  className: 'kbd-ltopic-row',
                  onClick: async () => {
                    setTopicKey(topic.key)
                    setTopicData(null)
                    try {
                      setTopicData(await api(`/learn/topic?key=${encodeURIComponent(topic.key)}`))
                    } catch (error) {
                      setNotice({ kind: 'error', text: error.message })
                    }
                  },
                }, [
                  h('span', { key: 't', className: 'kbd-ltopic-title' }, topic.title),
                  h('span', { key: 'c', className: 'kbd-small kbd-muted' }, `${topic.count} 条 · ${topic.lastAt || ''}`),
                ])))
              : h(Empty, { key: 'e' }, '还没有确认过的观点。标记 → 讨论 → 收成一句，就会出现在这里。'))
            : h('div', { key: 'l', className: 'kbd-loading' }, '在读观点…')),
      ])

      const body = view === 'read'
        ? h('div', { key: 'body', className: 'kbd-learn-body' }, narrow && activeMark
          ? [reader, h('div', { key: 'bd', className: 'kbd-learn-backdrop', onClick: () => setActiveId(null) }), side]
          : [reader, side])
        : view === 'marks' ? marksView : topicsView

      return h('div', { className: 'kbd-tab kbd-learn' }, [
        notice ? h(Notice, { key: 'n', kind: notice.kind === 'ok' ? 'ok' : 'error', onClose: () => setNotice(null) }, notice.text) : null,
        bar,
        body,
        sel ? h('div', {
          key: 'sel',
          className: 'kbd-floater',
          style: {
            top: `${Math.max(12, sel.rect.top - 44)}px`,
            left: `${Math.max(12, Math.min(sel.rect.left, (typeof window !== 'undefined' ? window.innerWidth : 1200) - 260))}px`,
          },
          onMouseDown: (event) => event.preventDefault(),
        }, [
          h('button', { key: 'm', type: 'button', className: 'kbd-floater-btn', onClick: () => addMark({ para: sel.para, range: sel.range, quote: sel.quote }) }, '标记这句'),
          h('button', {
            key: 't',
            type: 'button',
            className: 'kbd-floater-btn is-primary',
            onClick: () => addMark({ para: sel.para, range: sel.range, quote: sel.quote, thought: ' ' }),
          }, '标记并写一句'),
          h('button', { key: 'x', type: 'button', className: 'kbd-floater-btn', onClick: () => setSel(null) }, '取消'),
        ]) : null,
        toast ? h('div', { key: 'toast', className: 'kbd-toast' }, toast) : null,
      ])
    }

    // ───────────────────────── 学习 2.0：文章 × 想法 ─────────────────────────

    const STORE_LEARN_POS = 'kbd.learn.positions'

    function pad2(n) {
      return String(n).padStart(2, '0')
    }

    function localDayKey(value) {
      const date = value ? new Date(value) : new Date()
      if (Number.isNaN(date.getTime())) return ''
      return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
    }

    function localClock(value) {
      const date = value ? new Date(value) : null
      if (!date || Number.isNaN(date.getTime())) return ''
      return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
    }

    function dayLabel(key) {
      const today = localDayKey()
      const yesterday = localDayKey(Date.now() - 86400000)
      if (!key) return '更早'
      if (key === today) return '今天'
      if (key === yesterday) return '昨天'
      const [year, month, day] = key.split('-')
      const now = new Date()
      return Number(year) === now.getFullYear() ? `${Number(month)}月${Number(day)}日` : `${year}年${Number(month)}月${Number(day)}日`
    }

    function fmtDateTime(value) {
      const key = localDayKey(value)
      if (!key) return ''
      const clock = localClock(value)
      return key === localDayKey() ? clock : `${dayLabel(key)} ${clock}`
    }

    function groupByDay(items) {
      const groups = []
      for (const item of items || []) {
        const key = localDayKey(item.ingestedAt)
        let group = groups[groups.length - 1]
        if (!group || group.key !== key) {
          group = { key, label: dayLabel(key), items: [] }
          groups.push(group)
        }
        group.items.push(item)
      }
      return groups
    }

    function readPositions() {
      return readStore(STORE_LEARN_POS, {}) || {}
    }

    function writePosition(raw, patch) {
      if (!raw) return
      const all = readPositions()
      all[raw] = { ...(all[raw] || {}), ...patch, at: new Date().toISOString() }
      const keys = Object.keys(all).sort((a, b) => String(all[b].at || '').localeCompare(String(all[a].at || '')))
      const trimmed = {}
      for (const key of keys.slice(0, 30)) trimmed[key] = all[key]
      writeStore(STORE_LEARN_POS, trimmed)
    }

    function LearnDesk({ boot }) {
      const narrow = useNarrow()
      const [compact, setCompact] = useState(() => typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(max-width: 900px)').matches : false)
      useEffect(() => {
        if (!window.matchMedia) return undefined
        const mql = window.matchMedia('(max-width: 900px)')
        const onChange = (event) => setCompact(event.matches)
        mql.addEventListener('change', onChange)
        return () => mql.removeEventListener('change', onChange)
      }, [])

      const saved = useRefLoose(readStore(STORE_LEARN, null) || {})
      const [mode, setMode] = useState(saved.current.mode === 'ideas' ? 'ideas' : 'articles')
      const [status, setStatus] = useState('all')
      const [space, setSpace] = useState('')
      const [query, setQuery] = useState('')
      const [library, setLibrary] = useState(null)
      const [libraryLoading, setLibraryLoading] = useState(false)
      const [ideas, setIdeas] = useState(null)
      const [ideaFilter, setIdeaFilter] = useState('all')
      const [ideaSort, setIdeaSort] = useState('updated')
      const [idea, setIdea] = useState(null)
      const [ideaLoading, setIdeaLoading] = useState(false)
      const [topic, setTopic] = useState(null)
      const [marksOpen, setMarksOpen] = useState(false)
      const [marksData, setMarksData] = useState(null)
      const [article, setArticle] = useState(null)
      const [articleMeta, setArticleMeta] = useState(null)
      const [neighbors, setNeighbors] = useState({ prev: null, next: null })
      const [activeId, setActiveId] = useState(null)
      const [loading, setLoading] = useState(false)
      const [notice, setNotice] = useState(null)
      const [sel, setSel] = useState(null)
      const [toast, setToast] = useState(null)
      const [urlOpen, setUrlOpen] = useState(false)
      const [urlInput, setUrlInput] = useState('')
      const [linkTarget, setLinkTarget] = useState(null)
      const [linkType, setLinkType] = useState('parallel')
      const [linkNote, setLinkNote] = useState('')
      const [linkBusy, setLinkBusy] = useState(false)
      const [mergeOpen, setMergeOpen] = useState(false)
      const [mergeTarget, setMergeTarget] = useState('')
      const [mergeKeep, setMergeKeep] = useState('into')
      const [resume, setResume] = useState(null)
      const readerRef = useRefLoose(null)
      const pendingScroll = useRefLoose(0)
      const scrollTop = useRefLoose(0)
      const userMoved = useRefLoose(false)
      const lastSave = useRefLoose(0)

      const flash = useCallback((text) => {
        setToast(text)
        window.setTimeout(() => setToast((current) => (current === text ? null : current)), 1900)
      }, [])

      const loadLibrary = useCallback(async (patch = {}) => {
        setLibraryLoading(true)
        try {
          const params = new URLSearchParams({
            status: patch.status ?? status,
            space: patch.space ?? space,
            q: patch.q ?? query,
            limit: '60',
            offset: String(patch.offset ?? 0),
          })
          const payload = await api(`/learn/library?${params.toString()}`)
          setLibrary((prev) => {
            const items = patch.offset ? [...(prev?.items || []), ...(payload.items || [])] : (payload.items || [])
            return { ...payload, items }
          })
          if (!patch.offset) {
            const positions = readPositions()
            const latest = Object.entries(positions).sort((a, b) => String(b[1].at || '').localeCompare(String(a[1].at || '')))[0]
            if (latest) {
              const [raw, pos] = latest
              const hit = (payload.items || []).find((item) => item.raw === raw)
              if (hit && hit.state !== 'idea') setResume({ ...hit, scroll: pos.scroll || 0, position: pos })
              else setResume(null)
            }
          }
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        } finally {
          setLibraryLoading(false)
        }
      }, [status, space, query])

      const loadIdeas = useCallback(async () => {
        try {
          const params = new URLSearchParams({ filter: ideaFilter, limit: '80' })
          if (query) params.set('q', query)
          setIdeas(await api(`/learn/ideas?${params.toString()}`))
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        }
      }, [ideaFilter, query])

      useEffect(() => {
        const timer = window.setTimeout(() => loadLibrary(), 220)
        return () => window.clearTimeout(timer)
      }, [loadLibrary])

      useEffect(() => {
        const timer = window.setTimeout(() => loadIdeas(), 220)
        return () => window.clearTimeout(timer)
      }, [loadIdeas])

      const openRaw = useCallback(async (item, options = {}) => {
        if (!item?.raw) return
        setLoading(true)
        setNotice(null)
        try {
          const payload = await api('/learn/open', { method: 'POST', body: { raw: item.raw } })
          setArticle(payload.article)
          setArticleMeta(item)
          setActiveId(options.markId || null)
          setTopic(null)
          setMarksOpen(false)
          if (mode !== 'articles') setMode('articles')
          pendingScroll.current = options.scroll || 0
          scrollTop.current = options.scroll || 0
          writePosition(item.raw, { title: item.title, learning: payload.article.learning, scroll: options.scroll || 0 })
          api(`/learn/library/neighbors?raw=${encodeURIComponent(item.raw)}&status=${status}&space=${encodeURIComponent(space)}&q=${encodeURIComponent(query)}`)
            .then((next) => setNeighbors(next || { prev: null, next: null }))
            .catch(() => setNeighbors({ prev: null, next: null }))
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        } finally {
          setLoading(false)
        }
      }, [mode, status, space, query])

      const openLearning = useCallback(async (learning, markId) => {
        if (!learning) return
        setLoading(true)
        try {
          const payload = await api('/learn/open', { method: 'POST', body: { learning } })
          setArticle(payload.article)
          setArticleMeta({ raw: payload.article.raw, title: payload.article.title, space: payload.article.space, learning })
          setActiveId(markId || null)
          setMode('articles')
          setTopic(null)
          setMarksOpen(false)
          pendingScroll.current = 0
          if (payload.article.raw) writePosition(payload.article.raw, { title: payload.article.title, learning, scroll: 0 })
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        } finally {
          setLoading(false)
        }
      }, [])

      const openUrl = useCallback(async () => {
        const target = String(urlInput || '').trim()
        if (!target) return
        setLoading(true)
        setNotice(null)
        try {
          const payload = await api('/learn/open', { method: 'POST', body: { url: target } })
          setArticle(payload.article)
          setArticleMeta({ raw: payload.article.raw, title: payload.article.title, space: payload.article.space })
          setActiveId(null)
          setUrlOpen(false)
          setMode('articles')
          setTopic(null)
          if (!payload.article.paragraphs.length) setNotice({ kind: 'error', text: '没抽到正文段落，可能是登录墙；先在原文里读，再回来标能抽到的段。' })
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        } finally {
          setLoading(false)
        }
      }, [urlInput])

      const openIdea = useCallback(async (id) => {
        if (!id) return
        setIdeaLoading(true)
        setTopic(null)
        setMarksOpen(false)
        try {
          setIdea(await api(`/learn/idea?id=${encodeURIComponent(id)}`))
          if (mode !== 'ideas') setMode('ideas')
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        } finally {
          setIdeaLoading(false)
        }
      }, [mode])

      const openTopic = useCallback(async (key) => {
        if (!key) return
        try {
          setTopic(await api(`/learn/idea/topic?topic=${encodeURIComponent(key)}`))
          setMode('ideas')
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        }
      }, [])

      const openAllMarks = useCallback(async () => {
        try {
          setMarksData(await api('/learn/marks?status=all&limit=100'))
          setMarksOpen(true)
          setTopic(null)
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        }
      }, [])

      // 恢复上次：优先文章，其次想法。
      useEffect(() => {
        const state = saved.current || {}
        if (state.raw) {
          const positions = readPositions()
          const pos = positions[state.raw] || {}
          openRaw({ raw: state.raw, title: pos.title || state.raw }, { scroll: Number(pos.scroll) || 0 }).then(() => {})
        } else if (state.ideaId) {
          openIdea(state.ideaId)
        }
      }, [])

      useEffect(() => {
        if (!article || !pendingScroll.current) return undefined
        const target = pendingScroll.current
        pendingScroll.current = 0
        let alive = true
        const apply = () => {
          const el = readerRef.current
          if (!alive || !el || userMoved.current) return
          el.scrollTop = Math.min(target, Math.max(0, el.scrollHeight - el.clientHeight))
          scrollTop.current = el.scrollTop
        }
        const frame = window.requestAnimationFrame(apply)
        const timers = [240, 720].map((ms) => window.setTimeout(apply, ms))
        return () => {
          alive = false
          window.cancelAnimationFrame(frame)
          timers.forEach((timer) => window.clearTimeout(timer))
        }
      }, [article])

      useEffect(() => {
        writeStore(STORE_LEARN, {
          mode,
          raw: article?.raw || null,
          learning: article?.learning || null,
          ideaId: mode === 'ideas' ? (idea?.idea?.id || null) : null,
        })
      }, [mode, article, idea])

      const applyArticle = useCallback((next, { openId } = {}) => {
        setArticle(next)
        if (openId !== undefined) setActiveId(openId)
        setSel(null)
        pendingScroll.current = 0
        scrollTop.current = 0
        if (readerRef.current) readerRef.current.scrollTop = 0
      }, [])

      async function addMark({ para, range, quote, thought }) {
        if (!article) return null
        try {
          const payload = await api('/learn/mark', {
            method: 'POST',
            body: {
              url: article.url,
              raw: articleMeta?.raw || article.raw || undefined,
              title: article.title,
              paragraphs: article.paragraphs,
              space: article.space,
              para,
              range: range || null,
              quote: quote || '',
              thought: thought || '',
            },
          })
          applyArticle(payload.article, { openId: payload.mark.id })
          setSel(null)
          flash(payload.created ? '已标记，原文已进 00 raw，摘要稍后自动补' : '已标记')
          loadLibrary()
          return payload.mark
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
          return null
        }
      }

      async function deleteMark(mark) {
        if (!article) return
        if (!window.confirm('删掉这条标记？它下面的讨论和观点会一起消失，原文不动。')) return
        try {
          await api('/learn/mark', { method: 'DELETE', body: { learning: article.learning, markId: mark.id } })
          const reopened = await api('/learn/open', { method: 'POST', body: { learning: article.learning } })
          applyArticle(reopened.article, { openId: null })
          loadLibrary()
          loadIdeas()
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        }
      }

      async function queueIngest() {
        if (!article?.learning) return
        try {
          const payload = await api('/learn/ingest', { method: 'POST', body: { learning: article.learning } })
          setArticle((current) => (current ? { ...current, ingest: payload.ingest } : current))
          flash('已排队，摘要和概念页会自动补上')
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        }
      }

      function onReaderMouseUp() {
        if (!readerRef.current) return
        const picked = selectionOf(readerRef.current)
        if (picked) setSel(picked)
      }

      function paraClick(index) {
        const selection = window.getSelection()
        if (selection && !selection.isCollapsed) return
        if (!article) return
        const existing = (article.marks || []).find((mark) => mark.para === index)
        if (existing) {
          setActiveId(existing.id)
          return
        }
        addMark({ para: index })
      }

      const markedByPara = useMemo(() => {
        const map = new Map()
        for (const mark of article?.marks || []) {
          if (!map.has(mark.para)) map.set(mark.para, [])
          map.get(mark.para).push(mark)
        }
        return map
      }, [article])

      const activeMark = useMemo(() => (article?.marks || []).find((mark) => mark.id === activeId) || null, [article, activeId])
      const item = (library?.items || []).find((row) => row.raw === (articleMeta?.raw || article?.raw))
      const currentState = item?.state || (article?.marks?.length ? 'reading' : 'new')
      const groups = useMemo(() => groupByDay(library?.items || []), [library])
      const sortedIdeas = useMemo(() => {
        const list = [...(ideas?.items || [])]
        if (ideaSort === 'evidence') list.sort((a, b) => b.evidence - a.evidence || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
        return list
      }, [ideas, ideaSort])

      // ── 左栏 ──
      const railHead = h('div', { key: 'h', className: 'kbd-desk-rail-head' }, [
        h('div', { key: 't', className: 'kbd-desk-rail-title' }, [
          h('h2', { key: 'x' }, '学习'),
          h('button', { key: 'a', type: 'button', className: 'kbd-desk-add', onClick: () => setUrlOpen((value) => !value) }, urlOpen ? '收起' : '＋ 粘链接'),
        ]),
        h('div', { key: 'seg', className: 'kbd-desk-seg' }, [
          h('button', { key: 'a', type: 'button', className: mode === 'articles' ? 'is-on' : '', onClick: () => setMode('articles') }, ['文章 ', h('span', { key: 'n' }, library?.counts?.all || '')]),
          h('button', { key: 'i', type: 'button', className: mode === 'ideas' ? 'is-on' : '', onClick: () => setMode('ideas') }, ['想法 ', h('span', { key: 'n' }, ideas?.total || '')]),
        ]),
        urlOpen ? h('div', { key: 'u', className: 'kbd-desk-url' }, [
          h('input', {
            key: 'i',
            className: 'kbd-input',
            value: urlInput,
            placeholder: '粘贴要读的链接',
            onChange: (event) => setUrlInput(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Enter') openUrl() },
          }),
          h(Btn, { key: 'b', size: 'sm', kind: 'primary', onClick: openUrl, disabled: loading || !urlInput.trim() }, loading ? '…' : '打开'),
        ]) : null,
        h('div', { key: 's', className: 'kbd-desk-search' }, h('input', {
          value: query,
          placeholder: mode === 'articles' ? '搜索标题、作者、来源' : '搜索想法、证据',
          onChange: (event) => setQuery(event.target.value),
        })),
        mode === 'articles'
          ? h('div', { key: 'f', className: 'kbd-desk-filters' }, [
            h('div', { key: 'c', className: 'kbd-desk-chips' }, [
              ['all', '全部'], ['new', '未读'], ['reading', '在读'], ['idea', '有想法'],
            ].map(([key, label]) => h('button', {
              key,
              type: 'button',
              className: `kbd-desk-chip${status === key ? ' is-on' : ''}`,
              onClick: () => setStatus(key),
            }, [label, key !== 'all' ? h('span', { key: 'n' }, library?.counts?.[key] ?? '') : null]))),
            h('select', {
              key: 'sp',
              className: 'kbd-desk-space',
              value: space,
              onChange: (event) => setSpace(event.target.value),
            }, [h('option', { key: '', value: '' }, '全部空间'), ...(library?.spaces || []).map((name) => h('option', { key: name, value: name }, name))]),
          ])
          : h('div', { key: 'f', className: 'kbd-desk-filters' }, [
            h('div', { key: 'c', className: 'kbd-desk-chips' }, [
              ['all', '全部'], ['seed', '萌芽'], ['grown', '生长'], ['archived', '归档'],
            ].map(([key, label]) => h('button', {
              key,
              type: 'button',
              className: `kbd-desk-chip${ideaFilter === key ? ' is-on' : ''}`,
              onClick: () => setIdeaFilter(key),
            }, label))),
            h('button', { key: 's', type: 'button', className: 'kbd-desk-sort', onClick: () => setIdeaSort((value) => (value === 'updated' ? 'evidence' : 'updated')) }, ideaSort === 'updated' ? '最近更新 ▾' : '证据最多 ▾'),
          ]),
      ])

      const articleList = h('div', { key: 'list', className: 'kbd-desk-scroll' }, [
        resume ? h('button', {
          key: 'resume',
          type: 'button',
          className: 'kbd-desk-resume',
          onClick: () => openRaw(resume, { scroll: resume.scroll || 0 }),
        }, [
          h('span', { key: 'l', className: 'kbd-desk-resume-label' }, '继续读'),
          h('span', { key: 't', className: 'kbd-desk-resume-title' }, resume.title),
          h('span', { key: 'm', className: 'kbd-desk-resume-meta' }, `${resume.counts?.marks || 0} 条标记 · ${fmtDateTime(resume.ingestedAt)}`),
        ]) : null,
        groups.length
          ? groups.map((group) => h('div', { key: group.key, className: 'kbd-desk-group' }, [
            h('div', { key: 'h', className: 'kbd-desk-group-head' }, [h('span', { key: 'l' }, group.label), h('span', { key: 'n' }, `${group.items.length} 篇`)]),
            ...group.items.map((row) => h('button', {
              key: row.raw,
              type: 'button',
              className: `kbd-desk-row${(articleMeta?.raw || article?.raw) === row.raw ? ' is-active' : ''}`,
              onClick: () => openRaw(row),
            }, [
              h('span', { key: 'g', className: `kbd-desk-glyph is-${row.state}` }, row.state === 'idea' ? '◆' : row.state === 'reading' ? '●' : '·'),
              h('span', { key: 'm', className: 'kbd-desk-row-main' }, [
                h('span', { key: 't', className: 'kbd-desk-row-title' }, row.title),
                h('span', { key: 'x', className: 'kbd-desk-row-meta' }, [
                  localClock(row.ingestedAt),
                  row.space,
                  row.counts?.marks ? `${row.counts.marks} 标记` : '',
                  row.counts?.ideas ? `${row.counts.ideas} 想法` : '',
                ].filter(Boolean).join(' · ')),
              ]),
            ])),
          ]))
          : h('div', { key: 'e', className: 'kbd-desk-empty' }, libraryLoading ? '在读索引…' : '这个筛选下没有文章。'),
        library && library.total > (library.items || []).length
          ? h('button', { key: 'more', type: 'button', className: 'kbd-desk-more', onClick: () => loadLibrary({ offset: (library.items || []).length }) }, `加载更早 · 还有 ${library.total - (library.items || []).length} 篇`)
          : null,
      ])

      const ideaList = h('div', { key: 'list', className: 'kbd-desk-scroll' }, [
        h('button', { key: 'marks', type: 'button', className: 'kbd-desk-allmarks', onClick: openAllMarks }, [
          h('span', { key: 't' }, '全部标记'), h('em', { key: 'e' }, '过渡入口'),
        ]),
        sortedIdeas.length
          ? sortedIdeas.map((row) => h('button', {
            key: row.id,
            type: 'button',
            className: `kbd-desk-idea-card${idea?.idea?.id === row.id ? ' is-active' : ''}`,
            onClick: () => openIdea(row.id),
          }, [
            h('span', { key: 'h', className: 'kbd-desk-idea-line' }, [
              h('span', { key: 's', className: `kbd-desk-glyph is-${row.seed ? 'new' : 'idea'}` }, row.seed ? '○' : '◆'),
              h('span', { key: 't', className: 'kbd-desk-idea-title' }, row.statement),
            ]),
            h('span', { key: 'm', className: 'kbd-desk-row-meta' }, `${row.evidence} 篇证据 · ${fmtDateTime(row.updatedAt)} · ${(row.topics || []).map((topic) => topic.title).join(' / ') || '未挂主题'}`),
            row.latest ? h('span', { key: 'l', className: 'kbd-desk-idea-latest' }, `最新：${row.latest.quote || row.latest.claim || ''}`) : null,
          ]))
          : h('div', { key: 'e', className: 'kbd-desk-empty' }, '还没有想法。读到有感觉的段落，写一句或收成观点。'),
      ])

      const rail = h('aside', { key: 'rail', className: 'kbd-desk-rail' }, [railHead, mode === 'articles' ? articleList : ideaList])

      // ── 阅读 ──
      const reader = article
        ? h('section', { key: 'reader', className: 'kbd-reader kbd-desk-reader' }, [
          h('div', { key: 'h', className: 'kbd-reader-head' }, [
            h('div', { key: 't', className: 'kbd-reader-main' }, [
              h('div', { key: 'k', className: 'kbd-desk-kicker' }, `${article.space || ''} · ${articleMeta?.ingestedAt ? `摄入 ${fmtDateTime(articleMeta.ingestedAt)}` : '学习文件'}`),
              h('div', { key: 'ti', className: 'kbd-reader-title' }, article.title),
              h('div', { key: 'm', className: 'kbd-small kbd-muted' }, [
                `${(article.marks || []).length} 条标记`,
                currentState === 'idea' ? `${(article.marks || []).filter((mark) => mark.idea).length} 个想法` : '',
                article.ingest?.status ? (INGEST_LABEL[article.ingest.status] || article.ingest.status) : '',
                article.ingest?.summary ? '摘要已写' : '',
              ].filter(Boolean).join(' · ')),
            ]),
            h('div', { key: 'a', className: 'kbd-pills' }, [
              article.url ? h(Pill, { key: 'w', onClick: () => window.open(article.url, '_blank', 'noreferrer') }, '原文 ↗') : null,
              article.ingest?.summary ? h(Pill, { key: 's', onClick: () => window.open(`/kb-desk/api/file?path=${encodeURIComponent(article.ingest.summary)}`, '_blank', 'noreferrer') }, '摘要') : null,
              article.raw && !article.ingest?.summary ? h(Pill, { key: 'q', tone: 'brand', onClick: queueIngest }, article.ingest?.status === 'failed' ? '重试摄入' : '排队摄入') : null,
              compact ? h(Pill, { key: 'b', onClick: () => { setArticle(null); setArticleMeta(null); setActiveId(null) } }, '← 列表') : null,
            ]),
          ]),
          h('div', {
            key: 'body',
            className: 'kbd-read-scroll',
            ref: readerRef,
            onMouseUp: onReaderMouseUp,
            onScroll: () => {
              const el = readerRef.current
              if (!el) return
              scrollTop.current = el.scrollTop
              const now = Date.now()
              if (now - lastSave.current < 600) return
              lastSave.current = now
              writePosition(articleMeta?.raw || article.raw, { scroll: el.scrollTop, title: article.title, learning: article.learning })
            },
            onWheel: () => { userMoved.current = true },
            onTouchStart: () => { userMoved.current = true },
            onKeyDown: () => { userMoved.current = true },
          }, (article.paragraphs || []).map((line, index) => {
            const image = imageOf(line)
            if (image) return h(ArticleImage, { key: index, src: image.url, alt: image.alt, articleUrl: article.url })
            const marks = markedByPara.get(index) || []
            const classes = ['kbd-para']
            if (marks.length) classes.push('is-marked')
            if (marks.some((mark) => mark.id === activeId)) classes.push('is-active')
            return h('p', {
              key: index,
              className: classes.join(' '),
              'data-para': index,
              onClick: () => paraClick(index),
              title: marks.length ? '这条已标记，点开看讨论' : '点一下标记这一段（可先划选句子）',
            }, [
              line,
              marks.length ? h('span', { key: 'b', className: 'kbd-para-marks' }, marks.map((mark) => h('span', {
                key: mark.id,
                className: `kbd-para-mark is-${mark.status}`,
                title: mark.claim || clip(mark.quote, 40),
              }, mark.status === 'concluded' ? '◆' : mark.status === 'discussing' ? '●' : '○'))) : null,
            ])
          })),
          h('div', { key: 'pager', className: 'kbd-desk-pager' }, [
            h('button', { key: 'p', type: 'button', disabled: !neighbors.prev, onClick: () => neighbors.prev && openRaw(neighbors.prev) }, [h('span', { key: 'k' }, '← 上一篇'), h('span', { key: 'v' }, neighbors.prev?.title || '到头了')]),
            h('button', { key: 'n', type: 'button', disabled: !neighbors.next, onClick: () => neighbors.next && openRaw(neighbors.next) }, [h('span', { key: 'k' }, '下一篇 →'), h('span', { key: 'v' }, neighbors.next?.title || '到头了')]),
          ]),
        ])
        : h('section', { key: 'empty', className: 'kbd-desk-main-empty' }, [
          h(Empty, { key: 'e' }, mode === 'articles' ? '从左边选一篇，或粘一个链接进来。' : '从左边选一个想法，或点主题看同一主题下的判断。'),
          compact ? h('button', { key: 'b', type: 'button', className: 'kbd-desk-mobile-back', onClick: () => { setMode('articles') } }, '← 最近摄入') : null,
        ])

      // ── 想法详情 ──
      const ideaDetail = idea
        ? h('section', { key: 'idea', className: 'kbd-desk-idea' }, [
          h('div', { key: 'h', className: 'kbd-desk-idea-head' }, [
            h('button', { key: 'b', type: 'button', className: 'kbd-link', onClick: () => { setIdea(null); setMode('ideas') } }, compact ? '← 想法' : '← 全部想法'),
            h('div', { key: 'a', className: 'kbd-pills' }, [
              h(Btn, { key: 'e', size: 'sm', onClick: () => setIdea((prev) => ({ ...prev, editing: !prev.editing })) }, '编辑判断'),
              h(Btn, { key: 'm', size: 'sm', onClick: () => { setMergeOpen(true); setMergeTarget(''); setMergeKeep('into') } }, '合并'),
              h(Btn, { key: 'a', size: 'sm', onClick: async () => {
                try {
                  await api('/learn/idea', { method: 'PATCH', body: { id: idea.idea.id, status: idea.idea.status === 'archived' ? 'active' : 'archived' } })
                  if (idea.idea.status !== 'archived') { setIdea(null); setNotice({ kind: 'ok', text: '已归档' }) }
                  else await openIdea(idea.idea.id)
                  loadIdeas()
                } catch (error) { setNotice({ kind: 'error', text: error.message }) }
              } }, idea.idea.status === 'archived' ? '恢复' : '归档'),
            ]),
          ]),
          idea.editing
            ? h('div', { key: 'edit', className: 'kbd-desk-edit' }, [
              h('textarea', { key: 't', className: 'kbd-textarea', rows: 2, value: idea.idea.statement, onChange: (event) => setIdea((prev) => ({ ...prev, editText: event.target.value })) }),
              h('div', { key: 'b', className: 'kbd-pills' }, [
                h(Btn, { key: 's', size: 'sm', kind: 'primary', onClick: async () => {
                  try {
                    await api('/learn/idea', { method: 'PATCH', body: { id: idea.idea.id, statement: idea.editText ?? idea.idea.statement } })
                    setIdea((prev) => ({ ...prev, editing: false }))
                    await openIdea(idea.idea.id)
                    loadIdeas()
                  } catch (error) { setNotice({ kind: 'error', text: error.message }) }
                } }, '保存'),
                h(Btn, { key: 'c', size: 'sm', onClick: () => setIdea((prev) => ({ ...prev, editing: false })) }, '取消'),
              ]),
            ])
            : h('h1', { key: 't', className: 'kbd-desk-statement' }, idea.idea.statement),
          h('div', { key: 'm', className: 'kbd-desk-idea-meta' }, [
            `${idea.idea.evidence || 0} 篇证据 · ${idea.idea.sources || 0} 篇来源 · ${fmtDateTime(idea.idea.updatedAt || idea.idea.updated)}`,
            idea.idea.seed ? ' · 萌芽' : ' · 生长中',
          ].join('')),
          h('div', { key: 'topics', className: 'kbd-desk-topics' }, (idea.idea.topics || []).map((topic) => h('button', {
            key: topic.key,
            type: 'button',
            className: 'kbd-desk-topic',
            onClick: () => openTopic(topic.key),
          }, topic.title))),
          idea.idea.seed ? h('div', { key: 'seed', className: 'kbd-desk-seed' }, '这还是一个未成形的想法。继续读、继续写，或者从标记线程里把它收成一句判断。') : null,
          h('div', { key: 'evh', className: 'kbd-desk-section' }, '证据链 · 按时间倒序'),
          h('div', { key: 'ev', className: 'kbd-desk-evidence' }, (idea.evidence || []).length
            ? idea.evidence.map((ev) => h('div', { key: ev.id, className: 'kbd-desk-ev' }, [
              h('div', { key: 'h', className: 'kbd-desk-ev-head' }, [String(ev.createdAt || '').slice(0, 10), ' · ', ev.article || '']),
              h('blockquote', { key: 'q' }, `「${ev.quote}」`),
              ev.thought ? h('div', { key: 't', className: 'kbd-desk-ev-thought' }, `我的想法：${ev.thought}`) : null,
              ev.claim ? h('div', { key: 'c', className: 'kbd-desk-ev-claim' }, `◆ ${ev.claim}`) : null,
              h('button', { key: 'o', type: 'button', className: 'kbd-link', onClick: () => openLearning(ev.learning, ev.id) }, '回到原文 →'),
            ]))
            : h(Empty, { key: 'e' }, '还没有证据。先去文章里标一段。')),
          (idea.versions || []).length > 1
            ? h('div', { key: 'v', className: 'kbd-desk-versions' }, [
              h('div', { key: 'l', className: 'kbd-desk-section' }, '想法的变化'),
              ...idea.versions.map((version, index) => h('div', { key: index, className: 'kbd-desk-version' }, [String(version.date || '').slice(0, 10), ' ', version.text])),
            ])
            : null,
        ])
        : null

      const topicView = topic
        ? h('section', { key: 'topic', className: 'kbd-desk-idea' }, [
          h('div', { key: 'h', className: 'kbd-desk-idea-head' }, [
            h('button', { key: 'b', type: 'button', className: 'kbd-link', onClick: () => setTopic(null) }, '← 想法'),
            h('span', { key: 'c', className: 'kbd-small kbd-muted' }, `${topic.count} 个想法`),
          ]),
          h('div', { key: 'k', className: 'kbd-desk-kicker' }, `主题 · ${topic.topic?.space || ''}`),
          h('h1', { key: 't', className: 'kbd-desk-statement' }, topic.topic?.title || ''),
          topic.topic?.definition ? h('p', { key: 'd', className: 'kbd-desk-topic-def' }, topic.topic.definition) : null,
          h('div', { key: 's', className: 'kbd-desk-section' }, '共识 · 彼此支撑'),
          (topic.consensus || []).length
            ? topic.consensus.map((line, index) => h('div', { key: index, className: 'kbd-desk-topic-row' }, [line.a, ' ↔ ', line.b]))
            : h('div', { key: 'e', className: 'kbd-desk-muted-line' }, '还没有形成共识。'),
          h('div', { key: 'cf', className: 'kbd-desk-section' }, '分歧 · 需要回看'),
          (topic.conflicts || []).length
            ? topic.conflicts.map((line, index) => h('div', { key: index, className: 'kbd-desk-conflict' }, [
              h('div', { key: 'a' }, `${line.a}  VS  ${line.b}`),
              h('p', { key: 'n' }, line.note),
            ]))
            : h('div', { key: 'e', className: 'kbd-desk-muted-line' }, '暂无冲突。'),
          h('div', { key: 'o', className: 'kbd-desk-section' }, '还没回答'),
          (topic.open || []).length
            ? topic.open.map((line) => h('div', { key: line.id, className: 'kbd-desk-open' }, `？ ${line.statement}`))
            : h('div', { key: 'e', className: 'kbd-desk-muted-line' }, '没有悬着的问题。'),
          h('div', { key: 'all', className: 'kbd-desk-section' }, '全部想法'),
          ...(topic.ideas || []).map((row) => h('button', { key: row.id, type: 'button', className: 'kbd-desk-topic-idea', onClick: () => openIdea(row.id) }, [
            h('span', { key: 't' }, row.statement),
            h('span', { key: 'm' }, `${row.evidence} 条证据`),
          ])),
        ])
        : null

      const marksView = marksOpen
        ? h('section', { key: 'marks', className: 'kbd-desk-idea' }, [
          h('div', { key: 'h', className: 'kbd-desk-idea-head' }, [
            h('button', { key: 'b', type: 'button', className: 'kbd-link', onClick: () => setMarksOpen(false) }, '← 想法'),
            h('span', { key: 'c', className: 'kbd-small kbd-muted' }, `${marksData?.total || 0} 条标记`),
          ]),
          h('div', { key: 'k', className: 'kbd-desk-kicker' }, '全部标记 · 过渡入口'),
          h('h1', { key: 't', className: 'kbd-desk-statement' }, '所有标记，按文章分组'),
          marksData?.groups?.length
            ? marksData.groups.map((group) => h('div', { key: group.path, className: 'kbd-desk-mark-group' }, [
              h('div', { key: 'h', className: 'kbd-desk-mark-group-head' }, [group.title, h('span', { key: 'c' }, `${group.marks.length} 条`)]),
              ...group.marks.map((mark) => h('button', {
                key: mark.id,
                type: 'button',
                className: 'kbd-desk-mark-row',
                onClick: () => openLearning(group.path, mark.id),
              }, [
                h('span', { key: 'q' }, `「${clip(mark.quote, 80)}」`),
                h('span', { key: 'm' }, `${MARK_LABEL[mark.status] || mark.status}${mark.claim ? ` · ${clip(mark.claim, 40)}` : ''}`),
              ])),
            ]))
            : h(Empty, { key: 'e' }, '还没有标记。'),
        ])
        : null

      const center = marksOpen ? marksView : topicView || (mode === 'ideas' ? (ideaLoading ? h('div', { key: 'l', className: 'kbd-loading' }, '在读想法…') : ideaDetail || h('div', { key: 'e', className: 'kbd-desk-main-empty' }, h(Empty, null, '从左边选一个想法。'))) : reader)

      // ── 右栏 ──
      const side = mode === 'articles'
        ? h('aside', { key: 'side', className: `kbd-learn-side kbd-desk-side${activeMark ? ' is-thread' : ''}` }, [
          activeMark
            ? h(LearnThread, {
              key: activeMark.id,
              article,
              mark: activeMark,
              narrow,
              onClose: () => setActiveId(null),
              onArticle: (next) => { applyArticle(next); loadLibrary(); loadIdeas() },
              onDelete: () => deleteMark(activeMark),
              onFlash: flash,
            })
            : h(LearnSideList, { key: 'list', article, onOpen: (markId) => setActiveId(markId) }),
        ])
        : idea && !topic && !marksOpen
          ? h('aside', { key: 'side', className: 'kbd-learn-side kbd-desk-side' }, [
            h('div', { key: 'h', className: 'kbd-desk-side-head' }, [h('h3', { key: 't' }, '相关想法'), h('span', { key: 'c' }, `${idea.links.length} 条连线`)]),
            ...idea.links.map((link) => h('div', { key: link.id, className: 'kbd-desk-link-row' }, [
              h('button', { key: 'm', type: 'button', className: 'kbd-desk-link-main', onClick: () => openIdea(link.id) }, [
                h('span', { key: 'b', className: `kbd-desk-rel is-${link.type}` }, link.label),
                h('span', { key: 's', className: 'kbd-desk-link-statement' }, link.statement),
                link.note ? h('span', { key: 'n', className: 'kbd-desk-link-note' }, link.note) : null,
              ]),
              h('button', { key: 'x', type: 'button', className: 'kbd-desk-unlink', title: '断开这条关联', onClick: async () => {
                try {
                  await api('/learn/idea/link', { method: 'DELETE', body: { from: idea.idea.id, to: link.id } })
                  await openIdea(idea.idea.id)
                  loadIdeas()
                } catch (error) { setNotice({ kind: 'error', text: error.message }) }
              } }, '×'),
            ])),
            h(Btn, { key: 'add', size: 'sm', onClick: () => { setLinkTarget({ id: '__pick__', statement: '' }); setLinkType('parallel'); setLinkNote('') } }, '＋ 建立关联'),
            h('div', { key: 'ph', className: 'kbd-desk-side-head' }, [h('h3', { key: 't' }, '同主题 · 未连线'), h('span', { key: 'c' }, `${idea.peers.length}`)]),
            ...idea.peers.map((peer) => h('button', { key: peer.id, type: 'button', className: 'kbd-desk-link-row', onClick: () => { setLinkTarget({ id: peer.id, statement: peer.statement }); setLinkType('parallel'); setLinkNote('') } }, [
              h('span', { key: 's', className: 'kbd-desk-link-statement' }, peer.statement),
              h('span', { key: 'm', className: 'kbd-desk-link-note' }, `${peer.evidence} 条证据 · ＋ 连线`),
            ])),
            idea.peers.length ? null : h('div', { key: 'pe', className: 'kbd-desk-muted-line' }, '同主题的想法都连过了。'),
            h('div', { key: 'sh', className: 'kbd-desk-side-head' }, [h('h3', { key: 't' }, '证据来源')]),
            ...idea.sources.map((source) => h('div', { key: source.learning, className: 'kbd-desk-source-row' }, [source.title, h('span', { key: 'd' }, source.date)])),
            h('div', { key: 'th', className: 'kbd-desk-side-head' }, [h('h3', { key: 't' }, '主题')]),
            ...idea.idea.topics.map((topic) => h('button', { key: topic.key, type: 'button', className: 'kbd-desk-topic', onClick: () => openTopic(topic.key) }, topic.title)),
          ])
          : null

      const linkCandidates = linkTarget?.id === '__pick__' && idea
        ? (ideas?.items || []).filter((row) => row.id !== idea.idea.id && !(idea.links || []).some((link) => link.id === row.id))
        : []
      const linkDialog = linkTarget
        ? h('div', { key: 'link', className: 'kbd-desk-dialog-wrap' }, [
          h('div', { key: 'b', className: 'kbd-desk-dialog-back', onClick: () => setLinkTarget(null) }),
          h('div', { key: 'd', className: 'kbd-desk-dialog' }, [
            h('div', { key: 'k', className: 'kbd-desk-kicker' }, '建立关联'),
            h('h3', { key: 't' }, linkTarget.id === '__pick__' ? '和哪条想法有关？' : `和「${clip(linkTarget.statement, 50)}」怎么相关？`),
            linkTarget.id === '__pick__' ? h('div', { key: 'pick', className: 'kbd-desk-pick-list' }, linkCandidates.length
              ? linkCandidates.map((row) => h('button', { key: row.id, type: 'button', className: 'kbd-desk-pick-row', onClick: () => setLinkTarget({ id: row.id, statement: row.statement }) }, [
                h('span', { key: 't' }, row.statement),
                h('span', { key: 'm' }, `${row.evidence} 篇证据 · ${(row.topics || []).map((topic) => topic.title).join(' / ')}`),
              ]))
              : h('div', { key: 'e', className: 'kbd-desk-muted-line' }, '没有可连的候选。')) : null,
            linkTarget.id !== '__pick__' ? h('div', { key: 'types', className: 'kbd-desk-types' }, [
              ['supports', '支撑', '两条判断可以同时成立'],
              ['contradicts', '冲突', '不能同时为真，必须写冲突点'],
              ['refines', '演进', '它是我的上一版，被这条收窄'],
              ['depends', '前提', '它成立，这条才成立'],
              ['parallel', '并列', '同主题不同切面，暂不判断'],
            ].map(([key, label, hint]) => h('button', {
              key,
              type: 'button',
              className: `kbd-desk-type${linkType === key ? ' is-on' : ''}`,
              onClick: () => setLinkType(key),
            }, [h('b', { key: 'b' }, label), h('span', { key: 's' }, hint)]))) : null,
            linkTarget.id !== '__pick__' && linkType === 'contradicts' ? h('textarea', {
              key: 'n',
              className: 'kbd-textarea',
              rows: 3,
              value: linkNote,
              placeholder: '一句话说明为什么不能同时成立',
              onChange: (event) => setLinkNote(event.target.value),
            }) : null,
            linkTarget.id !== '__pick__' ? h('div', { key: 'a', className: 'kbd-pills' }, [
              h(Btn, { key: 's', size: 'sm', kind: 'primary', disabled: linkBusy || (linkType === 'contradicts' && !linkNote.trim()), onClick: async () => {
                setLinkBusy(true)
                try {
                  await api('/learn/idea/link', { method: 'POST', body: { from: idea.idea.id, to: linkTarget.id, type: linkType, note: linkNote.trim() } })
                  setLinkTarget(null)
                  await openIdea(idea.idea.id)
                  loadIdeas()
                  flash('关联已建立')
                } catch (error) {
                  setNotice({ kind: 'error', text: error.message })
                } finally {
                  setLinkBusy(false)
                }
              } }, linkBusy ? '保存中…' : '保存关联'),
              h(Btn, { key: 'c', size: 'sm', onClick: () => setLinkTarget(null) }, '取消'),
            ]) : h('div', { key: 'a', className: 'kbd-pills' }, [h(Btn, { key: 'c', size: 'sm', onClick: () => setLinkTarget(null) }, '取消')]),
          ]),
        ])
        : null

      const mergeDialog = mergeOpen && idea
        ? h('div', { key: 'merge', className: 'kbd-desk-dialog-wrap' }, [
          h('div', { key: 'b', className: 'kbd-desk-dialog-back', onClick: () => setMergeOpen(false) }),
          h('div', { key: 'd', className: 'kbd-desk-dialog' }, [
            h('div', { key: 'k', className: 'kbd-desk-kicker' }, '合并想法'),
            h('h3', { key: 't' }, '并到哪个想法？'),
            h('div', { key: 'l', className: 'kbd-desk-pick-list' }, (ideas?.items || []).filter((row) => row.id !== idea.idea.id).map((row) => h('button', {
              key: row.id,
              type: 'button',
              className: `kbd-desk-pick-row${mergeTarget === row.id ? ' is-on' : ''}`,
              onClick: () => setMergeTarget(row.id),
            }, [h('span', { key: 't' }, row.statement), h('span', { key: 'm' }, `${row.evidence} 篇证据`)]))),
            mergeTarget ? h('div', { key: 'k', className: 'kbd-pills' }, [
              h(Btn, { key: 'a', size: 'sm', kind: mergeKeep === 'into' ? 'primary' : 'ghost', onClick: () => setMergeKeep('into') }, '保留目标判断'),
              h(Btn, { key: 'b', size: 'sm', kind: mergeKeep === 'from' ? 'primary' : 'ghost', onClick: () => setMergeKeep('from') }, '保留当前判断'),
            ]) : null,
            h('div', { key: 'a', className: 'kbd-pills' }, [
              h(Btn, { key: 's', size: 'sm', kind: 'primary', disabled: !mergeTarget, onClick: async () => {
                try {
                  await api('/learn/idea/merge', { method: 'POST', body: { from: idea.idea.id, into: mergeTarget, keep: mergeKeep } })
                  setMergeOpen(false)
                  await openIdea(mergeTarget)
                  loadIdeas()
                  flash('已合并')
                } catch (error) { setNotice({ kind: 'error', text: error.message }) }
              } }, '合并'),
              h(Btn, { key: 'c', size: 'sm', onClick: () => setMergeOpen(false) }, '取消'),
            ]),
          ]),
        ])
        : null

      return h('div', { className: `kbd-tab kbd-desk${compact && (article || idea || topic || marksOpen) ? ' has-detail' : ''}` }, [
        notice ? h(Notice, { key: 'n', kind: notice.kind === 'ok' ? 'ok' : 'error', onClose: () => setNotice(null) }, notice.text) : null,
        h('div', { key: 'grid', className: 'kbd-desk-grid' }, [rail, h('div', { key: 'center', className: 'kbd-desk-center' }, center), side]),
        narrow && (article || idea) ? null : null,
        sel ? h('div', {
          key: 'sel',
          className: 'kbd-floater',
          style: {
            top: `${Math.max(12, sel.rect.top - 44)}px`,
            left: `${Math.max(12, Math.min(sel.rect.left, (typeof window !== 'undefined' ? window.innerWidth : 1200) - 260))}px`,
          },
          onMouseDown: (event) => event.preventDefault(),
        }, [
          h('button', { key: 'm', type: 'button', className: 'kbd-floater-btn', onClick: () => addMark({ para: sel.para, range: sel.range, quote: sel.quote }) }, '标记这句'),
          h('button', { key: 't', type: 'button', className: 'kbd-floater-btn is-primary', onClick: () => addMark({ para: sel.para, range: sel.range, quote: sel.quote, thought: ' ' }) }, '标记并写一句'),
          h('button', { key: 'x', type: 'button', className: 'kbd-floater-btn', onClick: () => setSel(null) }, '取消'),
        ]) : null,
        linkDialog,
        mergeDialog,
        toast ? h('div', { key: 'toast', className: 'kbd-toast' }, toast) : null,
      ])
    }

    function LearnSideList({ article, onOpen }) {
      if (!article) return h('div', { className: 'kbd-learn-side-empty' }, h(Empty, null, '左边打开一篇，这里显示它的标记。'))
      const marks = article.marks || []
      if (!marks.length) {
        return h('div', { className: 'kbd-learn-side-empty' }, h(Empty, null, '还没有标记。左边点一段，或者先划选一句。'))
      }
      const open = marks.filter((mark) => mark.status !== 'concluded')
      const ideaCount = new Set(marks.map((mark) => mark.idea).filter(Boolean)).size
      return h('div', { className: 'kbd-learn-side-inner' }, [
        h('div', { key: 'h', className: 'kbd-pane-head' }, [
          h('span', { key: 't' }, `这篇的想法`),
          h('span', { key: 'c', className: 'kbd-small kbd-muted' }, `${marks.length} 条标记${ideaCount ? ` · ${ideaCount} 个想法` : ''}`),
        ]),
        h('div', { key: 'l', className: 'kbd-pane-scroll' }, marks.map((mark) => h('button', {
          key: mark.id,
          type: 'button',
          className: `kbd-mark-row${mark.id === (article.marks || [])[0]?.id ? '' : ''}`,
          onClick: () => onOpen(mark.id),
        }, [
          h('span', { key: 'q', className: 'kbd-mark-quote' }, `「${clip(mark.quote, 70)}」`),
          h('span', { key: 'm', className: 'kbd-mark-meta' }, [
            h('span', { key: 's', className: `kbd-sdot is-${mark.status}` }, MARK_LABEL[mark.status] || mark.status),
            mark.claim ? h('span', { key: 'c' }, clip(mark.claim, 40)) : null,
            h('span', { key: 'n', className: 'kbd-muted' }, mark.messages.length ? `${mark.messages.length} 条对话` : '还没聊'),
          ]),
        ]))),
      ])
    }

    function LearnThread({ article, mark, narrow, onClose, onArticle, onDelete, onFlash }) {
      const [draft, setDraft] = useState('')
      const [busy, setBusy] = useState(false)
      const [streaming, setStreaming] = useState('')
      const [composing, setComposing] = useState(false)
      const [thought, setThought] = useState(mark.thought || '')
      const [editingThought, setEditingThought] = useState(!mark.thought && mark.status === 'marked')
      const listRef = useRefLoose(null)

      useEffect(() => {
        if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight
      }, [mark.messages.length, streaming])

      async function send(text) {
        const message = String(text ?? draft).trim()
        if (!message || busy || !article) return
        setDraft('')
        setBusy(true)
        setStreaming('')
        let buffer = ''
        try {
          await streamPost('/learn/discuss', { learning: article.learning, markId: mark.id, message }, (event, data) => {
            if (event === 'delta') {
              buffer += data.text || ''
              setStreaming(buffer)
            } else if (event === 'done') {
              onArticle({ ...article, marks: article.marks.map((item) => (item.id === data.mark.id ? data.mark : item)) })
            } else if (event === 'error') {
              onFlash?.(`模型调用失败：${data.message}`)
            }
          })
        } catch (error) {
          onFlash?.(error.message)
        } finally {
          setStreaming('')
          setBusy(false)
        }
      }

      async function saveThought() {
        if (!article) return
        try {
          const payload = await api('/learn/mark', { method: 'PATCH', body: { learning: article.learning, markId: mark.id, thought } })
          onArticle({ ...article, marks: article.marks.map((item) => (item.id === mark.id ? { ...item, ...payload.mark } : item)) })
          setEditingThought(false)
          onFlash?.('想法已存')
        } catch (error) {
          onFlash?.(error.message)
        }
      }

      async function saveAsIdea() {
        if (!article || !String(mark.thought || '').trim()) return
        try {
          await api('/learn/idea', {
            method: 'POST',
            body: { statement: mark.thought, topics: [], markId: mark.id, learning: article.learning },
          })
          const payload = await api('/learn/open', { method: 'POST', body: { learning: article.learning } })
          onArticle(payload.article)
          onFlash?.('已存为想法，去想法视图看')
        } catch (error) {
          onFlash?.(error.message)
        }
      }

      const messages = mark.messages || []
      const claim = mark.claim

      return h('div', { className: 'kbd-learn-thread' }, [
        h('div', { key: 'h', className: 'kbd-thread-head' }, [
          h('div', { key: 't' }, [
            h('div', { key: 's', className: `kbd-sdot is-${mark.status}` }, MARK_LABEL[mark.status] || mark.status),
            h('span', { key: 'd', className: 'kbd-small kbd-muted' }, mark.created ? ` · 标于 ${String(mark.created).slice(0, 10)}` : ''),
          ]),
          h('div', { key: 'a', className: 'kbd-thread-btns' }, [
            h('button', { key: 'd', type: 'button', className: 'kbd-link kbd-link-muted', onClick: onDelete }, '删除'),
            h('button', { key: 'x', type: 'button', className: 'kbd-link', onClick: onClose }, '收起'),
          ]),
        ]),
        h('div', { key: 'q', className: 'kbd-thread-quote' }, `「${mark.quote}」`),
        mark.thought || editingThought
          ? h('div', { key: 'th', className: 'kbd-thread-thought' }, editingThought
            ? [
              h('textarea', {
                key: 'ta',
                className: 'kbd-textarea',
                rows: 2,
                autoFocus: true,
                value: thought.trim() === '' ? '' : thought,
                placeholder: '一句你自己的话：这段改变了你什么？',
                onChange: (event) => setThought(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) saveThought()
                },
              }),
              h('div', { key: 'b', className: 'kbd-pills' }, [
                h(Btn, { key: 's', size: 'sm', kind: 'primary', onClick: saveThought }, '存这一句'),
                h(Btn, { key: 'c', size: 'sm', onClick: () => { setEditingThought(false); setThought(mark.thought || '') } }, '先不写'),
              ]),
            ]
            : [
              h('div', { key: 'x', className: 'kbd-thought-text' }, `我的想法：${mark.thought}`),
              h('button', { key: 'e', type: 'button', className: 'kbd-link', onClick: () => setEditingThought(true) }, '改'),
            ])
          : h('button', { key: 'add', type: 'button', className: 'kbd-link', onClick: () => setEditingThought(true) }, '＋ 补一句我的想法'),

        claim
          ? h('div', { key: 'claim', className: 'kbd-thread-claim' }, [
            h('div', { key: 'l', className: 'kbd-small kbd-muted' }, '我的观点'),
            h('div', { key: 't', className: 'kbd-claim-text' }, claim.text),
            (claim.topics || []).length
              ? h('div', { key: 'p', className: 'kbd-pills' }, claim.topics.map((key) => h(Pill, { key }, basename(key))))
              : null,
            h('div', { key: 'a', className: 'kbd-pills' }, [
              h(Btn, { key: 'e', size: 'sm', onClick: () => setComposing(true) }, '改成新的一句'),
            ]),
          ])
          : null,

        h('div', { key: 'list', className: 'kbd-thread-list', ref: listRef },
          messages.length || streaming
            ? [
              ...messages.map((message, index) => h('div', { key: index, className: `kbd-msg kbd-msg-${message.role}` }, [
                h('div', { key: 'r', className: 'kbd-msg-role' }, message.role === 'user' ? '我' : '教练'),
                h('div', { key: 'c', className: 'kbd-msg-content' }, message.content),
              ])),
              streaming
                ? h('div', { key: 'st', className: 'kbd-msg kbd-msg-assistant' }, [
                  h('div', { key: 'r', className: 'kbd-msg-role' }, '教练'),
                  h('div', { key: 'c', className: 'kbd-msg-content' }, streaming),
                ])
                : null,
              busy && !streaming ? h('div', { key: 'b', className: 'kbd-loading' }, '想想…') : null,
            ]
            : h(Empty, { key: 'e' }, mark.thought ? '说说你的判断，看它站不站得住。' : '先写一句你的想法，或者直接问：这段的隐含前提是什么？')),

        composing
          ? h(ClaimComposer, {
            key: 'c',
            article,
            mark,
            defaultText: mark.thought || '',
            onDone: (payload) => {
              setComposing(false)
              onArticle({ ...article, marks: article.marks.map((item) => (item.id === payload.mark.id ? payload.mark : item)) })
              onFlash?.('观点已存，主题页也加了一行')
            },
            onCancel: () => setComposing(false),
            onFlash,
          })
          : claim ? null : h('div', { key: 'cc', className: 'kbd-thread-claimbar' }, [
            h('button', { key: 'b', type: 'button', className: 'kbd-thread-claimbtn', onClick: () => setComposing(true) }, [
              h('span', { key: 't' }, '收成一句我的观点'),
              h('span', { key: 'h', className: 'kbd-small kbd-muted' }, '聊到能说清一句再点，不急着现在'),
            ]),
            mark.thought && !mark.idea ? h('button', { key: 'i', type: 'button', className: 'kbd-link', onClick: saveAsIdea }, '把这句话存为想法') : null,
          ]),

        h('div', { key: 'in', className: 'kbd-thread-input' }, [
          h('textarea', {
            key: 't',
            className: 'kbd-textarea',
            rows: 2,
            value: draft,
            placeholder: '这里说的成立吗？我不同意哪句？',
            onChange: (event) => setDraft(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) send()
            },
          }),
          h(Btn, { key: 'b', kind: 'primary', onClick: () => send(), disabled: busy || !draft.trim() }, busy ? '…' : '发送'),
        ]),
      ])
    }

    function ClaimComposer({ article, mark, defaultText, onDone, onCancel, onFlash }) {
      const [text, setText] = useState('')
      const [picked, setPicked] = useState([])
      const [ideaOptions, setIdeaOptions] = useState([])
      const [ideaPick, setIdeaPick] = useState(mark.idea || 'new')
      const [drafting, setDrafting] = useState(false)
      const [saving, setSaving] = useState(false)
      const [hint, setHint] = useState(null)

      useEffect(() => {
        let alive = true
        setDrafting(true)
        api('/learn/claim/draft', { method: 'POST', body: { learning: article.learning, markId: mark.id, text: defaultText } })
          .then((payload) => {
            if (!alive) return
            setText(String(payload.claim || '').trim())
            setPicked((payload.topics || []).map((item) => ({ key: item.key, title: item.title, reason: item.reason })))
            setIdeaOptions(Array.isArray(payload.ideas) ? payload.ideas : [])
          })
          .catch((error) => {
            if (!alive) return
            setHint(`没起草出来：${error.message}`)
          })
          .finally(() => alive && setDrafting(false))
        return () => { alive = false }
      }, [article.learning, mark.id, defaultText])

      async function save() {
        const value = text.trim()
        if (!value) return
        setSaving(true)
        try {
          const payload = await api('/learn/claim', {
            method: 'POST',
            body: { learning: article.learning, markId: mark.id, text: value, topics: picked.map((item) => ({ key: item.key })), ideaId: ideaPick === 'new' ? undefined : ideaPick, newIdea: ideaPick === 'new' },
          })
          onDone(payload)
        } catch (error) {
          onFlash?.(error.message)
        } finally {
          setSaving(false)
        }
      }

      function toggle(topic) {
        setPicked((prev) => (prev.some((item) => item.key === topic.key)
          ? prev.filter((item) => item.key !== topic.key)
          : prev.length >= 2 ? prev : [...prev, topic]))
      }

      return h('div', { className: 'kbd-claim-composer' }, [
        h('div', { key: 'h', className: 'kbd-small kbd-muted' }, drafting ? '在起草一句…' : '收成一句你的观点（会挂主题，之后按主题回看）'),
        h('textarea', {
          key: 't',
          className: 'kbd-textarea',
          rows: 2,
          value: text,
          placeholder: '一句话，用你自己的话说',
          onChange: (event) => setText(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) save()
          },
        }),
        picked.length
          ? h('div', { key: 'p', className: 'kbd-pills' }, picked.map((item) =>
            h(Pill, { key: item.key, tone: 'brand', active: true, title: item.reason, onClick: () => toggle(item) }, item.title)))
          : null,
        hint ? h('div', { key: 'm', className: 'kbd-small kbd-muted' }, hint) : null,
        h('div', { key: 'i', className: 'kbd-desk-claim-ideas' }, [
          h('div', { key: 'l', className: 'kbd-small kbd-muted' }, '归到想法'),
          h('label', { key: 'new', className: 'kbd-desk-claim-idea' }, [
            h('input', { key: 'r', type: 'radio', name: `claim-idea-${mark.id}`, checked: ideaPick === 'new', onChange: () => setIdeaPick('new') }),
            h('span', { key: 't' }, '新想法'),
          ]),
          ...ideaOptions.map((item) => h('label', { key: item.id, className: 'kbd-desk-claim-idea', title: item.reason || '' }, [
            h('input', { key: 'r', type: 'radio', name: `claim-idea-${mark.id}`, checked: ideaPick === item.id, onChange: () => setIdeaPick(item.id) }),
            h('span', { key: 't' }, item.statement),
            h('span', { key: 'c' }, `${item.evidence || 0} 篇`),
          ])),
          mark.idea && mark.idea !== 'new' && !ideaOptions.some((item) => item.id === mark.idea)
            ? h('label', { key: 'cur', className: 'kbd-desk-claim-idea' }, [
              h('input', { key: 'r', type: 'radio', name: `claim-idea-${mark.id}`, checked: ideaPick === mark.idea, onChange: () => setIdeaPick(mark.idea) }),
              h('span', { key: 't' }, `当前想法 ${mark.idea}`),
            ])
            : null,
        ]),
        h('div', { key: 'a', className: 'kbd-pills' }, [
          h(Btn, { key: 's', size: 'sm', kind: 'primary', onClick: save, disabled: saving || !text.trim() }, saving ? '保存中…' : '存成观点'),
          picked.length ? h(Btn, { key: 'n', size: 'sm', onClick: () => setPicked([]) }, '不挂主题') : null,
        ]),
      ])
    }

    function basename(rel) {
      const parts = String(rel || '').split('/')
      return parts[parts.length - 1].replace(/\.md$/, '')
    }

    // ───────────────────────── 创作 ─────────────────────────

    // 创作素材只要沉淀物：原文、摘要、概念页。索引/日志/周报是元信息，拿来选题只会写出对策。
    const MATERIAL_DIR = /^(00 raw\/|01 wiki\/[^/]+\/(concepts|entities|summaries)\/)/
    const MATERIAL_SKIP = /(^|\/)(_?index|log|README)\.md$|\/(weekly|daily|monthly)\//i
    function isMaterial(path) {
      return MATERIAL_DIR.test(path) && !MATERIAL_SKIP.test(path)
    }

    function CreateTab({ boot }) {
      const [days, setDays] = useState(30)
      const [docs, setDocs] = useState([])
      const [picked, setPicked] = useState({})
      const [topics, setTopics] = useState([])
      const [loading, setLoading] = useState(false)
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState(null)
      const [model, setModel] = useState(null)
      const alive = useRefLoose(true)

      const load = useCallback(async (nextDays = days) => {
        setLoading(true)
        try {
          const payload = await api(`/create/recent?days=${nextDays}&limit=120`)
          let next = (payload.docs || []).filter((doc) => isMaterial(doc.path))
          if (!next.length) {
            // 窗口内只剩索引/周报这类元信息时，退回全库按时间取一页再筛
            const wider = await api('/vault/recent?days=365&limit=100').catch(() => null)
            next = (wider?.docs || []).filter((doc) => isMaterial(doc.path))
          }
          if (alive.current) setDocs(next)
        } catch (error) {
          if (alive.current) setNotice(error.message)
        } finally {
          if (alive.current) setLoading(false)
        }
      }, [days])

      useEffect(() => {
        alive.current = true
        load(days)
        return () => {
          alive.current = false
        }
      }, [load, days])

      async function generate() {
        setBusy(true)
        setNotice(null)
        try {
          const paths = Object.keys(picked).filter((path) => picked[path])
          const payload = await api('/create/topics', { method: 'POST', body: { days, paths } })
          setTopics(payload.topics || [])
          setModel(payload.model)
        } catch (error) {
          setNotice(error.message)
        } finally {
          setBusy(false)
        }
      }

      function topicMarkdown(topic) {
        return [
          `# ${topic.title}`,
          '',
          `平台：${topic.platform}`,
          `钩子：${topic.hook}`,
          `为什么现在写：${topic.angle}`,
          '',
          '## 提纲',
          ...topic.outline.map((line, index) => `${index + 1}. ${line}`),
          '',
          '## 素材',
          ...topic.sources.map((line) => `- ${line}`),
        ].join('\n')
      }

      async function saveDraft(topic) {
        try {
          const payload = await api('/create/draft', { method: 'POST', body: { title: topic.title, platform: topic.platform, body: topicMarkdown(topic) } })
          setNotice(`草稿已写入 ${payload.path}`)
        } catch (error) {
          setNotice(error.message)
        }
      }

      async function copyTopic(topic) {
        const ok = await copyText(topicMarkdown(topic))
        setNotice(ok ? '提纲已复制' : '复制失败，手动选一下')
      }

      const pickedCount = Object.values(picked).filter(Boolean).length

      return h('div', { className: 'kbd-tab kbd-create' }, [
        notice ? h(Notice, { key: 'n', kind: /已写入|已复制/.test(notice) ? 'ok' : 'error', onClose: () => setNotice(null) }, notice) : null,
        h('div', { key: 'bar', className: 'kbd-create-bar' }, [
          h('span', { key: 'l', className: 'kbd-muted kbd-small' }, '素材窗口'),
          h('div', { key: 'd', className: 'kbd-pills' }, [7, 30, 90].map((value) =>
            h(Pill, { key: value, active: days === value, onClick: () => setDays(value) }, `${value} 天`))),
          h(Btn, { key: 'g', kind: 'primary', onClick: generate, disabled: busy }, busy ? '等模型…' : '生成选题'),
          h('span', { key: 'm', className: 'kbd-muted kbd-small' }, pickedCount ? `只用了选中的 ${pickedCount} 篇` : '不选就用全部素材'),
          model ? h('span', { key: 'mm', className: 'kbd-muted kbd-small' }, `模型 ${model}`) : null,
        ]),
        h('div', { key: 'split', className: 'kbd-split kbd-split-wide' }, [
          h('section', { key: 'left', className: 'kbd-pane' }, [
            h('div', { key: 'h', className: 'kbd-pane-head' }, [
              h('h3', { key: 't' }, '最近的内容'),
              h('span', { key: 'c', className: 'kbd-muted kbd-small' }, `${docs.length} 篇`),
            ]),
            loading
              ? h(Spinner, { key: 'l' })
              : h('div', { key: 'l', className: 'kbd-pick-list' }, docs.length
                ? docs.map((doc) => h('label', { key: doc.path, className: `kbd-pick${picked[doc.path] ? ' is-active' : ''}` }, [
                  h('input', {
                    key: 'i',
                    type: 'checkbox',
                    checked: Boolean(picked[doc.path]),
                    onChange: (event) => setPicked((prev) => ({ ...prev, [doc.path]: event.target.checked })),
                  }),
                  h('div', { key: 'b' }, [
                    h('div', { key: 't', className: 'kbd-row-title' }, doc.title),
                    h('div', { key: 'm', className: 'kbd-small kbd-muted' }, `${doc.space || doc.type || '未分类'} · ${ago(doc.updatedAt)}`),
                    h('div', { key: 'e', className: 'kbd-pick-excerpt' }, doc.excerpt),
                  ]),
                ]))
                : h(Empty, { key: 'e' }, '这个窗口里没有新内容，换 90 天看看。')),
          ]),
          h('section', { key: 'right', className: 'kbd-pane' }, [
            h('div', { key: 'h', className: 'kbd-pane-head' }, [
              h('h3', { key: 't' }, '选题'),
              h('span', { key: 'c', className: 'kbd-muted kbd-small' }, topics.length ? `${topics.length} 条` : '还没生成'),
            ]),
            topics.length
              ? h('div', { key: 'l', className: 'kbd-topics' }, topics.map((topic, index) => h('article', { key: index, className: 'kbd-topic' }, [
                h('div', { key: 'h', className: 'kbd-topic-head' }, [
                  h(Pill, { key: 'p', tone: topic.platform === '小红书' ? 'brand' : 'success' }, topic.platform),
                  h('h4', { key: 't', className: 'kbd-ltopic-title' }, topic.title),
                ]),
                topic.hook ? h('p', { key: 'k', className: 'kbd-topic-hook' }, topic.hook) : null,
                topic.angle ? h('p', { key: 'a', className: 'kbd-small kbd-muted' }, topic.angle) : null,
                h('ol', { key: 'o', className: 'kbd-topic-outline' }, topic.outline.map((line, i) => h('li', { key: i }, line))),
                topic.sources.length ? h('div', { key: 's', className: 'kbd-topic-sources' }, topic.sources.map((line, i) => h('span', { key: i, className: 'kbd-source' }, line))) : null,
                h('div', { key: 'act', className: 'kbd-topic-actions' }, [
                  h(Btn, { key: 'c', size: 'sm', onClick: () => copyTopic(topic) }, '复制提纲'),
                  h(Btn, { key: 'd', size: 'sm', onClick: () => saveDraft(topic) }, '存为草稿'),
                ]),
              ])))
              : h(Empty, { key: 'e' }, '点「生成选题」：先从素材里找张力，再决定写什么。'),
          ]),
        ]),
      ])
    }

    // ───────────────────────── 外壳 ─────────────────────────

    function shortPath(path) {
      if (!path) return ''
      return String(path).replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/[^/]+/, '~')
    }

    function Panel() {
      const [tab, setTab] = useState(() => {
        const saved = readStore(STORE_TAB, null)
        return TABS.some((item) => item.id === saved) ? saved : 'ingest'
      })
      const switchTab = useCallback((id) => {
        setTab(id)
        writeStore(STORE_TAB, id)
      }, [])
      const [boot, setBoot] = useState(null)
      const [error, setError] = useState(null)
      const [pulling, setPulling] = useState(false)
      const [pullNote, setPullNote] = useState(null)

      const refreshBoot = useCallback(async () => {
        try {
          const payload = await api('/bootstrap')
          setBoot(payload)
          setError(null)
        } catch (err) {
          setError(err.message)
        }
      }, [])

      // 顶栏「落后 origin N」就是手动同步入口：拉取、整理、推送跑一轮，别的不做。
      const syncNow = useCallback(async () => {
        setPulling(true)
        setPullNote(null)
        try {
          const payload = await api('/auto/run', { method: 'POST' })
          const watcher = payload?.watcher || {}
          const report = watcher.lastReport || {}
          const bits = []
          if (report.pulled) bits.push(`拉取 ${report.pulled}`)
          if (report.enqueued) bits.push(`整理 ${report.enqueued}`)
          if (report.applied) bits.push(`写入 ${report.applied}`)
          if (report.pushed) bits.push('已推送')
          setPullNote(watcher.lastError
            ? `同步出错：${watcher.lastError}`
            : bits.length ? `已同步：${bits.join('，')}` : '已同步：没有新内容')
          await refreshBoot()
        } catch (err) {
          setPullNote(err.message)
        } finally {
          setPulling(false)
        }
      }, [refreshBoot])

      useEffect(() => {
        refreshBoot()
        const timer = setInterval(refreshBoot, 60_000)
        return () => clearInterval(timer)
      }, [refreshBoot])

      return h('div', { className: 'kbd' }, [
        h('style', { key: 'css' }, CSS),
        h('header', { key: 'top', className: 'kbd-top' }, [
          h('div', { key: 'brand', className: 'kbd-brand' }, [
            h('span', { key: 't', className: 'kbd-brand-title' }, '个人知识库'),
            h('span', { key: 's', className: 'kbd-brand-sub', title: boot?.vault?.path || '' }, shortPath(boot?.vault?.path) || '读取中…'),
          ]),
          h('nav', { key: 'tabs', className: 'kbd-tabs' }, TABS.map((item) =>
            h('button', {
              key: item.id,
              type: 'button',
              className: `kbd-tab-btn${tab === item.id ? ' is-active' : ''}`,
              onClick: () => switchTab(item.id),
            }, item.label))),
          h('div', { key: 'right', className: 'kbd-top-right' }, [
            boot?.vault?.git?.behind > 0
              ? h(Pill, { key: 'g', tone: 'warn', title: '点一下：现在同步（拉取 + 处理一轮）', onClick: pulling ? undefined : syncNow }, pulling ? '同步中…' : `落后 origin ${boot.vault.git.behind}`)
              : null,
            boot && !boot.ingest?.ok ? h(Pill, { key: 'i', tone: 'warn' }, '摄入服务离线') : null,
            boot?.vault && !boot.vault.exists ? h(Pill, { key: 'v', tone: 'error' }, 'vault 路径不存在') : null,
            h(Btn, { key: 'r', size: 'sm', onClick: refreshBoot }, '刷新'),
          ]),
        ]),
        error ? h(Notice, { key: 'e', kind: 'error' }, error) : null,
        pullNote ? h(Notice, { key: 'p', kind: /失败|有 \d+ 个未提交/.test(pullNote) ? 'error' : 'ok', onClose: () => setPullNote(null) }, pullNote) : null,
        h('main', { key: 'main', className: 'kbd-main' }, [
          tab === 'ingest' ? h(IngestTab, { key: 'ingest', boot, refreshBoot }) : null,
          tab === 'health' ? h(HealthTab, { key: 'health', boot }) : null,
          tab === 'learn' ? h(LearnDesk, { key: 'learn', boot }) : null,
          tab === 'create' ? h(CreateTab, { key: 'create', boot }) : null,
        ]),
        h('div', { key: 'build', className: 'kbd-build' }, BUILD),
      ])
    }

    function Icon() {
      return h('svg', { viewBox: '0 0 64 64', width: 20, height: 20, 'aria-hidden': true, style: { display: 'block' } }, [
        h('rect', { key: 'bg', x: 2, y: 2, width: 60, height: 60, rx: 15, fill: '#1f6f5c' }),
        h('path', { key: 'l', d: 'M18 17h12a6 6 0 0 1 6 6v25a5 5 0 0 0-5-5H18z', fill: '#f4fff9' }),
        h('path', { key: 'r', d: 'M46 17H34a6 6 0 0 0-6 6v25a5 5 0 0 1 5-5h13z', fill: '#c7f2e0' }),
        h('circle', { key: 'c', cx: 45, cy: 21, r: 7, fill: '#ffcf5c' }),
      ])
    }

    const CSS = `
.kbd{position:relative;flex:1 1 auto;width:100%;height:100%;min-width:0;min-height:0;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px;overflow:hidden}
.kbd *{box-sizing:border-box}
.kbd-top{display:flex;align-items:center;gap:14px;padding:9px 16px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);flex:0 0 auto}
.kbd-brand{display:flex;align-items:baseline;gap:8px;min-width:0}
.kbd-brand-title{font-size:13px;font-weight:640;letter-spacing:.01em;white-space:nowrap}
.kbd-brand-sub{font-size:11px;color:var(--dsw-alias-label-secondary);max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.72}
.kbd-tabs{display:flex;gap:1px;padding:2px;border-radius:9px;background:var(--dsw-specific-sidebar-fill);background:color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent);flex:0 0 auto}
.kbd-tab-btn{border:0;background:transparent;color:var(--dsw-alias-label-secondary);min-width:58px;padding:4px 6px;border-radius:7px;cursor:pointer;font-size:12.5px;line-height:20px;font-weight:500;text-align:center;transition:background .16s ease,color .16s ease,box-shadow .16s ease}
.kbd-tab-btn:hover{color:var(--dsw-alias-label-primary)}
.kbd-tab-btn.is-active{background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.09)}
.kbd-top-right{display:flex;align-items:center;gap:8px;margin-left:auto}
.kbd-main{flex:1;min-height:0;overflow:hidden;display:flex}
.kbd-tab{flex:1;min-height:0;overflow:auto;padding:16px 18px 28px;display:flex;flex-direction:column;gap:14px}
.kbd-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(132px,1fr));gap:10px}
.kbd-card{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:11px 13px;display:flex;flex-direction:column;gap:5px}
.kbd-card-warn{border-color:var(--dsw-alias-state-warn-primary)}
.kbd-card-error{border-color:var(--dsw-alias-state-error-primary)}
.kbd-card-label{font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.kbd-card-value{font-size:22px;font-weight:680;line-height:1.1;font-variant-numeric:tabular-nums}
.kbd-card-hint{font-size:11px;color:var(--dsw-alias-label-secondary);opacity:.85}
.kbd-btn{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border-radius:8px;padding:6px 12px;font-size:12.5px;cursor:pointer;white-space:nowrap;font-weight:520}
.kbd-btn:hover:not(:disabled){border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
.kbd-btn:disabled{opacity:.45;cursor:not-allowed}
.kbd-btn-primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}
.kbd-btn-primary:hover:not(:disabled){color:var(--dsw-alias-bg-base);filter:brightness(1.08)}
.kbd-btn-sm{padding:3px 9px;font-size:11.5px}
.kbd-pill{display:inline-flex;align-items:center;gap:4px;border-radius:999px;padding:2px 9px;font-size:11.5px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);white-space:nowrap}
button.kbd-pill{cursor:pointer}
button.kbd-pill:hover{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}
.kbd-pill.is-active{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);background:transparent}
.kbd-pill-brand{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}
.kbd-pill-success{color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 55%,var(--dsw-alias-label-primary));border-color:var(--dsw-alias-state-success-primary)}
.kbd-pill-warn{color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 55%,var(--dsw-alias-label-primary));border-color:var(--dsw-alias-state-warn-primary)}
.kbd-pill-error{color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 55%,var(--dsw-alias-label-primary));border-color:var(--dsw-alias-state-error-primary)}
.kbd-input,.kbd-textarea{width:100%;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);padding:7px 10px;font-size:12.5px;font-family:inherit;outline:none}
.kbd-input:focus,.kbd-textarea:focus{border-color:var(--dsw-alias-brand-primary)}
.kbd-textarea{resize:vertical;line-height:1.55}
.kbd-textarea-lg{min-height:220px}
.kbd-submit{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.kbd-submit .kbd-input{flex:1;min-width:280px;width:auto}
.kbd-split{display:grid;grid-template-columns:minmax(300px,0.85fr) minmax(360px,1.15fr);gap:14px;min-height:320px}
.kbd-split-wide{grid-template-columns:minmax(280px,0.7fr) minmax(420px,1.3fr)}
.kbd-pane{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;display:flex;flex-direction:column;min-height:0;overflow:hidden}
.kbd-pane-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.kbd-pane-side{display:flex;align-items:center;gap:8px;flex:0 0 auto}
.kbd-pane-head h3{margin:0;font-size:12.5px;font-weight:640}
.kbd-pills{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.kbd-list{overflow:auto;flex:1;padding:6px}
.kbd-row{display:flex;align-items:center;gap:9px;width:100%;text-align:left;border:0;background:transparent;color:inherit;padding:8px 9px;border-radius:8px;cursor:pointer}
.kbd-row:hover{background:var(--dsw-alias-bg-layer-2)}
.kbd-row.is-active{background:var(--dsw-alias-bg-layer-2);box-shadow:inset 2px 0 0 var(--dsw-alias-brand-primary)}
.kbd-row-main{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1}
.kbd-row-title{font-size:12.5px;font-weight:550;line-height:1.4;overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.kbd-row-sub{font-size:11px;color:var(--dsw-alias-label-secondary)}
.kbd-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-idle-primary);flex:0 0 auto;display:inline-block}
.kbd-dot-success{background:var(--dsw-alias-state-success-primary)}
.kbd-dot-warn{background:var(--dsw-alias-state-warn-primary)}
.kbd-dot-error{background:var(--dsw-alias-state-error-primary)}
.kbd-detail{padding:14px;display:flex;flex-direction:column;gap:10px;overflow:auto}
.kbd-detail-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.kbd-detail-title{margin:0;font-size:14.5px;font-weight:640;line-height:1.45}
.kbd-link{color:var(--dsw-alias-brand-primary);text-decoration:none;font-size:11.5px;word-break:break-all;background:none;border:0;padding:0;cursor:pointer;text-align:left;font-family:inherit}
.kbd-link:hover{text-decoration:underline}
.kbd-kv{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}
.kbd-kv-item{display:flex;flex-direction:column;gap:2px;font-size:11px;color:var(--dsw-alias-label-secondary)}
.kbd-kv-item b{font-size:12px;color:var(--dsw-alias-label-primary);font-weight:560}
.kbd-error-box{border:1px solid var(--dsw-alias-state-error-primary);border-radius:8px;padding:9px 11px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent)}
.kbd-error-title{font-weight:600;color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 55%,var(--dsw-alias-label-primary));margin-bottom:3px;font-size:11.5px}
.kbd-section{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:12px}
.kbd-section-head{display:flex;align-items:baseline;gap:10px;margin-bottom:9px}
.kbd-section-head h3{margin:0;font-size:12.5px;font-weight:640}
.kbd-section-title{font-size:12px;font-weight:640;margin-bottom:8px;color:var(--dsw-alias-label-secondary)}
.kbd-inbox{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:8px}
.kbd-inbox-item{display:flex;flex-direction:column;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);border-radius:9px;overflow:hidden}
.kbd-inbox-open{text-align:left;border:0;background:transparent;padding:9px 10px 6px;display:flex;flex-direction:column;gap:4px;cursor:pointer;color:inherit;font:inherit}
.kbd-inbox-item:hover{border-color:var(--dsw-alias-brand-primary)}
.kbd-inbox-actions{display:flex;justify-content:flex-end;gap:6px;padding:0 8px 8px}
.kbd-auto{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 10px;border:1px dashed var(--dsw-alias-border-l1);border-radius:9px}
.kbd-auto .kbd-pill.is-active{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}
.kbd-triage-body{display:flex;flex-direction:column;gap:12px;padding:2px 0 4px}
.kbd-triage-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.kbd-triage-reason{margin:0;font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary)}
.kbd-triage-tldr{margin:0;font-size:13px;line-height:1.65}
.kbd-triage-list{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:3px;font-size:12.5px;line-height:1.6}
.kbd-triage-judgement{margin:0;font-size:12.5px;line-height:1.65;padding:8px 10px;border-left:2px solid var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-2);border-radius:0 6px 6px 0}
.kbd-triage-oq{display:flex;flex-direction:column;gap:2px}
.kbd-triage-concepts{display:flex;flex-direction:column;gap:8px}
.kbd-triage-concept{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:8px 10px;display:flex;flex-direction:column;gap:3px;background:var(--dsw-alias-bg-layer-1)}
.kbd-triage-text{margin:0;font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-primary)}
.kbd-triage-changes{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:4px;font-size:12px}
.kbd-triage-busy{display:flex;align-items:center;gap:10px;padding:18px 2px}
.kbd-modal-wide{width:min(760px,92vw)}
.kbd-fail{display:flex;flex-direction:column;gap:8px}
.kbd-fail-row{display:flex;align-items:flex-start;gap:10px}
.kbd-fail-actions{display:flex;flex-direction:column;gap:8px;flex:0 0 auto}
.kbd-fail .kbd-error-box{flex:1;min-width:0}
.kbd-box-ok{border-color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 8%,transparent)}
.kbd-diag-collect{display:flex;align-items:center;gap:10px;padding:18px 2px;font-size:12.5px;color:var(--dsw-alias-label-secondary)}
.kbd-diag-context{display:flex;flex-direction:column;gap:10px;padding:2px 0}
.kbd-diag-signals{display:flex;flex-direction:column;gap:6px}
.kbd-diag-signal{display:flex;gap:8px;padding:6px 9px;border-left:2px solid var(--dsw-alias-border-l2);border-radius:0 6px 6px 0;background:var(--dsw-alias-bg-layer-2)}
.kbd-diag-signal .kbd-dot{margin-top:6px}
.kbd-diag-signal-error{border-left-color:var(--dsw-alias-state-error-primary)}
.kbd-diag-signal-warn{border-left-color:var(--dsw-alias-state-warn-primary)}
.kbd-diag-signal-ok{border-left-color:var(--dsw-alias-state-success-primary)}
.kbd-diag-signal-title{font-size:12.5px;line-height:1.5;font-weight:520}
.kbd-diag-stages>summary{cursor:pointer;padding:2px 0;user-select:none}
.kbd-diag-stages .kbd-timeline{margin-top:8px}
.kbd-diag-model{display:flex;flex-direction:column;gap:8px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:12px}
.kbd-diag-model-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;font-size:12.5px;font-weight:600}
.kbd-diag-body{display:flex;flex-direction:column;gap:5px;font-size:12.5px;line-height:1.65}
.kbd-diag-body code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;background:var(--dsw-alias-bg-layer-2);border-radius:4px;padding:0 4px}
.kbd-diag-h{font-weight:600;color:var(--dsw-alias-label-primary)}
.kbd-diag-h:not(:first-child){margin-top:7px}
.kbd-diag-p{margin:0}
.kbd-diag-li{padding-left:14px;position:relative}
.kbd-diag-li::before{content:'·';position:absolute;left:3px;color:var(--dsw-alias-label-secondary)}
.kbd-diag-num{padding-left:0}
.kbd-diag-num::before{content:none}
.kbd-diag-note{display:flex;flex-direction:column;gap:6px;align-items:flex-start;border-top:1px solid var(--dsw-alias-border-l1);padding-top:10px;margin-top:2px}
.kbd-diag-note .kbd-textarea{width:100%}
.kbd-inbox-excerpt{font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary);overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.kbd-stages{margin-top:4px}
.kbd-timeline{list-style:none;margin:0;padding:0 0 0 4px;display:flex;flex-direction:column;gap:10px}
.kbd-stage{display:flex;gap:9px;position:relative;padding-left:14px}
.kbd-stage::before{content:'';position:absolute;left:3px;top:12px;bottom:-12px;width:1px;background:var(--dsw-alias-border-l1)}
.kbd-stage:last-child::before{display:none}
.kbd-stage-dot{position:absolute;left:0;top:5px;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-idle-primary)}
.kbd-stage-ok .kbd-stage-dot,.kbd-stage-done .kbd-stage-dot{background:var(--dsw-alias-state-success-primary)}
.kbd-stage-failed .kbd-stage-dot,.kbd-stage-error .kbd-stage-dot{background:var(--dsw-alias-state-error-primary)}
.kbd-stage-running .kbd-stage-dot{background:var(--dsw-alias-state-warn-primary)}
.kbd-stage-name{font-size:12px;font-weight:560}
.kbd-stage-note{font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary);margin-top:3px;word-break:break-word}
.kbd-muted{color:var(--dsw-alias-label-secondary)}
.kbd-small{font-size:11px}
.kbd-empty{border:1px dashed var(--dsw-alias-border-l2);border-radius:10px;padding:22px 16px;text-align:center;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.6}
.kbd-loading{display:flex;align-items:center;gap:7px;color:var(--dsw-alias-label-secondary);font-size:12px;padding:10px 2px}
.kbd-notice{display:flex;align-items:flex-start;gap:8px;border-radius:9px;padding:8px 11px;font-size:12px;line-height:1.5;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2)}
.kbd-notice-error{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-label-primary)}
.kbd-notice-ok{border-color:var(--dsw-alias-state-success-primary)}
.kbd-notice-warn{border-color:var(--dsw-alias-state-warn-primary)}
.kbd-notice-x{margin-left:auto;border:0;background:none;color:var(--dsw-alias-label-secondary);font-size:15px;line-height:1;cursor:pointer;padding:0 2px}
.kbd-overlay{position:fixed;inset:0;background:rgba(0,0,0,.42);display:flex;align-items:center;justify-content:center;z-index:60;padding:28px}
.kbd-modal{background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1));border:1px solid var(--dsw-alias-border-l2);border-radius:14px;width:min(880px,100%);max-height:86vh;display:flex;flex-direction:column;gap:10px;padding:16px;overflow:auto;box-shadow:0 18px 48px rgba(0,0,0,.28)}
.kbd-modal-head{display:flex;align-items:flex-start;gap:10px}
.kbd-modal-title{font-size:14px;font-weight:640}
.kbd-modal-foot{display:flex;align-items:center;justify-content:flex-end;gap:9px;padding-top:4px}
.kbd-mech{display:flex;flex-direction:column;gap:2px;padding:4px 0}
.kbd-mech-step{display:flex;gap:12px;padding:11px 2px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.kbd-mech-step:last-child{border-bottom:0}
.kbd-mech-n{flex:0 0 auto;width:26px;font-size:11px;font-weight:700;letter-spacing:.04em;color:color-mix(in srgb,var(--dsw-alias-brand-primary) 70%,var(--dsw-alias-label-secondary));padding-top:2px}
.kbd-mech-body{display:flex;flex-direction:column;gap:3px;min-width:0}
.kbd-mech-who{font-size:11px;letter-spacing:.02em;color:var(--dsw-alias-label-secondary)}
.kbd-mech-title{font-size:13px;font-weight:640;line-height:1.4}
.kbd-mech-notes{display:flex;flex-direction:column;gap:6px;margin-top:8px;padding:10px 12px;border-radius:9px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 4%,transparent)}
.kbd-mech-note{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary)}
.kbd-mech-note strong{color:var(--dsw-alias-label-primary);font-weight:620}
.kbd-warn-text{color:var(--dsw-alias-state-warn-primary);line-height:1.5}
.kbd-spinner{width:13px;height:13px;border-radius:50%;border:2px solid var(--dsw-alias-border-l2);border-top-color:var(--dsw-alias-brand-primary);animation:kbd-spin .8s linear infinite;flex:0 0 auto}
@keyframes kbd-spin{to{transform:rotate(360deg)}}

.kbd-pre{margin:0;white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.65;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--dsw-alias-label-primary)}
.kbd-actions{display:flex;align-items:center;gap:9px;flex-wrap:wrap}
.kbd-groups{display:flex;flex-direction:column;gap:12px}
.kbd-group{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:11px 13px}
.kbd-group-head{display:flex;align-items:baseline;gap:9px;margin-bottom:8px}
.kbd-group-head h3{margin:0;font-size:12.5px;font-weight:640}
.kbd-group-list{display:flex;flex-direction:column;gap:7px}
.kbd-issue{display:flex;gap:9px;align-items:flex-start;padding:7px 0;border-top:1px solid var(--dsw-alias-border-l1)}
.kbd-issue:first-child{border-top:0}
.kbd-issue-body{display:flex;flex-direction:column;gap:3px;min-width:0}
.kbd-issue-title{font-size:12.5px;font-weight:550;line-height:1.4}
.kbd-file{font-size:10.5px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border-radius:5px;padding:1px 6px;align-self:flex-start;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.kbd-msg{display:flex;flex-direction:column;gap:4px;max-width:100%}
.kbd-msg-role{font-size:10.5px;color:var(--dsw-alias-label-secondary)}
.kbd-msg-content{font-size:12.5px;line-height:1.72;white-space:pre-wrap;word-break:break-word;border-radius:9px;padding:8px 11px;background:var(--dsw-alias-bg-layer-2)}
.kbd-msg-user .kbd-msg-content{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 30%,transparent)}
.kbd-msg-assistant .kbd-msg-content{background:var(--dsw-alias-bg-layer-2)}
.kbd-create-bar{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.kbd-link{background:none;border:0;padding:0;font:inherit;font-size:12px;color:var(--dsw-alias-brand-primary);cursor:pointer}
.kbd-link:disabled{opacity:.45;cursor:default}
.kbd-link-muted{color:var(--dsw-alias-label-secondary)}
.kbd-pick-list{overflow:auto;flex:1;padding:6px}
.kbd-pick{display:flex;gap:9px;align-items:flex-start;padding:8px 9px;border-radius:8px;cursor:pointer}
.kbd-pick:hover{background:var(--dsw-alias-bg-layer-2)}
.kbd-pick.is-active{background:var(--dsw-alias-bg-layer-2);box-shadow:inset 2px 0 0 var(--dsw-alias-brand-primary)}
.kbd-pick input{margin-top:3px}
.kbd-pick-excerpt{font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary);overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.kbd-topics{overflow:auto;flex:1;padding:10px;display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:10px;align-content:start}
.kbd-topic{background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:11px;padding:11px 12px;display:flex;flex-direction:column;gap:7px}
.kbd-topic-head{display:flex;align-items:center;gap:8px}
.kbd-topic-title{margin:0;font-size:13px;font-weight:640;line-height:1.4}
.kbd-topic-hook{margin:0;font-size:12px;line-height:1.6}
.kbd-topic-outline{margin:0;padding-left:16px;font-size:11.5px;line-height:1.7;color:var(--dsw-alias-label-secondary)}
.kbd-topic-sources{display:flex;gap:5px;flex-wrap:wrap}
.kbd-source{font-size:10.5px;padding:1px 7px;border-radius:999px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary)}
.kbd-topic-actions{display:flex;gap:6px;margin-top:2px}
.kbd-build{position:absolute;right:8px;bottom:4px;font-size:9px;color:var(--dsw-alias-label-secondary);opacity:.4;pointer-events:none}
/* ── 学习：阅读 · 标记 · 观点 ── */
.kbd-learn{gap:10px;overflow:hidden}
.kbd-learn-bar{display:flex;gap:9px;align-items:center;flex-wrap:wrap}
.kbd-learn-bar .kbd-input{flex:1;min-width:240px;width:auto}
.kbd-learn-views{flex:0 0 auto}
.kbd-learn-body{flex:1;min-height:0;display:grid;grid-template-columns:minmax(0,1.35fr) minmax(340px,0.65fr);gap:12px}
.kbd-reader{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;display:flex;flex-direction:column;min-height:0;overflow:hidden}
.kbd-reader-head{display:flex;justify-content:space-between;align-items:flex-start;gap:10px;padding:11px 13px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.kbd-reader-main{min-width:0}
.kbd-reader-title{font-size:13.5px;font-weight:640;line-height:1.4}
.kbd-read-scroll{flex:1;overflow:auto;padding:14px 18px 40px;user-select:text}
.kbd-figure{margin:16px 0;display:flex;flex-direction:column;align-items:center;gap:6px}
.kbd-figure img{display:block;max-width:100%;height:auto;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);cursor:zoom-in}
.kbd-figure figcaption{font-size:11px;line-height:1.5;color:var(--dsw-alias-label-secondary);text-align:center;max-width:100%}
.kbd-figure.is-broken{flex-direction:row;gap:8px;justify-content:center;padding:10px;border:1px dashed var(--dsw-alias-border-l1);border-radius:8px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.kbd-para{position:relative;margin:0 0 12px;font-size:13.5px;line-height:1.85;cursor:pointer;border-radius:6px;padding:3px 8px 3px 10px;margin-left:-8px;transition:background .12s}
.kbd-para:hover{background:var(--dsw-alias-bg-layer-2)}
.kbd-para.is-marked{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 7%,transparent)}
.kbd-para.is-active{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 14%,transparent);box-shadow:inset 2px 0 0 var(--dsw-alias-brand-primary)}
.kbd-para-marks{position:absolute;left:-16px;top:6px;display:flex;flex-direction:column;gap:2px;font-size:9px;line-height:1;color:var(--dsw-alias-brand-primary)}
.kbd-para-mark{opacity:.75}
.kbd-para-mark.is-concluded{opacity:1;font-weight:700}
.kbd-para-mark.is-discussing{opacity:1}
.kbd-learn-side{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;display:flex;flex-direction:column;min-height:0;overflow:hidden}
.kbd-learn-side-inner{display:flex;flex-direction:column;min-height:0;flex:1}
.kbd-learn-side-empty{flex:1;display:flex;align-items:center;justify-content:center;padding:20px}
.kbd-learn-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.34);z-index:65}
.kbd-learn-thread{display:flex;flex-direction:column;min-height:0;flex:1}
.kbd-thread-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:12px}
.kbd-thread-btns{display:flex;gap:12px;align-items:center}
.kbd-thread-quote{margin:10px 12px 0;padding:8px 10px;border-left:2px solid var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-2);border-radius:6px;font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary)}
.kbd-thread-thought{margin:9px 12px 0;display:flex;flex-direction:column;gap:6px}
.kbd-thought-text{font-size:12px;line-height:1.65;color:var(--dsw-alias-label-primary)}
.kbd-thread-claim{margin:9px 12px 0;padding:9px 11px;border-radius:9px;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 8%,transparent);display:flex;flex-direction:column;gap:5px}
.kbd-claim-text{font-size:12.5px;line-height:1.65;font-weight:560}
.kbd-thread-list{flex:1;min-height:80px;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:10px}
.kbd-thread-input{display:flex;gap:8px;padding:8px 12px 12px;align-items:flex-end;border-top:1px solid var(--dsw-alias-border-l1)}
.kbd-thread-input .kbd-textarea{flex:1}
.kbd-thread-claimbar{padding:8px 12px 0}
.kbd-thread-claimbtn{display:flex;flex-direction:column;gap:2px;width:100%;text-align:left;background:none;border:1px dashed var(--dsw-alias-border-l1);border-radius:9px;padding:8px 10px;cursor:pointer;font:inherit;color:var(--dsw-alias-brand-primary)}
.kbd-thread-claimbtn:hover{background:var(--dsw-alias-bg-layer-2)}
.kbd-thread-claimbtn span{font-size:12.5px;font-weight:600}
.kbd-thread-claimbtn .kbd-small{font-weight:400}
.kbd-claim-composer{margin:10px 12px 0;padding:10px 11px;border:1px dashed var(--dsw-alias-border-l1);border-radius:9px;display:flex;flex-direction:column;gap:7px;background:var(--dsw-alias-bg-layer-2)}
.kbd-floater{position:fixed;z-index:80;display:flex;gap:2px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:9px;padding:3px;box-shadow:0 8px 26px rgba(0,0,0,.24)}
.kbd-floater-btn{background:none;border:0;font:inherit;font-size:11.5px;padding:5px 9px;border-radius:6px;cursor:pointer;color:var(--dsw-alias-label-primary);white-space:nowrap}
.kbd-floater-btn:hover{background:var(--dsw-alias-bg-layer-2)}
.kbd-floater-btn.is-primary{color:var(--dsw-alias-brand-primary);font-weight:600}
.kbd-toast{position:fixed;left:50%;transform:translateX(-50%);bottom:22px;z-index:90;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:999px;padding:7px 14px;font-size:12px;box-shadow:0 8px 26px rgba(0,0,0,.24)}
.kbd-learn-empty{flex:1;display:flex;flex-direction:column;gap:12px;justify-content:center;max-width:720px;margin:0 auto;width:100%;padding:0 4px}
.kbd-learn-recent{display:flex;flex-direction:column;gap:2px;max-height:46vh;overflow:auto}
.kbd-recent-row{display:flex;align-items:baseline;justify-content:space-between;gap:10px;background:none;border:0;border-top:1px solid var(--dsw-alias-border-l1);font:inherit;text-align:left;padding:8px 4px;cursor:pointer;color:var(--dsw-alias-label-primary)}
.kbd-recent-row:hover{background:var(--dsw-alias-bg-layer-2)}
.kbd-recent-title{font-size:12.5px;font-weight:550;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kbd-learn-pane{flex:1;min-height:0;display:flex;flex-direction:column;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;overflow:hidden}
.kbd-pane-scroll{flex:1;min-height:0;overflow:auto;padding:10px 12px 20px;display:flex;flex-direction:column;gap:6px}
.kbd-mark-group{display:flex;flex-direction:column;gap:2px;padding-top:8px}
.kbd-mark-group-head{display:flex;justify-content:space-between;gap:8px;font-size:11.5px;font-weight:640;color:var(--dsw-alias-label-secondary);padding:0 2px 4px}
.kbd-mark-row{display:flex;flex-direction:column;gap:4px;background:none;border:0;border-top:1px solid var(--dsw-alias-border-l1);font:inherit;text-align:left;padding:8px 4px;cursor:pointer;color:var(--dsw-alias-label-primary)}
.kbd-mark-row:hover{background:var(--dsw-alias-bg-layer-2)}
.kbd-mark-quote{font-size:12px;line-height:1.6}
.kbd-mark-meta{display:flex;align-items:center;gap:8px;font-size:11px;flex-wrap:wrap}
.kbd-sdot{font-size:10.5px;border-radius:999px;padding:1px 7px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);white-space:nowrap}
.kbd-sdot.is-discussing{color:var(--dsw-alias-brand-primary);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 40%,transparent)}
.kbd-sdot.is-concluded{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 14%,transparent);color:var(--dsw-alias-brand-primary);border-color:transparent}
.kbd-ltopic-row{display:flex;align-items:baseline;justify-content:space-between;gap:10px;background:none;border:0;border-top:1px solid var(--dsw-alias-border-l1);font:inherit;text-align:left;padding:9px 4px;cursor:pointer;color:var(--dsw-alias-label-primary)}
.kbd-ltopic-row:hover{background:var(--dsw-alias-bg-layer-2)}
.kbd-ltopic-title{font-size:13px;font-weight:600}
.kbd-claim-row{display:flex;flex-direction:column;gap:4px;padding:10px 4px;border-top:1px solid var(--dsw-alias-border-l1)}

/* ── 学习 2.0：文章 × 想法 ── */
.kbd-desk{flex:1;min-height:0;display:flex;flex-direction:column;gap:10px;overflow:hidden}
.kbd-desk-grid{flex:1;min-height:0;display:grid;grid-template-columns:280px minmax(0,1fr) 300px;gap:12px}
.kbd-desk-center{min-width:0;min-height:0;display:flex;flex-direction:column}
.kbd-desk-rail{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;display:flex;flex-direction:column;min-height:0;overflow:hidden}
.kbd-desk-rail-head{padding:13px 12px 8px;display:flex;flex-direction:column;gap:8px}
.kbd-desk-rail-title{display:flex;align-items:center;justify-content:space-between;gap:8px}
.kbd-desk-rail-title h2{margin:0;font-size:16px;font-weight:650;letter-spacing:-.01em}
.kbd-desk-add{border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font:inherit;font-size:10px;border-radius:6px;padding:4px 7px;cursor:pointer}
.kbd-desk-add:hover{color:var(--dsw-alias-label-primary)}
.kbd-desk-seg{display:flex;background:var(--dsw-alias-bg-layer-2);border-radius:8px;padding:3px}
.kbd-desk-seg button{flex:1;border:0;background:transparent;font:inherit;font-size:11.5px;color:var(--dsw-alias-label-secondary);padding:5px 0;border-radius:6px;cursor:pointer}
.kbd-desk-seg button.is-on{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 1px 2px rgba(0,0,0,.08);font-weight:600}
.kbd-desk-seg button span{font-size:9px;color:var(--dsw-alias-label-secondary);margin-left:3px;font-weight:400}
.kbd-desk-url{display:flex;gap:5px;align-items:center}
.kbd-desk-url .kbd-input{flex:1;min-width:0;font-size:11px;padding:5px 7px}
.kbd-desk-search input{width:100%;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);border-radius:7px;padding:5px 8px;font:inherit;font-size:10.5px;color:var(--dsw-alias-label-primary);outline:none}
.kbd-desk-search input:focus{border-color:var(--dsw-alias-brand-primary)}
.kbd-desk-filters{display:flex;align-items:center;justify-content:space-between;gap:6px}
.kbd-desk-chips{display:flex;gap:3px;flex-wrap:wrap}
.kbd-desk-chip{border:1px solid transparent;background:transparent;font:inherit;font-size:10px;color:var(--dsw-alias-label-secondary);padding:3px 5px;border-radius:5px;cursor:pointer;white-space:nowrap}
.kbd-desk-chip.is-on{background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary)}
.kbd-desk-chip span{font-size:9px;color:var(--dsw-alias-label-secondary);margin-left:2px}
.kbd-desk-space{border:1px solid var(--dsw-alias-border-l1);background:transparent;border-radius:5px;font:inherit;font-size:9.5px;color:var(--dsw-alias-label-secondary);padding:3px 4px;max-width:76px}
.kbd-desk-sort{border:0;background:transparent;font:inherit;font-size:9.5px;color:var(--dsw-alias-label-secondary);cursor:pointer;padding:0}
.kbd-desk-scroll{flex:1;min-height:0;overflow-y:auto;padding:0 8px 18px}
.kbd-desk-scroll::-webkit-scrollbar{width:5px}
.kbd-desk-scroll::-webkit-scrollbar-thumb{background:var(--dsw-alias-border-l1);border-radius:4px}
.kbd-desk-resume{width:100%;text-align:left;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 7%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 18%,transparent);border-radius:8px;padding:8px 9px;margin:4px 0 9px;cursor:pointer;font:inherit}
.kbd-desk-resume-label{display:block;font-size:8px;letter-spacing:.12em;color:var(--dsw-alias-brand-primary);font-weight:700}
.kbd-desk-resume-title{display:block;font-size:11px;line-height:1.45;font-weight:600;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--dsw-alias-label-primary)}
.kbd-desk-resume-meta{display:block;font-size:9px;color:var(--dsw-alias-label-secondary);margin-top:2px}
.kbd-desk-group{padding-top:4px}
.kbd-desk-group-head{display:flex;justify-content:space-between;align-items:center;padding:8px 4px 4px;font-size:8.5px;letter-spacing:.12em;color:var(--dsw-alias-label-secondary);font-weight:700}
.kbd-desk-group-head span:last-child{font-weight:400;letter-spacing:0}
.kbd-desk-row{position:relative;width:100%;display:flex;gap:7px;text-align:left;background:transparent;border:0;border-radius:7px;padding:7px 6px;cursor:pointer;font:inherit;color:inherit}
.kbd-desk-row:hover{background:var(--dsw-alias-bg-layer-2)}
.kbd-desk-row.is-active{background:var(--dsw-alias-bg-layer-2);box-shadow:inset 2px 0 0 var(--dsw-alias-brand-primary)}
.kbd-desk-glyph{flex:none;width:13px;text-align:center;font-size:9px;line-height:1.6;color:var(--dsw-alias-label-secondary)}
.kbd-desk-glyph.is-reading{color:var(--dsw-alias-state-warn-primary)}
.kbd-desk-glyph.is-idea{color:var(--dsw-alias-brand-primary)}
.kbd-desk-row-main{min-width:0;flex:1}
.kbd-desk-row-title{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:11.5px;line-height:1.45;font-weight:550;color:var(--dsw-alias-label-primary)}
.kbd-desk-row-meta{display:block;font-size:9px;color:var(--dsw-alias-label-secondary);margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kbd-desk-more{width:100%;border:0;background:transparent;font:inherit;font-size:9.5px;color:var(--dsw-alias-label-secondary);padding:11px 0;cursor:pointer}
.kbd-desk-more:hover{color:var(--dsw-alias-label-primary)}
.kbd-desk-empty{padding:28px 12px;text-align:center;font-size:10.5px;line-height:1.7;color:var(--dsw-alias-label-secondary)}
.kbd-desk-allmarks{display:flex;align-items:center;gap:6px;width:100%;border:1px dashed var(--dsw-alias-border-l1);background:transparent;border-radius:7px;padding:6px 8px;margin:3px 0 8px;font:inherit;font-size:9.5px;color:var(--dsw-alias-label-secondary);cursor:pointer;text-align:left}
.kbd-desk-allmarks em{margin-left:auto;font-style:normal;font-size:8px;opacity:.7}
.kbd-desk-allmarks:hover{background:var(--dsw-alias-bg-layer-2)}
.kbd-desk-idea-card{width:100%;display:block;text-align:left;border:0;border-top:1px solid var(--dsw-alias-border-l1);background:transparent;border-radius:0;padding:9px 5px;cursor:pointer;font:inherit;color:inherit}
.kbd-desk-idea-card.is-active{background:var(--dsw-alias-bg-layer-2);border-radius:7px;box-shadow:inset 2px 0 0 var(--dsw-alias-brand-primary)}
.kbd-desk-idea-line{display:flex;gap:4px;align-items:flex-start}
.kbd-desk-idea-title{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:11.5px;line-height:1.48;font-weight:600;color:var(--dsw-alias-label-primary)}
.kbd-desk-idea-latest{display:block;font-size:9px;color:var(--dsw-alias-label-secondary);margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;opacity:.85}
.kbd-desk-reader{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;display:flex;flex-direction:column;min-height:0;flex:1;overflow:hidden}
.kbd-desk-kicker{font-size:9px;letter-spacing:.1em;text-transform:uppercase;color:var(--dsw-alias-brand-primary);font-weight:650;margin-bottom:5px}
.kbd-desk-main-empty{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:30px}
.kbd-desk-mobile-back{border:0;background:transparent;font:inherit;font-size:11px;color:var(--dsw-alias-brand-primary);cursor:pointer}
.kbd-desk-pager{display:flex;justify-content:space-between;gap:12px;padding:10px 16px 14px;border-top:1px solid var(--dsw-alias-border-l1)}
.kbd-desk-pager button{border:0;background:transparent;font:inherit;text-align:left;cursor:pointer;max-width:47%;padding:0;color:var(--dsw-alias-label-secondary)}
.kbd-desk-pager button:last-child{text-align:right}
.kbd-desk-pager button:disabled{opacity:.45;cursor:default}
.kbd-desk-pager span{display:block;font-size:8.5px;letter-spacing:.1em;text-transform:uppercase}
.kbd-desk-pager span+span{font-size:10.5px;letter-spacing:0;text-transform:none;color:var(--dsw-alias-label-primary);margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kbd-desk-idea{flex:1;min-height:0;overflow-y:auto;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:18px 22px 40px}
.kbd-desk-idea::-webkit-scrollbar{width:6px}
.kbd-desk-idea::-webkit-scrollbar-thumb{background:var(--dsw-alias-border-l1);border-radius:5px}
.kbd-desk-idea-head{display:flex;justify-content:space-between;align-items:center;gap:10px}
.kbd-desk-statement{font-size:21px;line-height:1.45;font-weight:650;letter-spacing:-.015em;margin:10px 0 8px;color:var(--dsw-alias-label-primary)}
.kbd-desk-idea-meta{font-size:9.5px;color:var(--dsw-alias-label-secondary);margin-bottom:10px}
.kbd-desk-topics{display:flex;flex-wrap:wrap;gap:4px;margin:6px 0 10px}
.kbd-desk-topic{border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);border-radius:4px;font:inherit;font-size:9px;color:var(--dsw-alias-brand-primary);padding:3px 6px;cursor:pointer;margin:0 4px 4px 0}
.kbd-desk-topic:hover{border-color:var(--dsw-alias-brand-primary)}
.kbd-desk-seed{margin:10px 0;padding:9px 11px;border:1px dashed var(--dsw-alias-border-l1);border-radius:7px;background:var(--dsw-alias-bg-layer-2);font-size:10px;line-height:1.65;color:var(--dsw-alias-label-secondary)}
.kbd-desk-section{font-size:8.5px;letter-spacing:.12em;text-transform:uppercase;color:var(--dsw-alias-label-secondary);font-weight:700;margin:18px 0 8px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:12px}
.kbd-desk-evidence{display:flex;flex-direction:column;gap:12px}
.kbd-desk-ev{position:relative;padding-left:14px}
.kbd-desk-ev::before{content:"";position:absolute;left:0;top:4px;width:5px;height:5px;border-radius:50%;border:1.4px solid var(--dsw-alias-brand-primary)}
.kbd-desk-ev::after{content:"";position:absolute;left:2px;top:11px;bottom:-12px;width:1px;background:var(--dsw-alias-border-l1)}
.kbd-desk-ev:last-child::after{display:none}
.kbd-desk-ev-head{font-size:8.5px;color:var(--dsw-alias-label-secondary)}
.kbd-desk-ev blockquote{margin:4px 0 5px;padding-left:8px;border-left:2px solid var(--dsw-alias-border-l1);font-size:11px;line-height:1.65;color:var(--dsw-alias-label-primary)}
.kbd-desk-ev-thought{font-size:10px;line-height:1.6;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border-radius:4px;padding:5px 7px}
.kbd-desk-ev-claim{font-size:10px;line-height:1.6;color:var(--dsw-alias-brand-primary);margin-top:4px;font-weight:550}
.kbd-desk-ev .kbd-link{font-size:9px;margin-top:3px;display:inline-block}
.kbd-desk-versions{display:flex;flex-direction:column;gap:3px}
.kbd-desk-version{font-size:10px;line-height:1.6;color:var(--dsw-alias-label-secondary)}
.kbd-desk-topic-row{font-size:10.5px;line-height:1.65;padding:4px 0;color:var(--dsw-alias-label-primary)}
.kbd-desk-conflict{border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 30%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 6%,transparent);border-radius:6px;padding:8px 10px;margin:5px 0}
.kbd-desk-conflict div{font-size:10px;font-weight:600;color:var(--dsw-alias-label-primary)}
.kbd-desk-conflict p{margin:4px 0 0;font-size:9.5px;line-height:1.6;color:var(--dsw-alias-label-secondary)}
.kbd-desk-open{font-size:10.5px;line-height:1.6;padding:3px 0;color:var(--dsw-alias-label-primary)}
.kbd-desk-topic-idea{width:100%;display:flex;justify-content:space-between;gap:10px;text-align:left;border:0;border-bottom:1px solid var(--dsw-alias-border-l1);background:transparent;padding:7px 0;font:inherit;font-size:10.5px;line-height:1.5;color:var(--dsw-alias-label-primary);cursor:pointer}
.kbd-desk-topic-idea span:last-child{flex:none;font-size:9px;color:var(--dsw-alias-label-secondary)}
.kbd-desk-topic-idea:hover{color:var(--dsw-alias-brand-primary)}
.kbd-desk-muted-line{font-size:9.5px;line-height:1.7;color:var(--dsw-alias-label-secondary);padding:3px 0}
.kbd-desk-mark-group{padding-top:8px}
.kbd-desk-mark-group-head{display:flex;justify-content:space-between;gap:8px;font-size:10px;font-weight:600;color:var(--dsw-alias-label-secondary);padding:5px 0}
.kbd-desk-mark-row{width:100%;display:flex;flex-direction:column;gap:3px;text-align:left;border:0;border-top:1px solid var(--dsw-alias-border-l1);background:transparent;padding:7px 0;font:inherit;cursor:pointer;color:var(--dsw-alias-label-primary)}
.kbd-desk-mark-row span:first-child{font-size:10.5px;line-height:1.55}
.kbd-desk-mark-row span:last-child{font-size:9px;color:var(--dsw-alias-label-secondary)}
.kbd-desk-side{min-height:0}
.kbd-desk-side-head{display:flex;justify-content:space-between;align-items:baseline;padding:11px 11px 5px;gap:8px}
.kbd-desk-side-head h3{margin:0;font-size:9.5px;letter-spacing:.1em;text-transform:uppercase;color:var(--dsw-alias-label-secondary);font-weight:700}
.kbd-desk-side-head span{font-size:8.5px;color:var(--dsw-alias-label-secondary)}
.kbd-desk-side .kbd-btn{margin:2px 11px 8px}
.kbd-desk-link-row{width:calc(100% - 22px);margin:0 11px;display:flex;flex-direction:column;gap:2px;text-align:left;border:0;border-top:1px solid var(--dsw-alias-border-l1);background:transparent;padding:7px 0;font:inherit;cursor:pointer;color:inherit}
.kbd-desk-link-row:hover{background:var(--dsw-alias-bg-layer-2)}
.kbd-desk-rel{display:inline-block;width:fit-content;font-size:8px;letter-spacing:.04em;border:1px solid var(--dsw-alias-border-l1);border-radius:3px;padding:0 4px;color:var(--dsw-alias-label-secondary)}
.kbd-desk-rel.is-supports{color:var(--dsw-alias-state-success-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 35%,transparent)}
.kbd-desk-rel.is-contradicts{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 35%,transparent)}
.kbd-desk-rel.is-refines,.kbd-desk-rel.is-refined_by{color:var(--dsw-alias-brand-primary)}
.kbd-desk-link-statement{font-size:10px;line-height:1.5;color:var(--dsw-alias-label-primary)}
.kbd-desk-link-note{font-size:8.5px;line-height:1.5;color:var(--dsw-alias-label-secondary)}
.kbd-desk-source-row{display:flex;justify-content:space-between;gap:8px;padding:5px 11px;font-size:9px;color:var(--dsw-alias-label-secondary);border-bottom:1px solid var(--dsw-alias-border-l1)}
.kbd-desk-source-row span{flex:none}

.kbd-desk-link-row{display:flex;flex-direction:row;width:auto;align-items:flex-start;gap:4px;margin:0 11px;border-top:1px solid var(--dsw-alias-border-l1);padding:7px 0}
.kbd-desk-link-row:hover{background:var(--dsw-alias-bg-layer-2)}
.kbd-desk-link-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;text-align:left;border:0;background:transparent;padding:0;font:inherit;cursor:pointer;color:inherit}
.kbd-desk-unlink{flex:none;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;line-height:1;cursor:pointer;padding:2px 3px;opacity:.65}
.kbd-desk-unlink:hover{color:var(--dsw-alias-state-error-primary);opacity:1}
.kbd-desk-pick-row.is-on{border-left:2px solid var(--dsw-alias-brand-primary);padding-left:6px}
.kbd-desk-topic-def{font-size:11px;line-height:1.75;color:var(--dsw-alias-label-secondary);margin:2px 0 10px}
.kbd-desk-dialog-wrap{position:fixed;inset:0;z-index:75;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.32);padding:20px}
.kbd-desk-dialog-back{position:absolute;inset:0}
.kbd-desk-dialog{position:relative;width:min(480px,100%);max-height:82vh;overflow-y:auto;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:16px 18px;box-shadow:0 20px 50px rgba(0,0,0,.25)}
.kbd-desk-dialog h3{margin:4px 0 10px;font-size:14px;line-height:1.5}
.kbd-desk-types{display:flex;flex-direction:column;gap:4px;margin:8px 0}
.kbd-desk-type{display:flex;align-items:baseline;gap:8px;text-align:left;border:1px solid var(--dsw-alias-border-l1);background:transparent;border-radius:6px;padding:6px 8px;font:inherit;font-size:10px;color:var(--dsw-alias-label-primary);cursor:pointer}
.kbd-desk-type span{font-size:8.5px;color:var(--dsw-alias-label-secondary)}
.kbd-desk-type.is-on{border-color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 7%,transparent)}
.kbd-desk-dialog .kbd-textarea{width:100%;margin:6px 0}
.kbd-desk-pick-list{display:flex;flex-direction:column;gap:2px;margin:8px 0}
.kbd-desk-pick-row{display:flex;flex-direction:column;gap:2px;text-align:left;border:0;border-top:1px solid var(--dsw-alias-border-l1);background:transparent;padding:7px 0;font:inherit;cursor:pointer;color:var(--dsw-alias-label-primary)}
.kbd-desk-pick-row span:first-child{font-size:10.5px;line-height:1.5}
.kbd-desk-pick-row span:last-child{font-size:8.5px;color:var(--dsw-alias-label-secondary)}
.kbd-desk-claim-ideas{display:flex;flex-direction:column;gap:3px;margin-top:4px}
.kbd-desk-claim-idea{display:flex;align-items:center;gap:5px;font-size:9.5px;line-height:1.5;color:var(--dsw-alias-label-primary)}
.kbd-desk-claim-idea input{margin:0}
.kbd-desk-claim-idea span:last-child{font-size:8.5px;color:var(--dsw-alias-label-secondary)}
.kbd-desk-edit{display:flex;flex-direction:column;gap:6px;margin:8px 0}
.kbd-desk-edit .kbd-textarea{width:100%}
@media (max-width:1200px){
  .kbd-desk-grid{grid-template-columns:260px minmax(0,1fr)}
  .kbd-desk-side{display:none}
  .kbd-desk-side.is-thread{display:flex;position:fixed;left:8px;right:8px;bottom:8px;top:12vh;z-index:70;box-shadow:0 -10px 44px rgba(0,0,0,.4);border-radius:14px;background:var(--dsw-alias-bg-layer-1)}
}
@media (max-width:900px){
  .kbd-desk-grid{grid-template-columns:1fr}
  .kbd-desk.has-detail .kbd-desk-rail{display:none}
  .kbd-desk:not(.has-detail) .kbd-desk-center{display:none}
  .kbd-desk-reader{padding:0}
  .kbd-desk-statement{font-size:18px}
  .kbd-desk-idea{padding:14px 14px 30px}
}

@media (max-width:1080px){
  .kbd-learn-body{grid-template-columns:1fr;grid-template-rows:minmax(0,1fr)}
  .kbd-learn-body .kbd-learn-side{display:none}
  .kbd-learn-side.is-thread{display:flex;position:fixed;left:6px;right:6px;bottom:6px;top:12vh;z-index:70;box-shadow:0 -10px 44px rgba(0,0,0,.4);border-radius:14px}
  .kbd-learn-bar .kbd-input{min-width:0}
  .kbd-split,.kbd-split-wide{grid-template-columns:1fr}
}
`

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'raincoat-kb-desk' }, Panel))
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({ name: 'sidebar.panellist', id: 'raincoat-kb-desk', order: 24, label: () => '个人知识库' }, Icon),
        )
      },
    }
  },
})
