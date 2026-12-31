import { resolve } from "node:path";
import { SyncDB } from "./db.js";
import { isTokenScope, type UserRole } from "./types.js";

const BOOLEAN_FLAGS = new Set(["json", "help"]);

function parseArgs(argv: string[]): {
  positionals: string[];
  flags: Record<string, string | boolean>;
} {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const raw = arg.slice(2);
      const eqIdx = raw.indexOf("=");
      if (eqIdx !== -1) {
        flags[raw.slice(0, eqIdx)] = raw.slice(eqIdx + 1);
        continue;
      }
      const key = raw;
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function parseDurationToIso(spec: string): string {
  const match = spec.trim().match(/^(\d+)([mhd])$/i);
  if (!match) {
    throw new Error(`无效时长格式 "${spec}"，请使用例如 30m、24h、7d`);
  }
  const value = Number(match[1]);
  const unit = match[2].toLowerCase();
  const ms =
    unit === "m"
      ? value * 60_000
      : unit === "h"
        ? value * 3_600_000
        : value * 86_400_000;
  return new Date(Date.now() + ms).toISOString();
}

function printHelp(): void {
  console.log(`Raincoat Personal Feed Sync Admin CLI

Usage:
  npm run cli -- <command> [options]

Global options:
  --db <path>        SQLite path (default: SYNC_DB_PATH or ./.data/sync.sqlite)
  --json             Print JSON output

Commands:
  invite create [--max-uses <n>] [--expires-in <30m|24h|7d>] [--expires-at <iso>] [--code <CODE>] [--note <text>]
  invite list
  invite revoke <code>

  user create --handle <handle> [--name <displayName>] [--role <member|admin>]
  user list

  token create --user <userId|handle> --scope <client|runner|shortcut> [--label <name>]
`);
}

export function runCli(argv: string[]): number {
  const { positionals, flags } = parseArgs(argv);
  const [group, action, ...rest] = positionals;
  if (!group || flags.help || group === "help") {
    printHelp();
    return 0;
  }

  const dbPath = resolve(
    process.cwd(),
    typeof flags.db === "string"
      ? flags.db
      : process.env.SYNC_DB_PATH || "./.data/sync.sqlite",
  );
  const asJson = Boolean(flags.json);
  const db = new SyncDB({ path: dbPath });

  try {
    if (group === "invite" && action === "create") {
      const maxUses =
        typeof flags["max-uses"] === "string" ? Number(flags["max-uses"]) : 1;
      const expiresAt =
        typeof flags["expires-at"] === "string"
          ? flags["expires-at"]
          : typeof flags["expires-in"] === "string"
            ? parseDurationToIso(flags["expires-in"])
            : null;
      const invite = db.createInvite({
        code: typeof flags.code === "string" ? flags.code : undefined,
        maxUses,
        expiresAt,
        note: typeof flags.note === "string" ? flags.note : "",
        createdBy:
          typeof flags["created-by"] === "string" ? flags["created-by"] : "cli",
      });
      if (asJson) {
        console.log(JSON.stringify(invite, null, 2));
      } else {
        console.log(`Invite created: ${invite.code}`);
        console.log(
          `  max_uses=${invite.max_uses} expires_at=${invite.expires_at ?? "never"} note=${invite.note || "-"}`,
        );
      }
      return 0;
    }

    if (group === "invite" && action === "list") {
      const invites = db.listInvites();
      if (asJson) {
        console.log(JSON.stringify(invites, null, 2));
      } else if (invites.length === 0) {
        console.log("No invites.");
      } else {
        for (const inv of invites) {
          const state = inv.revoked_at
            ? "revoked"
            : inv.used_count >= inv.max_uses
              ? "exhausted"
              : inv.expires_at && Date.parse(inv.expires_at) <= Date.now()
                ? "expired"
                : "active";
          console.log(
            `${inv.code}  [${state}]  uses=${inv.used_count}/${inv.max_uses}  expires=${inv.expires_at ?? "never"}  note=${inv.note || "-"}`,
          );
        }
      }
      return 0;
    }

    if (group === "invite" && action === "revoke") {
      const code = rest[0];
      if (!code) throw new Error("请提供邀请码: invite revoke <code>");
      const ok = db.revokeInvite(code);
      if (!ok) {
        console.error(`Invite not found or already revoked: ${code}`);
        return 1;
      }
      console.log(asJson ? JSON.stringify({ ok: true, code }) : `Revoked invite: ${code}`);
      return 0;
    }

    if (group === "user" && action === "create") {
      const handle = typeof flags.handle === "string" ? flags.handle : "";
      if (!handle) throw new Error("请提供 --handle <handle>");
      const role =
        typeof flags.role === "string" && (flags.role === "admin" || flags.role === "member")
          ? (flags.role as UserRole)
          : "member";
      const result = db.createUserDirect({
        handle,
        displayName: typeof flags.name === "string" ? flags.name : undefined,
        role,
      });
      if (asJson) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(`User created: ${result.user.id} (${result.user.handle})`);
        console.log(`Initial client token (shown once): ${result.token.raw_token}`);
      }
      return 0;
    }

    if (group === "user" && action === "list") {
      const users = db.listUsers();
      if (asJson) {
        console.log(JSON.stringify(users, null, 2));
      } else if (users.length === 0) {
        console.log("No users.");
      } else {
        for (const u of users) {
          console.log(
            `${u.id}  handle=${u.handle}  role=${u.role}  status=${u.status}  invite=${u.invite_code_used ?? "-"}`,
          );
        }
      }
      return 0;
    }

    if (group === "token" && action === "create") {
      const userRef = typeof flags.user === "string" ? flags.user : "";
      const scope = flags.scope;
      if (!userRef) throw new Error("请提供 --user <userId|handle>");
      if (!isTokenScope(scope)) {
        throw new Error("请提供有效 --scope <client|runner|shortcut>");
      }
      const user = db.findUserByIdOrHandle(userRef);
      if (!user) throw new Error(`找不到用户: ${userRef}`);
      const token = db.createToken(
        user.id,
        scope,
        typeof flags.label === "string" ? flags.label : `cli-${scope}`,
      );
      if (asJson) {
        console.log(JSON.stringify(token, null, 2));
      } else {
        console.log(`Token created (${token.scope}) for ${user.handle}: ${token.id}`);
        console.log(`Raw token (shown once): ${token.raw_token}`);
      }
      return 0;
    }

    console.error(`Unknown command: ${positionals.join(" ")}`);
    printHelp();
    return 1;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  } finally {
    db.close();
  }
}

const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith("/cli.ts") || process.argv[1].endsWith("/cli.js"));

if (isDirectRun) {
  process.exit(runCli(process.argv.slice(2)));
}
