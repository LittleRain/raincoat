import type { Channel, SkillId } from "../types.js";
import type {
  ChannelSkill,
  SkillContext,
  SkillHealth,
  SkillManifest,
} from "./contract.js";
import { xhsSkill } from "./xhs/ingest.js";
import { wechatSkill } from "./wechat/ingest.js";
import { twitterSkill } from "./x-twitter/ingest.js";
import { podcastRssSkill } from "./podcast-rss/ingest.js";
import { xiaoyuzhouSkill } from "./xiaoyuzhou/ingest.js";

export function createDefaultSkills(): ChannelSkill[] {
  return [
    xhsSkill,
    wechatSkill,
    twitterSkill,
    xiaoyuzhouSkill,
    podcastRssSkill,
  ];
}

export class SkillRegistry {
  private readonly skills: ChannelSkill[] = [];
  private readonly byId = new Map<SkillId, ChannelSkill>();
  private readonly byChannel = new Map<Channel, ChannelSkill>();

  constructor(skills: ChannelSkill[] = createDefaultSkills()) {
    for (const skill of skills) {
      this.register(skill);
    }
  }

  register(skill: ChannelSkill): void {
    const existingIdx = this.skills.findIndex(
      (s) => s.manifest.id === skill.manifest.id,
    );
    if (existingIdx >= 0) {
      this.skills[existingIdx] = skill;
    } else {
      this.skills.push(skill);
    }
    this.byId.set(skill.manifest.id, skill);
    this.byChannel.set(skill.manifest.channel, skill);
  }

  list(): ChannelSkill[] {
    return [...this.skills];
  }

  manifests(): SkillManifest[] {
    return this.skills.map((s) => s.manifest);
  }

  get(id: SkillId): ChannelSkill | undefined {
    return this.byId.get(id);
  }

  matchUrl(url: string): ChannelSkill | undefined {
    for (const skill of this.skills) {
      if (skill.matchUrl(url)) return skill;
    }
    return undefined;
  }

  findByChannel(channel: Channel | SkillId): ChannelSkill | undefined {
    const byId = this.byId.get(channel as SkillId);
    if (byId) return byId;
    if (channel === "rss") return this.byChannel.get("podcast");
    return this.byChannel.get(channel as Channel);
  }

  async healthCheckAll(ctx: SkillContext): Promise<SkillHealth[]> {
    return Promise.all(
      this.skills.map(async (skill) => {
        if (!skill.healthCheck) {
          return {
            ok: true,
            skillId: skill.manifest.id,
            status: "ready" as const,
            message: "就绪",
          };
        }
        return skill.healthCheck(ctx);
      }),
    );
  }
}

export const defaultSkillRegistry = new SkillRegistry();
