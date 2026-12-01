import { randomUUID } from 'node:crypto';

export const CONTINUE = 'Continue the original task. First inspect the session and workspace. Complete only unfinished work, verify the result, and stop if user input or approval is required.';
export function parseQuota(body) {
  if (body?.base_resp?.status_code !== 0) throw new Error('MiniMax 额度查询未通过认证或业务检查');
  const rows = body.model_remains ?? body.data?.model_remains;
  if (!Array.isArray(rows)) throw new Error('MiniMax 额度响应格式未知');
  const row = rows.find(r => r.model_name === 'general') ?? rows.find(r => /^MiniMax-M/i.test(r.model_name));
  if (!row) throw new Error('没有找到 MiniMax 编程额度');
  function window(prefix, reset) {
    const status = row[`${prefix}_status`];
    const remaining = row[`${prefix}_remaining_percent`];
    if (status !== 3 && (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0 || remaining > 100)) return null;
    const time = Number(row[reset]);
    return { usedPercent: status === 3 ? 0 : 100 - remaining,
      resetsAt: Number.isFinite(time) && time > 0 ? time / (time > 1e12 ? 1000 : 1) : null,
      unlimited: status === 3 };
  }
  const primary = window('current_interval', 'end_time');
  const secondary = window('current_weekly', 'weekly_end_time');
  const known = [primary, secondary].filter(Boolean);
  return { primary, secondary, allowed: known.some(w => w.usedPercent >= 100) ? false : primary && secondary ? true : null };
}
export function quotaError(error) {
  // Match provider errors, never arbitrary assistant text or authentication failures.
  let message = '', current = error;
  for (let i = 0; current && i < 5; i++, current = current.cause) message += ' ' + String(current.message ?? current);
  return /(?:token|coding)\s*plan.*(?:limit|quota)|(?:quota|usage limit).*(?:exceed|reach|exhaust)|\b2062\b|套餐.*(?:用尽|耗尽|上限)|额度.*(?:耗尽|用尽)/i.test(message);
}
export function dueAt(usage, now) {
  const times = [usage?.primary, usage?.secondary].filter(w => w?.usedPercent >= 100 && w.resetsAt).map(w => w.resetsAt * 1000);
  return new Date(Math.max(now + 60000, ...times)).toISOString();
}
export class Engine {
  constructor(deps, saved = {}) {
    this.d = deps;
    this.state = { jobs: [], monitor_enabled: true, auto_resume: true, ...saved, bridge_version: '0.5.0' };
    // Accepted/uncertain sends are never repeated across plugin restarts.
    for (const j of this.state.jobs) if (j.delivery === 'pending') {
      j.status = 'needs_attention'; j.detail = '上次投递结果未确认，请检查原会话';
    } else if (j.status === 'running') {
      j.status = 'needs_attention'; j.detail = 'dsh 已重新加载，请检查原会话执行结果';
    }
    this.polling = false;
  }
  now() { return this.d.now?.() ?? Date.now(); }
  route(agent) { return this.d.route(agent); }
  mini(agent) { return agent && /^minimax(?:-|$)/i.test(this.route(agent)?.provider ?? '') && agent.session.header.origin !== 'subagent'; }
  job(agent) {
    let j = this.state.jobs.find(j => j.thread === agent.id);
    if (!j) {
      j = { id: `dsh-${agent.id}`, thread: agent.id, provider: 'minimax', title: agent.session.header.title ?? '',
        cwd: agent.session.header.cwd ?? '', status: agent.status === 'running' ? 'running' : 'observing', due_at: new Date(this.now()).toISOString() };
      this.state.jobs.push(j);
    }
    return j;
  }
  save() {
    this.state.service_heartbeat = new Date(this.now()).toISOString();
    this.state.jobs = this.state.jobs.slice(-200);
    this.d.persist(this.state);
  }
  error(agent, error) {
    if (!this.mini(agent) || !this.state.monitor_enabled) return;
    const j = this.job(agent);
    j.failed_seq = agent.session.seq; j.requestId = randomUUID(); j.delivery = null;
    j.status = quotaError(error) ? 'waiting' : 'needs_attention';
    j.detail = quotaError(error) ? 'MiniMax 额度中断，等待恢复' : '任务出错，请在 dsh 原会话处理';
    j.due_at = dueAt(this.state.usage, this.now());
    this.save();
  }
  status(agent, status) {
    if (!this.mini(agent)) return;
    const j = this.job(agent);
    if (status === 'running' && j.status !== 'waiting') j.status = 'running';
    if (status !== 'running' && j.status === 'running') { j.status = 'finished'; j.completed_at = new Date(this.now()).toISOString(); j.detail = '本轮执行结束，请在 dsh 查看结果'; }
    this.save();
  }
  event(session, event) {
    const j = this.state.jobs.find(j => j.thread === session.id);
    if (!j || event.type !== 'user/message') return;
    if (event.data?.source?.rpcId === j.requestId) return;
    if (j.status === 'waiting' || j.delivery === 'pending') {
      j.status = 'superseded'; j.detail = '会话已有新消息，跳过旧续跑'; this.save();
    }
  }
  async command(command) {
    const { action, jobId } = command;
    if (action === 'monitor-on') this.state.monitor_enabled = true;
    else if (action === 'monitor-off') this.state.monitor_enabled = false;
    else if (action === 'auto-on') this.state.auto_resume = true;
    else if (action === 'auto-off') this.state.auto_resume = false;
    else if (action === 'refresh') return this.poll();
    else {
      const j = this.state.jobs.find(j => j.id === jobId);
      if (!j) throw new Error('任务不存在');
      const agent = this.d.get(j.thread);
      if (action === 'cancel' && j.status === 'waiting') { j.status = 'cancelled'; j.detail = '已取消自动续跑'; }
      else if (action === 'stop' && agent?.status === 'running') { await this.d.cancel(agent); j.status = 'cancelled'; j.detail = '已停止，原会话保留'; }
      else if (action === 'resume') {
        if (agent?.status === 'running') throw new Error('会话正在执行');
        if (j.delivery === 'pending') throw new Error('上次投递结果尚未确认');
        if (!this.mini(agent)) throw new Error('请先在 dsh 打开此 MiniMax 会话');
        j.failed_seq = agent.session.seq; j.requestId = randomUUID(); j.delivery = null;
        j.status = 'waiting'; j.manual = true; j.due_at = new Date(this.now()).toISOString();
      } else throw new Error('此状态不支持该操作');
    }
    this.save();
  }
  async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      for (const a of this.d.list()) if (this.mini(a)) this.job(a);
      try {
        this.state.usage = await this.d.fetchQuota();
        this.state.last_poll_at = new Date(this.now()).toISOString();
        delete this.state.last_error;
      } catch (error) {
        this.state.usage = ['MINIMAX_KEY_MISSING', 'MINIMAX_ACCOUNT_INVALID'].includes(error?.code)
          ? { allowed: null, primary: null, secondary: null }
          : { ...(this.state.usage ?? {}), allowed: null };
        this.state.last_error = error?.code === 'MINIMAX_KEY_MISSING'
          ? '请在任务接力设置中保存 MiniMax API Key；钥匙串首次读取可能需要系统授权'
          : error?.code === 'MINIMAX_ACCOUNT_INVALID' ? 'MiniMax 账号配置异常，请在任务接力中重新保存'
          : 'MiniMax 额度查询失败，请检查应用内 Key、地区或网络；后台会重试';
        return;
      }
      if (!this.state.monitor_enabled) return;
      for (const j of this.state.jobs) {
        if (j.status !== 'waiting') continue;
        if (this.state.usage.allowed !== true) { j.due_at = dueAt(this.state.usage, this.now()); continue; }
        if (!this.state.auto_resume && !j.manual || Date.parse(j.due_at) > this.now()) continue;
        const a = this.d.get(j.thread);
        if (!a) { j.detail = '等待在 dsh 打开原会话'; continue; }
        if (!this.mini(a)) { j.status = 'superseded'; j.detail = '原会话已切换模型，跳过续跑'; continue; }
        if (a.status === 'running') { j.detail = '原会话仍在运行，等待空闲'; continue; }
        // Check only user progress; terminal bookkeeping may advance the raw seq.
        if (this.d.newerUser?.(a, j.failed_seq)) { j.status = 'superseded'; continue; }
        j.delivery = 'pending'; j.status = 'running'; j.manual = false;
        j.last_run_at = new Date(this.now()).toISOString(); j.detail = '交由 dsh 原会话继续';
        this.save();
        try { await this.d.send(a, j.requestId, CONTINUE); j.delivery = 'accepted'; }
        catch { j.status = 'needs_attention'; j.detail = '续跑投递未确认，请检查 dsh 原会话，避免重复发送'; }
      }
    } finally { this.polling = false; this.save(); }
  }
}
