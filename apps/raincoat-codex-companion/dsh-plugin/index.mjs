import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Engine, parseQuota } from './core.mjs';
import { readAppCredential, readAppAccount } from './credentials.mjs';

export const name = 'raincoat-quota-dsh';
export function apply(ctx, _config = {}, internals = {}) {
  ctx.inject(['agents', 'sessionController', 'sessionProjections'], ctx => {
    const home = path.join(os.homedir(), 'Library/Application Support/Codex Quota Companion');
    const inbox = path.join(home, 'minimax-commands');
    const status = path.join(home, 'minimax-state.json');
    fs.mkdirSync(inbox, { recursive: true, mode: 0o700 });
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(status, 'utf8')); } catch {}
    const engine = new Engine({
      list: () => ctx.agents.list(), get: id => ctx.agents.get(id),
      route: a => ctx.sessionProjections.snapshot(a.session, ['modelSelection']).values.modelSelection?.next,
      newerUser: (a, seq) => a.session.log.some(e => e.seq >= seq && e.type === 'user/message'),
      send: (a, id, text) => ctx.sessionController.commands.prompt({ sessionId: a.id, requestId: id,
        content: [{ type: 'text', text }], mode: 'followup' }, { kind: 'user', rpcId: id }),
      cancel: a => a.cancel({ kind: 'user' }),
      fetchQuota: async () => {
        engine.state.credential_source = 'app-keychain';
        engine.state.credential_configured = false;
        const { key, region, revision } = await (internals.readCredential ?? readAppCredential)(home);
        engine.state.credential_configured = true;
        engine.state.region = region;
        const host = region === 'cn' ? 'www.minimaxi.com' : 'www.minimax.io';
        const response = await fetch(`https://${host}/v1/token_plan/remains`, {
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          redirect: 'error', signal: AbortSignal.timeout(15000)
        });
        if (!response.ok) throw new Error('MiniMax quota request failed');
        const body = await response.text();
        if (body.length > 1024 * 1024) throw new Error('MiniMax response too large');
        const current = (internals.readAccount ?? readAppAccount)(home);
        if (current.region !== region || current.revision !== revision) throw Object.assign(new Error('Account changed during request'), { code: 'MINIMAX_ACCOUNT_INVALID' });
        return parseQuota(JSON.parse(body));
      },
      persist: state => {
        const tmp = `${status}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
        fs.renameSync(tmp, status);
      }
    }, saved);
    ctx.on('agent/error', ({ agent, error }) => engine.error(agent, error));
    ctx.on('agent/status', ({ agent, status }) => engine.status(agent, status));
    ctx.on('session/event', (session, event) => engine.event(session, event));
    let working = false;
    const commands = async () => {
      if (working) return;
      working = true;
      try {
        for (const name of fs.readdirSync(inbox).filter(n => /^[0-9a-f-]+\.json$/.test(n)).sort()) {
          const file = path.join(inbox, name);
          try {
            const info = fs.lstatSync(file);
            if (!info.isFile() || info.size > 4096) throw new Error('Invalid command file');
            const command = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (typeof command.created_at !== 'number' || Math.abs(Date.now() - command.created_at) > 300000) throw new Error('Expired command');
            await engine.command(command);
            engine.state.last_command_error = null;
          } catch { engine.state.last_command_error = '操作未完成，请检查任务当前状态或 dsh 日志'; }
          fs.unlinkSync(file);
          engine.save();
        }
      } finally { working = false; }
    };
    engine.state.credential_source = 'app-keychain';
    engine.state.credential_configured = false;
    engine.state.usage = { allowed: null, primary: null, secondary: null };
    engine.save();
    void engine.poll();
    const poll = setInterval(() => void engine.poll(), 60000);
    const control = setInterval(() => { void commands(); engine.save(); }, 2000);
    poll.unref?.(); control.unref?.();
    ctx.effect(() => () => { clearInterval(poll); clearInterval(control); }, 'raincoat-quota-dsh timers');
  });
}
