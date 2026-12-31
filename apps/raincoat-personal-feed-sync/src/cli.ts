import { resolve } from "node:path";
import { SyncDB, toPublicUser } from "./db.js";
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

  set-password --user <userId|handle|username> --password <pwd> [--username <newUsername>] [--name <displayName>]
  user set-password --user <userId|handle|username> --password <pwd> [--username <newUsername>] [--name <displayName>]
  user create --username <username> [--handle <handle>] [--password <pwd>] [--name <displayName>] [--role <member|admin>]
  user list

  token create --user <userId|handle|username> --scope <client|runner|shortcut> [--label <name>]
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

    if (
      group === "set-password" ||
      (group === "user" && action === "set-password")
    ) {
      const userRef =
        typeof flags.user === "string"
          ? flags.user
          : group === "set-password" && action
            ? action
            : "";
      const password = typeof flags.password === "string" ? flags.password : "";
      const username =
        typeof flags.username === "string" ? flags.username : undefined;
      const displayName =
        typeof flags.name === "string" ? flags.name : undefined;
      if (!userRef) throw new Error("请提供 --user <userId|handle|username>");
      if (!password) throw new Error("请提供 --password <password>（至少 8 位）");
      const updated = db.setUserPassword({
        userRef,
        password,
        username,
        displayName,
      });
      const pub = toPublicUser(updated);
      if (asJson) {
        console.log(JSON.stringify({ ok: true, user: pub }, null, 2));
      } else {
        console.log(
          `Password updated for ${pub.id}: username=${pub.username} handle=${pub.handle}`,
        );
      }
      return 0;
    }

    if (group === "user" && action === "create") {
      const handle = typeof flags.handle === "string" ? flags.handle : undefined;
      const username =
        typeof flags.username === "string" ? flags.username : undefined;
      const password =
        typeof flags.password === "string" ? flags.password : undefined;
      if (!handle && !username) {
        throw new Error("请提供 --username <username> 或 --handle <handle>");
      }
      const role =
        typeof flags.role === "string" && (flags.role === "admin" || flags.role === "member")
          ? (flags.role as UserRole)
          : "member";
      const result = db.createUserDirect({
        handle,
        username,
        password,
        displayName: typeof flags.name === "string" ? flags.name : undefined,
        role,
      });
      const pub = toPublicUser(result.user);
      if (asJson) {
        console.log(
          JSON.stringify({ user: pub, token: result.token }, null, 2),
        );
      } else {
        console.log(
          `User created: ${pub.id} (username=${pub.username}, handle=${pub.handle})`,
        );
        if (password) {
          console.log("Password configured (scrypt salted hash stored).");
        }
      }
      return 0;
    }

    if (group === "user" && action === "list") {
      const users = db.listUsers().map(toPublicUser);
      if (asJson) {
        console.log(JSON.stringify(users, null, 2));
      } else if (users.length === 0) {
        console.log("No users.");
      } else {
        for (const u of users) {
          console.log(
            `${u.id}  username=${u.username}  handle=${u.handle}  role=${u.role}  wechat=${u.wechatBound ? "yes" : "no"}  status=${u.status}`,
          );
        }
      }
      return 0;
    }

    if (group === "token" && action === "create") {
      const userRef = typeof flags.user === "string" ? flags.user : "";
      const scope = flags.scope;
      if (!userRef) throw new Error("请提供 --user <userId|handle|username>");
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
        console.log(`Credential created (${token.scope}) for ${user.username}: ${token.id}`);
        console.log(`Raw credential (shown once): ${token.raw_token}`);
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
