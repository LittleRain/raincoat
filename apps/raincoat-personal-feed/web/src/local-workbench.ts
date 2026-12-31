import type {
  FeedArticle,
  FeedArticleDetail,
  FeedListQuery,
  ItemNoteItem,
  PreferenceProfileData,
  PreferenceProfileRecord,
  PreferenceProposalItem,
  PreferencesSnapshot,
  ReadingProgressData,
} from "./api";
import type { ReadState } from "../../src/types";

const IDB_NAME = "raincoat-personal-feed-workbench-v1";
const IDB_STORE = "kv";
const IDB_VERSION = 1;
const STORAGE_PREFIX = "pfeed-local-workbench-v1:";
const SEED_VERSION = 1;

interface StoredWorkbenchState {
  seedVersion: number;
  items: FeedArticleDetail[];
  preferences: {
    current: PreferenceProfileRecord;
    history: PreferenceProfileRecord[];
    proposals: PreferenceProposalItem[];
  };
}

function nowIso(): string {
  return new Date().toISOString();
}

function makeLocalId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export function createSeedWorkbenchState(): StoredWorkbenchState {
  const t1 = "2026-12-28T09:00:00.000Z";
  const t2 = "2026-12-29T14:30:00.000Z";
  const t3 = "2026-12-30T08:15:00.000Z";

  const essayNote: ItemNoteItem = {
    id: "sample_note_local_first_1",
    item_id: "sample_local_first_essay",
    quote_excerpt:
      "The cloud should be a helpful assistant for sync and backup, not the gatekeeper that decides whether you can open your own notes.",
    body_markdown:
      "这段话点破了本地优先的核心：工具应该先在本地立即可用，云端只做按需跨端同步，而不是一上来就用登录墙拦住用户。",
    created_at: t3,
    updated_at: t3,
  };

  const sampleEssay: FeedArticleDetail = {
    id: "sample_local_first_essay",
    topic_id: "manual",
    channel: "web_list",
    source_label: "示例 · 外文精读",
    is_manual_ingest: true,
    is_sample: true,
    canonical_url: "https://www.inkandswitch.com/local-first/",
    extracted_url: "https://www.inkandswitch.com/local-first/",
    raw_share_text: "",
    title: "Local-First Software: You Own Your Data, in Spite of the Cloud",
    author: "Martin Kleppmann · Ink & Switch",
    published_at: t1,
    body_markdown: [
      "Cloud apps have transformed how we collaborate across devices, yet they quietly took away something fundamental: ownership and immediacy.",
      "",
      "In a local-first architecture, the primary copy of your data lives right on your device. Reading, annotating, and organizing work with zero network latency, even on an airplane or without signing into a server.",
      "",
      "The cloud should be a helpful assistant for sync and backup, not the gatekeeper that decides whether you can open your own notes.",
      "",
      "When you do want multi-device sync, a thin synchronization layer reconciles changes smoothly in the background while keeping sensitive credentials and personal workspaces strictly under your control.",
    ].join("\n"),
    summary_one_liner:
      "为什么真正面向长期积累的个人软件应该「本地优先」：数据先落在自己手里、零等待可读可写，云端只按需提供跨端同步。",
    key_points: [
      "核心读写默认发生在本地存储，无网络、无登录也能立即精读与做笔记",
      "云端退回为「按需同步与中继」，而不是决定能否打开工作台的守门人",
      "敏感凭据与个人工作区留在自己设备，换来更低的迁移成本与更长的内容寿命",
    ],
    human_anchor:
      "The cloud should be a helpful assistant for sync and backup, not the gatekeeper that decides whether you can open your own notes.",
    media_type: "article",
    media_urls: [],
    media_meta: {},
    engagement: {},
    source_lang: "en",
    score: 94,
    score_tier: "featured",
    score_reason: "贴合「Local-first 软件」与个人知识工作台主题，观点凝练且有清晰架构启发。",
    scoring_mode: "heuristic",
    guide: null,
    ingest_status: "ready",
    failure_code: null,
    failure_message: null,
    read_state: "unread",
    scroll_percent: 0,
    playback_seconds: 0,
    is_read: false,
    is_bookmarked: true,
    is_dismissed: false,
    dismiss_reason: null,
    note_count: 1,
    has_translation: true,
    has_transcript: false,
    created_at: t1,
    updated_at: t3,
    translation: {
      item_id: "sample_local_first_essay",
      target_lang: "zh-CN",
      summary_zh:
        "本文系统阐述了「本地优先（Local-First）」软件的七项原则：让你的设备始终持有数据主副本，把云端收敛为可选的跨端同步与备份通道，从而兼得离线即时体验与多端协作。",
      glossary: [
        {
          term: "Local-First",
          zh: "本地优先",
          note: "读写优先发生在用户本地存储，不依赖远端服务器可用性",
        },
        {
          term: "Sync Engine",
          zh: "轻同步引擎",
          note: "仅在需要跨设备同步时按增量同步状态",
        },
        {
          term: "Data Ownership",
          zh: "数据主权",
          note: "用户长期掌握自己沉淀的文本、观点与阅读记录",
        },
        {
          term: "Offline-First",
          zh: "离线可用",
          note: "断网或未登录状态下仍可完整阅读与记录",
        },
      ],
      paragraphs: [
        {
          idx: 0,
          orig: "Cloud apps have transformed how we collaborate across devices, yet they quietly took away something fundamental: ownership and immediacy.",
          trans:
            "云端应用改变了我们跨设备协作的方式，但也在不知不觉中带走了两件最根本的东西：数据的归属权，以及打开即用的即时感。",
        },
        {
          idx: 1,
          orig: "In a local-first architecture, the primary copy of your data lives right on your device. Reading, annotating, and organizing work with zero network latency, even on an airplane or without signing into a server.",
          trans:
            "在本地优先的架构里，数据的主副本始终保存在你的设备上。精读文章、写观点卡片与整理偏好都能零延迟完成——即便在飞机上，或者尚未登录任何远端账号。",
        },
        {
          idx: 2,
          orig: "The cloud should be a helpful assistant for sync and backup, not the gatekeeper that decides whether you can open your own notes.",
          trans:
            "云端应该是一位克制的同步与备份助手，而不是决定你能否打开自己笔记的守门人。",
        },
        {
          idx: 3,
          orig: "When you do want multi-device sync, a thin synchronization layer reconciles changes smoothly in the background while keeping sensitive credentials and personal workspaces strictly under your control.",
          trans:
            "当你确实需要多端同步时，轻量同步层会在后台平稳汇总变更；而敏感凭据与个人采集工作区依然严格留在你自己的设备上。",
        },
      ],
      status: "ready",
      updated_at: t1,
    },
    transcript: null,
    notes: [essayNote],
    progress: {
      item_id: "sample_local_first_essay",
      read_state: "unread",
      scroll_percent: 0,
      playback_seconds: 0,
      client_updated_at: t1,
      updated_at: t1,
    },
    queue: null,
  };

  const samplePodcast: FeedArticleDetail = {
    id: "sample_xiaoyuzhou_podcast",
    topic_id: "manual",
    channel: "xiaoyuzhou",
    source_label: "示例 · 播客导读",
    is_manual_ingest: true,
    is_sample: true,
    canonical_url: "https://www.xiaoyuzhoufm.com/",
    extracted_url: "https://www.xiaoyuzhoufm.com/",
    raw_share_text: "",
    title: "Vol.42 为什么重度信息消费者都在回归「慢阅读」与个人知识工作台？",
    author: "慢变量播客",
    published_at: t2,
    body_markdown: [
      "这期节目聊了一个越来越普遍的体感：每天刷了上百条推送，周末回想起来却几乎什么都没留下。",
      "",
      "两位嘉宾结合自己用播客转写、时间轴导读与观点卡片改造输入流的实践，拆解了如何把「被动刷流」改成「主动筛、慢慢读、留观点」。",
    ].join("\n"),
    summary_one_liner:
      "用「先看导读时间线、再跳听关键片段、随手留观点卡片」的三步法，把 40 分钟长播客变成可检索的个人资产。",
    key_points: [
      "先看 30 秒结构化导读与「先听这几段」，避免盲听半小时才发现跑题",
      "用可搜索的带时间戳逐字稿快速定位金句，选中即可引用到观点卡片",
      "把「收藏」和「写下 3 句话判断」结合起来，长期反哺个人兴趣偏好档案",
    ],
    human_anchor:
      "真正决定输入质量的不是每天刷了多少条，而是有几条让你愿意停下来写一段自己的判断。",
    media_type: "podcast",
    media_urls: [],
    media_meta: {
      durationSec: 2340,
      podcastTitle: "慢变量播客",
    },
    engagement: {},
    source_lang: "zh",
    score: 91,
    score_tier: "featured",
    score_reason: "含完整时间轴导读与逐字稿示例，适合体验点击时间戳跳转与观点沉淀。",
    scoring_mode: "heuristic",
    guide: {
      oneLiner:
        "信息过载不是靠更快地刷来解决的，而是靠更早地筛、更深地读，以及把思考沉淀成自己的观点卡片。",
      listenFirst: [
        {
          start_sec: 270,
          end_sec: 680,
          title: "为什么「收藏夹吃灰」几乎是必然结果",
          reason: "拆解了无摘要、无时间轴导致重看成本过高的根本原因。",
        },
        {
          start_sec: 1125,
          end_sec: 1630,
          title: "把长播客变成可检索笔记的 3 个习惯",
          reason: "可直接照搬的逐字稿检索 + 引用写观点实操流。",
        },
      ],
      timeline: [
        { start_sec: 15, title: "开场：信息消费从「刷推荐」到「建工作台」的拐点" },
        { start_sec: 270, title: "收藏夹吃灰的真正原因：缺少导读与上下文锚点" },
        { start_sec: 680, title: "音频消费的痛点：线性播放很难回顾核心论点" },
        { start_sec: 1125, title: "实战演示：时间轴导读 + 关键词定位逐字稿" },
        { start_sec: 1630, title: "如何用每周 10 分钟复盘更新自己的偏好档案" },
        { start_sec: 2100, title: "结语：把注意力留给经得起复读的内容" },
      ],
      keyTakeaways: [
        "先把「要不要花 40 分钟听完」变成一个 30 秒可判断的问题。",
        "听到启发时记下 2-3 句自己的反对或联想，比单纯划线有效十倍。",
        "定期把明确不想看的噪音写进偏好档案，比不断加新订阅更重要。",
      ],
    },
    ingest_status: "ready",
    failure_code: null,
    failure_message: null,
    read_state: "unread",
    scroll_percent: 0,
    playback_seconds: 0,
    is_read: false,
    is_bookmarked: false,
    is_dismissed: false,
    dismiss_reason: null,
    note_count: 0,
    has_translation: false,
    has_transcript: true,
    created_at: t2,
    updated_at: t2,
    translation: null,
    transcript: {
      item_id: "sample_xiaoyuzhou_podcast",
      source_type: "local_crisp_asr",
      language: "zh",
      duration_sec: 2340,
      segments: [
        {
          start_sec: 15,
          end_sec: 269,
          speaker: "主播",
          text: "欢迎回到慢变量播客。今天想聊一个特别真实的变化：身边越来越多工程师和产品人，开始关掉算法推荐流，重新搭自己的个人情报阅读室。",
        },
        {
          start_sec: 270,
          end_sec: 679,
          speaker: "嘉宾",
          text: "是的，我以前也有几千条稍后阅读，但打开时只剩干巴巴的标题，完全忘了当初为什么存它。没有导读和上下文锚点，收藏夹很快就会变成数字墓地。",
        },
        {
          start_sec: 680,
          end_sec: 1124,
          speaker: "主播",
          text: "播客尤其明显。你在通勤路上听到一句特别好的观点，过两天想引用给同事，却根本记不清在第几十分钟，只能硬着头皮拖动进度条。",
        },
        {
          start_sec: 1125,
          end_sec: 1629,
          speaker: "嘉宾",
          text: "所以我现在的做法是：先看时间轴导读挑出最值钱的两段，点时间戳直接跳过去听；有启发就选中逐字稿里的原话，顺手写一张观点卡片。",
        },
        {
          start_sec: 1630,
          end_sec: 2099,
          speaker: "主播",
          text: "而且这些观点卡片和「不感兴趣」的反馈不会白费——它们会持续反哺你的兴趣偏好档案，让真正贴合你当前问题的长文浮到最前面。",
        },
        {
          start_sec: 2100,
          end_sec: 2340,
          speaker: "嘉宾",
          text: "说到底，工具的目标不是帮你读完所有内容，而是帮你心安理得地跳过 90% 的噪音，把时间留给那 10% 值得反复咀嚼的东西。",
        },
      ],
      guide: {
        oneLiner:
          "信息过载不是靠更快地刷来解决的，而是靠更早地筛、更深地读，以及把思考沉淀成自己的观点卡片。",
        listenFirst: [
          {
            start_sec: 270,
            end_sec: 680,
            title: "为什么「收藏夹吃灰」几乎是必然结果",
            reason: "拆解了无摘要、无时间轴导致重看成本过高的根本原因。",
          },
          {
            start_sec: 1125,
            end_sec: 1630,
            title: "把长播客变成可检索笔记的 3 个习惯",
            reason: "可直接照搬的逐字稿检索 + 引用写观点实操流。",
          },
        ],
        timeline: [
          { start_sec: 15, title: "开场：信息消费从「刷推荐」到「建工作台」的拐点" },
          { start_sec: 270, title: "收藏夹吃灰的真正原因：缺少导读与上下文锚点" },
          { start_sec: 680, title: "音频消费的痛点：线性播放很难回顾核心论点" },
          { start_sec: 1125, title: "实战演示：时间轴导读 + 关键词定位逐字稿" },
          { start_sec: 1630, title: "如何用每周 10 分钟复盘更新自己的偏好档案" },
          { start_sec: 2100, title: "结语：把注意力留给经得起复读的内容" },
        ],
        keyTakeaways: [
          "先把「要不要花 40 分钟听完」变成一个 30 秒可判断的问题。",
          "听到启发时记下 2-3 句自己的反对或联想，比单纯划线有效十倍。",
          "定期把明确不想看的噪音写进偏好档案，比不断加新订阅更重要。",
        ],
      },
      updated_at: t2,
    },
    notes: [],
    progress: {
      item_id: "sample_xiaoyuzhou_podcast",
      read_state: "unread",
      scroll_percent: 0,
      playback_seconds: 0,
      client_updated_at: t2,
      updated_at: t2,
    },
    queue: null,
  };

  const sampleLongform: FeedArticleDetail = {
    id: "sample_social_longform",
    topic_id: "manual",
    channel: "wechat",
    source_label: "示例 · 精选长文",
    is_manual_ingest: true,
    is_sample: true,
    canonical_url: "https://rainpark.cn/pfeed/",
    extracted_url: "https://rainpark.cn/pfeed/",
    raw_share_text: "",
    title: "从信息焦虑到主动筛选：设计一套只服务于自己的每日情报流",
    author: "产品与系统笔记",
    published_at: t3,
    body_markdown: [
      "## 1. 先承认：你永远读不完所有好内容",
      "",
      "绝大多数阅读工具的问题，在于它们默认把「未读数归零」当成目标。一旦红点变成 300+，打开工具本身就成了一种负罪感。",
      "",
      "更健康的做法是**分层**：每天只把最契合当前问题的少数内容放到精选区，其余自动退居候选池，错过也不必愧疚。",
      "",
      "## 2. 把「当下正在思考的问题」写下来",
      "",
      "兴趣是会流动的。三个月前你关心的是框架选型，这个月你可能更想知道如何把本地模型跑稳。把这些问题明确写进「偏好档案」，筛选才有真正的尺子。",
      "",
      "> 好问题比好订阅源更稀缺：带着具体问题去读，一篇普通文章也能挖出关键线索。",
      "",
      "## 3. 让本地工作台和云端同步各司其职",
      "",
      "- **打开即读**：在浏览器本地工作台就能试读、切换双语、记录观点与维护偏好，零门槛起步；",
      "- **按需跨端**：需要手机与电脑接力，或在路上随手用 iOS 快捷指令扔链接时，再登录账号开启云端队列；",
      "- **隐私留在自己手里**：平台登录态与本地工具配置只在你的 Mac 本机运行，绝不上传云端。",
    ].join("\n"),
    summary_one_liner:
      "用「明确问题清单 + 分层筛选 + 本地优先按需同步」三步，把每天的信息流从焦虑源变成顺手的决策助手。",
    key_points: [
      "放弃「未读清零」执念，通过分层把注意力集中到少数高信噪比内容",
      "用可读可改的「偏好档案」记录当前问题与不想看的噪音类型",
      "本地打开即用，跨端同步与手机快捷指令按需登录开启",
    ],
    human_anchor:
      "好问题比好订阅源更稀缺：带着具体问题去读，一篇普通文章也能挖出关键线索。",
    media_type: "article",
    media_urls: [],
    media_meta: {},
    engagement: {},
    source_lang: "zh",
    score: 88,
    score_tier: "featured",
    score_reason: "结构清晰、可操作性强，贴合个人情报流与信息筛选方法论。",
    scoring_mode: "heuristic",
    guide: null,
    ingest_status: "ready",
    failure_code: null,
    failure_message: null,
    read_state: "unread",
    scroll_percent: 0,
    playback_seconds: 0,
    is_read: false,
    is_bookmarked: false,
    is_dismissed: false,
    dismiss_reason: null,
    note_count: 0,
    has_translation: false,
    has_transcript: false,
    created_at: t3,
    updated_at: t3,
    translation: null,
    transcript: null,
    notes: [],
    progress: {
      item_id: "sample_social_longform",
      read_state: "unread",
      scroll_percent: 0,
      playback_seconds: 0,
      client_updated_at: t3,
      updated_at: t3,
    },
    queue: null,
  };

  const starterProfile: PreferenceProfileData = {
    focusTopics: ["Local-first 软件", "AI 工程实践", "信息筛选与慢阅读"],
    activeQuestions: ["如何让个人知识工作台既离线可用，又能按需跨端同步？"],
    preferredSources: ["Ink & Switch", "慢变量播客", "深度技术长文"],
    avoidList: ["标题党营销号", "无实操依据的情绪水文"],
  };

  const initialRecord: PreferenceProfileRecord = {
    version: 1,
    profile: starterProfile,
    updated_at: t3,
  };

  const sampleProposal: PreferenceProposalItem = {
    id: "sample_proposal_1",
    base_version: 1,
    proposed: {
      focusTopics: [
        "Local-first 软件",
        "AI 工程实践",
        "信息筛选与慢阅读",
        "播客转写与语音交互",
      ],
      activeQuestions: [
        "如何让个人知识工作台既离线可用，又能按需跨端同步？",
      ],
      preferredSources: ["Ink & Switch", "慢变量播客", "深度技术长文"],
      avoidList: ["标题党营销号", "无实操依据的情绪水文"],
    },
    diff_summary: "示例提议：根据你对播客导读示例的兴趣，建议新增「播客转写与语音交互」",
    evidence: [
      {
        signal: "示例反馈",
        title: "Vol.42 为什么重度信息消费者都在回归「慢阅读」与个人知识工作台？",
        reason: "可点击下方「接受提议」「编辑后接受」或「驳回」体验偏好演化闭环（修改仅保存在当前浏览器）",
      },
    ],
    status: "pending",
    resolved_profile_version: null,
    created_at: t3,
    resolved_at: null,
  };

  return {
    seedVersion: SEED_VERSION,
    items: [sampleEssay, samplePodcast, sampleLongform],
    preferences: {
      current: initialRecord,
      history: [initialRecord],
      proposals: [sampleProposal],
    },
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function openIndexedDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function idbGet<T>(db: IDBDatabase, key: string): Promise<T | undefined> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result as T | undefined);
      req.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

function idbPut<T>(db: IDBDatabase, key: string, value: T): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(value, key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

export class LocalWorkbenchStore {
  private readonly storageKey: string;
  private readonly memoryOnly: boolean;
  private memoryFallback: StoredWorkbenchState | null = null;
  private cached: StoredWorkbenchState | null = null;
  private dbPromise: Promise<IDBDatabase | null> | null = null;

  constructor(options?: { storageKey?: string; memoryOnly?: boolean }) {
    this.storageKey = options?.storageKey ?? `${STORAGE_PREFIX}state`;
    this.memoryOnly = options?.memoryOnly ?? false;
  }

  private async getDb(): Promise<IDBDatabase | null> {
    if (this.memoryOnly) return null;
    if (!this.dbPromise) {
      this.dbPromise = openIndexedDb();
    }
    return this.dbPromise;
  }

  private async readPersisted(): Promise<StoredWorkbenchState | null> {
    if (this.memoryOnly) {
      return this.memoryFallback ? clone(this.memoryFallback) : null;
    }
    const db = await this.getDb();
    if (db) {
      const fromIdb = await idbGet<StoredWorkbenchState>(db, this.storageKey);
      if (fromIdb && Array.isArray(fromIdb.items) && fromIdb.preferences) {
        return clone(fromIdb);
      }
    }
    try {
      if (typeof localStorage !== "undefined") {
        const raw = localStorage.getItem(this.storageKey);
        if (raw) {
          const parsed = JSON.parse(raw) as StoredWorkbenchState;
          if (parsed && Array.isArray(parsed.items) && parsed.preferences) {
            return clone(parsed);
          }
        }
      }
    } catch {
      /* Ignore storage read errors */
    }
    return this.memoryFallback ? clone(this.memoryFallback) : null;
  }

  private async writePersisted(state: StoredWorkbenchState): Promise<void> {
    const snapshot = clone(state);
    this.cached = snapshot;
    this.memoryFallback = snapshot;
    if (this.memoryOnly) return;
    const db = await this.getDb();
    if (db) {
      const ok = await idbPut(db, this.storageKey, snapshot);
      if (ok) return;
    }
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(this.storageKey, JSON.stringify(snapshot));
      }
    } catch {
      /* Fall back to in-memory snapshot if storage quota is full */
    }
  }

  private async ensureState(): Promise<StoredWorkbenchState> {
    if (this.cached) return clone(this.cached);
    const existing = await this.readPersisted();
    if (existing) {
      this.cached = existing;
      return clone(existing);
    }
    const seeded = createSeedWorkbenchState();
    await this.writePersisted(seeded);
    return clone(seeded);
  }

  async resetToSamples(): Promise<void> {
    await this.writePersisted(createSeedWorkbenchState());
  }

  async listFeed(params: FeedListQuery = {}): Promise<FeedArticle[]> {
    const state = await this.ensureState();
    let list = state.items.filter((item) => !item.is_dismissed);

    if (params.status) {
      list = list.filter((item) => item.ingest_status === params.status);
    }
    if (params.readState) {
      list = list.filter((item) => item.read_state === params.readState);
    } else if (params.unread) {
      list = list.filter((item) => item.read_state !== "read" && !item.is_read);
    }
    if (params.bookmarked) {
      list = list.filter((item) => item.is_bookmarked);
    }
    if (params.channel) {
      list = list.filter((item) => item.channel === params.channel);
    }
    if (params.q && params.q.trim()) {
      const needle = params.q.trim().toLowerCase();
      list = list.filter((item) =>
        [
          item.title,
          item.summary_one_liner,
          item.body_markdown,
          item.author ?? "",
        ]
          .join("\n")
          .toLowerCase()
          .includes(needle),
      );
    }

    const sort = params.sort ?? "score";
    if (sort === "score") {
      list.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
    } else if (sort === "latest") {
      list.sort(
        (a, b) =>
          Date.parse(b.published_at ?? b.created_at) -
          Date.parse(a.published_at ?? a.created_at),
      );
    } else {
      list.sort(
        (a, b) =>
          Date.parse(b.updated_at ?? b.created_at) -
          Date.parse(a.updated_at ?? a.created_at),
      );
    }

    const offset = params.offset ?? 0;
    const limit = params.limit ?? 30;
    return list.slice(offset, offset + limit).map((detail) => {
      const { translation: _tr, transcript: _ts, notes, progress: _p, queue: _q, ...base } = detail;
      return {
        ...base,
        note_count: notes.length,
        has_translation: Boolean(detail.translation),
        has_transcript: Boolean(detail.transcript),
      };
    });
  }

  async getItem(id: string): Promise<FeedArticleDetail | null> {
    const state = await this.ensureState();
    const found = state.items.find((it) => it.id === id);
    if (!found) return null;
    return clone({
      ...found,
      note_count: found.notes.length,
    });
  }

  async updateProgress(
    id: string,
    patch: {
      read_state?: ReadState;
      scroll_percent?: number;
      playback_seconds?: number;
      is_bookmarked?: boolean;
      is_dismissed?: boolean;
      dismiss_reason?: string;
    },
  ): Promise<{ applied: boolean; item: FeedArticle; progress: ReadingProgressData }> {
    const state = await this.ensureState();
    const target = state.items.find((it) => it.id === id);
    if (!target) {
      throw new Error("条目不存在");
    }
    const now = nowIso();
    if (patch.scroll_percent !== undefined) {
      target.scroll_percent = Math.max(0, Math.min(100, Math.round(patch.scroll_percent * 10) / 10));
    }
    if (patch.playback_seconds !== undefined) {
      target.playback_seconds = Math.max(0, Math.floor(patch.playback_seconds));
    }
    if (patch.read_state !== undefined) {
      target.read_state = patch.read_state;
      target.is_read = patch.read_state === "read";
    } else if (
      target.read_state === "unread" &&
      ((patch.scroll_percent !== undefined && patch.scroll_percent > 0) ||
        (patch.playback_seconds !== undefined && patch.playback_seconds > 0))
    ) {
      target.read_state = "reading";
      target.is_read = false;
    }
    if (patch.is_bookmarked !== undefined) {
      target.is_bookmarked = patch.is_bookmarked;
    }
    if (patch.is_dismissed !== undefined) {
      target.is_dismissed = patch.is_dismissed;
    }
    if (patch.dismiss_reason !== undefined) {
      target.dismiss_reason = patch.dismiss_reason;
    }
    target.updated_at = now;
    target.progress = {
      item_id: target.id,
      read_state: target.read_state,
      scroll_percent: target.scroll_percent,
      playback_seconds: target.playback_seconds,
      client_updated_at: now,
      updated_at: now,
    };
    await this.writePersisted(state);
    const { translation: _tr, transcript: _ts, notes, progress, queue: _q, ...article } = target;
    return {
      applied: true,
      item: { ...article, note_count: notes.length },
      progress: clone(progress),
    };
  }

  async listNotes(itemId: string): Promise<ItemNoteItem[]> {
    const state = await this.ensureState();
    const target = state.items.find((it) => it.id === itemId);
    return target ? clone(target.notes) : [];
  }

  async createNote(
    itemId: string,
    input: { body_markdown: string; quote_excerpt?: string },
  ): Promise<ItemNoteItem> {
    const body = input.body_markdown.trim();
    if (!body) throw new Error("请输入观点内容");
    const state = await this.ensureState();
    const target = state.items.find((it) => it.id === itemId);
    if (!target) throw new Error("条目不存在");
    const now = nowIso();
    const note: ItemNoteItem = {
      id: makeLocalId("lnote"),
      item_id: itemId,
      quote_excerpt: (input.quote_excerpt ?? "").trim(),
      body_markdown: body,
      created_at: now,
      updated_at: now,
    };
    target.notes = [note, ...target.notes];
    target.note_count = target.notes.length;
    target.updated_at = now;
    await this.writePersisted(state);
    return clone(note);
  }

  async updateNote(
    itemId: string,
    noteId: string,
    input: { body_markdown: string; quote_excerpt?: string },
  ): Promise<ItemNoteItem> {
    const body = input.body_markdown.trim();
    if (!body) throw new Error("请输入观点内容");
    const state = await this.ensureState();
    const target = state.items.find((it) => it.id === itemId);
    if (!target) throw new Error("条目不存在");
    const note = target.notes.find((n) => n.id === noteId);
    if (!note) throw new Error("观点卡片不存在");
    note.body_markdown = body;
    if (input.quote_excerpt !== undefined) {
      note.quote_excerpt = input.quote_excerpt.trim();
    }
    note.updated_at = nowIso();
    await this.writePersisted(state);
    return clone(note);
  }

  async deleteNote(itemId: string, noteId: string): Promise<void> {
    const state = await this.ensureState();
    const target = state.items.find((it) => it.id === itemId);
    if (!target) throw new Error("条目不存在");
    target.notes = target.notes.filter((n) => n.id !== noteId);
    target.note_count = target.notes.length;
    await this.writePersisted(state);
  }

  async getPreferences(): Promise<PreferencesSnapshot> {
    const state = await this.ensureState();
    return {
      supported: true,
      current: clone(state.preferences.current),
      history: clone(state.preferences.history),
      proposals: clone(state.preferences.proposals),
    };
  }

  async savePreferences(
    profile: PreferenceProfileData,
  ): Promise<PreferenceProfileRecord> {
    const state = await this.ensureState();
    const nextVersion = state.preferences.current.version + 1;
    const record: PreferenceProfileRecord = {
      version: nextVersion,
      profile: {
        focusTopics: [...(profile.focusTopics ?? [])].map((s) => s.trim()).filter(Boolean),
        activeQuestions: [...(profile.activeQuestions ?? [])].map((s) => s.trim()).filter(Boolean),
        preferredSources: [...(profile.preferredSources ?? [])].map((s) => s.trim()).filter(Boolean),
        avoidList: [...(profile.avoidList ?? [])].map((s) => s.trim()).filter(Boolean),
      },
      updated_at: nowIso(),
    };
    state.preferences.current = record;
    state.preferences.history = [record, ...state.preferences.history].slice(0, 20);
    await this.writePersisted(state);
    return clone(record);
  }

  async resolveProposal(
    proposalId: string,
    payload: {
      action: "accept" | "edit" | "reject";
      editedProfile?: PreferenceProfileData;
    },
  ): Promise<{
    proposal: PreferenceProposalItem;
    profile: PreferenceProfileRecord;
  }> {
    const state = await this.ensureState();
    const proposal = state.preferences.proposals.find((p) => p.id === proposalId);
    if (!proposal) throw new Error("偏好更新提议不存在");
    if (proposal.status !== "pending") throw new Error("该提议已处理");

    const now = nowIso();
    let activeProfile = state.preferences.current;
    if (payload.action === "reject") {
      proposal.status = "rejected";
      proposal.resolved_at = now;
    } else {
      const targetProfile =
        payload.action === "edit" && payload.editedProfile
          ? payload.editedProfile
          : proposal.proposed;
      const nextVersion = state.preferences.current.version + 1;
      activeProfile = {
        version: nextVersion,
        profile: clone(targetProfile),
        updated_at: now,
      };
      state.preferences.current = activeProfile;
      state.preferences.history = [
        activeProfile,
        ...state.preferences.history,
      ].slice(0, 20);
      proposal.status = payload.action === "edit" ? "edited" : "accepted";
      proposal.resolved_profile_version = nextVersion;
      proposal.resolved_at = now;
    }
    await this.writePersisted(state);
    return {
      proposal: clone(proposal),
      profile: clone(activeProfile),
    };
  }
}

export const browserLocalWorkbench = new LocalWorkbenchStore();
