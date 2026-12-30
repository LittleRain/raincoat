export type DetectedLanguage = "zh" | "en" | "ja" | "mixed" | "unknown";

export interface LanguageDetectionResult {
  lang: DetectedLanguage;
  hanCount: number;
  kanaCount: number;
  latinCount: number;
  latinWordCount: number;
  enStopwordCount: number;
  zhStopwordCount: number;
  /** Weighted CJK (Han + Kana) share in [0, 1]. */
  cjkRatio: number;
  /** Weighted Latin share in [0, 1]. */
  latinRatio: number;
  /** Kana share within CJK characters in [0, 1]. */
  kanaRatio: number;
}

const ENGLISH_STOPWORDS = new Set([
  "the",
  "be",
  "to",
  "of",
  "and",
  "a",
  "in",
  "that",
  "have",
  "it",
  "for",
  "not",
  "on",
  "with",
  "he",
  "as",
  "you",
  "do",
  "at",
  "this",
  "but",
  "his",
  "by",
  "from",
  "they",
  "we",
  "say",
  "her",
  "she",
  "or",
  "an",
  "will",
  "my",
  "one",
  "all",
  "would",
  "there",
  "their",
  "what",
  "so",
  "up",
  "out",
  "if",
  "about",
  "who",
  "get",
  "which",
  "go",
  "me",
  "when",
  "make",
  "can",
  "like",
  "time",
  "no",
  "just",
  "know",
  "take",
  "into",
  "your",
  "some",
  "could",
  "them",
  "see",
  "other",
  "than",
  "then",
  "now",
  "only",
  "come",
  "its",
  "over",
  "also",
  "after",
  "use",
  "how",
  "our",
  "work",
  "way",
  "even",
  "new",
  "want",
  "because",
  "any",
  "these",
  "most",
  "is",
  "are",
  "was",
  "were",
  "been",
  "has",
  "had",
  "does",
  "did",
  "should",
  "must",
  "may",
  "might",
  "while",
  "where",
  "through",
  "between",
  "without",
  "under",
  "again",
  "here",
  "why",
  "each",
  "both",
  "more",
  "very",
  "using",
  "such",
  "being",
]);

const CHINESE_FUNCTION_CHARS = new Set([
  "的",
  "了",
  "在",
  "是",
  "我",
  "有",
  "和",
  "就",
  "不",
  "人",
  "都",
  "一",
  "个",
  "上",
  "也",
  "很",
  "到",
  "说",
  "要",
  "去",
  "你",
  "会",
  "着",
  "没",
  "看",
  "好",
  "自",
  "这",
  "那",
  "为",
  "之",
  "与",
  "及",
  "等",
  "把",
  "被",
  "从",
  "向",
  "对",
  "于",
  "而",
  "但",
  "却",
  "或",
  "如",
  "若",
  "因",
  "所",
  "以",
  "可",
  "能",
  "应",
  "该",
  "将",
  "已",
  "经",
  "过",
  "吗",
  "呢",
  "吧",
  "啊",
]);

/**
 * Strips non-prose noise (code fences, inline code, URLs, HTML tags) before script counting.
 */
function stripNoiseForLangDetect(input: string): string {
  return input
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/`[^`\n]+`/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, " $1 ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, " $1 ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/<[^>]+>/g, " ");
}

/**
 * Lightweight offline language detection using Unicode script ratios + stopword heuristics.
 */
export function detectLanguageDetail(text: string): LanguageDetectionResult {
  const cleaned = stripNoiseForLangDetect(String(text ?? ""));

  const hanMatches = cleaned.match(/[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF]/g) ?? [];
  const kanaMatches =
    cleaned.match(/[\u3040-\u309F\u30A0-\u30FF\u31F0-\u31FF\uFF66-\uFF9F]/g) ?? [];
  const latinMatches = cleaned.match(/[A-Za-z\u00C0-\u024F]/g) ?? [];
  const latinWords = cleaned.match(/[A-Za-z\u00C0-\u024F]{2,}/g) ?? [];

  const hanCount = hanMatches.length;
  const kanaCount = kanaMatches.length;
  const latinCount = latinMatches.length;
  const latinWordCount = latinWords.length;

  let enStopwordCount = 0;
  for (const w of latinWords) {
    if (ENGLISH_STOPWORDS.has(w.toLowerCase())) {
      enStopwordCount += 1;
    }
  }

  let zhStopwordCount = 0;
  for (const ch of hanMatches) {
    if (CHINESE_FUNCTION_CHARS.has(ch)) {
      zhStopwordCount += 1;
    }
  }

  // Weight each CJK/Kana char at 2.5 Latin letters so Chinese tech prose with English terms is balanced.
  const cjkTotal = hanCount + kanaCount;
  const cjkUnits = cjkTotal * 2.5;
  const latinUnits = latinCount;
  const totalUnits = cjkUnits + latinUnits;

  const cjkRatio = totalUnits > 0 ? cjkUnits / totalUnits : 0;
  const latinRatio = totalUnits > 0 ? latinUnits / totalUnits : 0;
  const kanaRatio = cjkTotal > 0 ? kanaCount / cjkTotal : 0;

  let lang: DetectedLanguage = "unknown";

  if (cjkTotal < 2 && latinCount < 4) {
    lang = "unknown";
  } else if (
    kanaCount >= 2 &&
    (kanaRatio >= 0.1 || (kanaCount >= 4 && kanaRatio >= 0.05))
  ) {
    if (latinRatio >= 0.45 && enStopwordCount >= 3) {
      lang = "mixed";
    } else {
      lang = "ja";
    }
  } else if (cjkTotal === 0) {
    lang = latinWordCount >= 2 || latinCount >= 6 ? "en" : "unknown";
  } else if (latinCount === 0) {
    lang = hanCount >= 2 ? "zh" : "unknown";
  } else {
    const hasSubstantialEnglish =
      (enStopwordCount >= 2 && latinWordCount >= 5 && latinRatio >= 0.12) ||
      (latinWordCount >= 8 && latinRatio >= 0.25);
    const hasSubstantialChinese =
      hanCount >= 6 &&
      cjkRatio >= 0.08 &&
      (zhStopwordCount >= 1 || hanCount >= 8);

    if (hasSubstantialEnglish && hasSubstantialChinese) {
      lang = "mixed";
    } else if (cjkRatio >= latinRatio) {
      lang = "zh";
    } else if (latinWordCount >= 2 || latinCount >= 6) {
      lang = "en";
    } else {
      lang = "unknown";
    }
  }

  return {
    lang,
    hanCount,
    kanaCount,
    latinCount,
    latinWordCount,
    enStopwordCount,
    zhStopwordCount,
    cjkRatio,
    latinRatio,
    kanaRatio,
  };
}

export function detectLanguage(text: string): DetectedLanguage {
  return detectLanguageDetail(text).lang;
}

function normalizeTargetLang(targetLang: string): string {
  const lower = targetLang.trim().toLowerCase();
  if (!lower || lower.startsWith("zh")) return "zh";
  return lower.split(/[-_]/)[0] || "zh";
}

/**
 * Decides whether content should automatically enter the pre-translation queue.
 * For targetLang = 'zh', 'en' and 'ja' always qualify; 'mixed' qualifies when foreign prose ratio is high.
 */
export function shouldAutoTranslate(
  lang: DetectedLanguage | LanguageDetectionResult,
  targetLang = "zh",
  sourceText?: string,
): boolean {
  const target = normalizeTargetLang(targetLang);
  const detail =
    typeof lang === "string"
      ? sourceText
        ? detectLanguageDetail(sourceText)
        : null
      : lang;
  const detected: DetectedLanguage = typeof lang === "string" ? lang : lang.lang;

  if (detected === "unknown") return false;
  if (detected === target) return false;

  if (target === "zh") {
    if (detected === "en" || detected === "ja") return true;
    if (detected === "mixed") {
      if (!detail) return false;
      return (
        detail.latinRatio >= 0.45 ||
        (detail.latinRatio >= 0.35 && detail.enStopwordCount >= 3) ||
        detail.kanaRatio >= 0.25
      );
    }
    return false;
  }

  if (detected === "mixed") {
    if (!detail) return false;
    return target === "en" ? detail.cjkRatio >= 0.45 : detail.latinRatio >= 0.45;
  }

  return true;
}
