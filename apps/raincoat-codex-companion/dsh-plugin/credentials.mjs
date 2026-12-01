import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const KEYCHAIN_SERVICE = 'local.taskrelay.minimax';
export function readAppAccount(home) {
  let config;
  try { config = JSON.parse(fs.readFileSync(path.join(home, 'minimax-account.json'), 'utf8')); }
  catch (error) {
    const code = error.code === 'ENOENT' ? 'MINIMAX_KEY_MISSING' : 'MINIMAX_ACCOUNT_INVALID';
    throw Object.assign(new Error('MiniMax account is not configured'), { code });
  }
  if (!['cn', 'international'].includes(config.region) || typeof config.revision !== 'string' || !config.revision)
    throw Object.assign(new Error('Invalid account configuration'), { code: 'MINIMAX_ACCOUNT_INVALID' });
  if (config.enabled !== true) throw Object.assign(new Error('MiniMax account is disabled'), { code: 'MINIMAX_KEY_MISSING' });
  return { region: config.region, revision: config.revision };
}
/** Only the app-owned Keychain item is read. No dsh/env/Claude credential fallback. */
export async function readAppCredential(home, run = promisify(execFile)) {
  const { region, revision } = readAppAccount(home);
  let result;
  try {
    result = await run('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', region, '-w'], {
      timeout: 8000, maxBuffer: 16384, encoding: 'utf8'
    });
  } catch {
    throw Object.assign(new Error('MiniMax Keychain item is unavailable'), { code: 'MINIMAX_KEY_MISSING' });
  }
  const key = result.stdout.trim();
  if (!key || key.length > 4096) throw Object.assign(new Error('MiniMax Keychain item is empty'), { code: 'MINIMAX_KEY_MISSING' });
  return { key, region, revision };
}
