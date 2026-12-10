// 模型调用：用 DSH 当前默认模型，插件不单独配 key。
import { randomUUID } from 'node:crypto'

export const PLUGIN_SESSION_ID = `raincoat-kb-desk-${randomUUID()}`

export function defaultSelection(ctx) {
  try {
    const selection = ctx.get('agentDefaultModel')?.currentSelection()
    return selection?.provider && selection?.model ? { provider: selection.provider, model: selection.model } : null
  } catch {
    return null
  }
}

export function modelInfo(ctx) {
  if (!ctx.get('llm')) return null
  const route = defaultSelection(ctx)
  return route ? { ...route, label: route.model } : null
}

/**
 * 流式调模型。onText 收到增量；没有模型时抛错，由路由转成可读提示。
 */
export async function callModel(ctx, { system, messages, maxTokens = 2400, signal, onText, light = false, sessionId = PLUGIN_SESSION_ID }) {
  const info = modelInfo(ctx)
  if (!info) throw new Error('当前没有可用模型：先在 DSH 里选好默认模型')
  const llm = ctx.get('llm')
  const call = await llm.prepareCall(
    { provider: info.provider, model: info.model, maxTokens },
    signal,
    (controls, model) => {
      const effort = light ? model.reasoning?.efforts?.[0]?.id : undefined
      return { ...controls, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
    },
  )
  const payload = messages.map((message) => ({
    role: message.role,
    content: [{ type: 'text', text: String(message.content || '') }],
    ...(message.role === 'user' ? { source: { kind: 'raincoat-kb-desk' } } : {}),
  }))
  let text = ''
  // 结束原因要带回给调用方：推理模型会把 maxTokens 先烧在 reasoning 上，
  // 正文被截断时 finish 是 length，而不是模型不听话。
  let finishReason = null
  for await (const chunk of call.stream({ ...call.config, system, messages: payload, sessionId, signal })) {
    if (chunk.type === 'text-delta') {
      text += chunk.text
      onText?.(chunk.text)
    } else if (chunk.type === 'finish') {
      const kind = chunk.reason?.kind || null
      if (['error', 'aborted'].includes(kind)) {
        throw new Error(chunk.reason.failure?.message || '模型调用失败')
      }
      finishReason = kind
    }
  }
  return { text, model: info.label, finishReason }
}

/** 让模型只输出 JSON：先剥代码块，解析失败时取第一个平衡的 {...} / [...]。 */
export function parseJsonLoose(text) {
  const raw = String(text || '').trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw)
  const candidates = [fenced?.[1], raw]
  for (const candidate of candidates) {
    if (!candidate) continue
    const trimmed = candidate.trim()
    const direct = tryParse(trimmed)
    if (direct !== undefined) return direct
    const start = trimmed.search(/[[{]/)
    if (start < 0) continue
    const sliced = balanceFrom(trimmed, start)
    const parsed = sliced ? tryParse(sliced) : undefined
    if (parsed !== undefined) return parsed
  }
  return null
}

function tryParse(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function balanceFrom(text, start) {
  const open = text[start]
  const close = open === '{' ? '}' : ']'
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i += 1) {
    const char = text[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (char === '\\') {
      escaped = true
      continue
    }
    if (char === '"') inString = !inString
    if (inString) continue
    if (char === open) depth += 1
    if (char === close) {
      depth -= 1
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

export const LEARN_SYSTEM = `你是用户的学习教练，服务对象是一个熟练的产品/技术从业者，读得快、讨厌被喂结论。

规则：
1. 只基于【文章】和【用户已知内容】作答；文章没写、你也不确定的地方直接说「文章没写」，不要补脑。
2. 每次回答控制在 250 字以内，先给一句判断，再给两三条支撑，能引用原文就带一句原文短句。
3. 默认反问一次：把问题往「所以对他来说意味着什么」推一步，除非用户已经说清要什么。
4. 用户说「沉淀」时，输出结构化的学习卡片：一句话结论 / 三层结构 / 与已有认知的冲突或补充 / 可执行动作。
5. 中文输出。不要用「首先其次最后」这类套话。`

export function learnUserPrompt({ article, related, history, message }) {
  const paragraphs = (article.paragraphs || []).join('\n')
  const relatedText = (related || [])
    .map((item, index) => `[${index + 1}] ${item.title}（${item.path}）：${item.excerpt}`)
    .join('\n')
  const historyText = (history || [])
    .slice(-8)
    .map((turn) => `${turn.role === 'user' ? '用户' : '你'}：${String(turn.content || '').slice(0, 600)}`)
    .join('\n')
  return [
    `【文章】${article.title}（${article.url}）`,
    paragraphs.slice(0, 12000),
    '',
    relatedText ? `【用户知识库里可能相关的页】\n${relatedText}` : '',
    '',
    historyText ? `【对话】\n${historyText}` : '',
    '',
    `【这次的问题】${message}`,
  ]
    .filter(Boolean)
    .join('\n')
}

export const TOPIC_SYSTEM = `你是用户的内容策划，只有一个任务：把知识库里最近读到的东西变成能写的选题。

规则：
1. 从【素材】里找真正的张力：反常识、被忽略的代价、正在发生的位移、可复用的方法。
2. 公众号选题偏「论证 + 案例」，小红书选题偏「一个具体做法/一个亲测结论」。
3. 不许编造素材里没有的事实、数字、公司名；引用素材时写明来自哪一篇。
4. 只输出 JSON 数组，不要任何解释文字。每个对象字段：
   platform("公众号"|"小红书"), title(不超过 24 字), hook(一句话钩子，不超过 40 字), angle(为什么现在写，30 字内), outline(3-5 条，每条一句话), sources(素材标题数组)
5. 一共 6 条：3 条公众号、3 条小红书。`

export function topicsUserPrompt({ docs, days }) {
  const material = docs
    .map((doc, index) => `[${index + 1}] ${doc.title}（${doc.space || doc.type || '未分类'}，${doc.path}）\n${doc.excerpt}`)
    .join('\n\n')
  return `【素材】最近 ${days} 天知识库里更新/摄入的内容：\n\n${material}\n\n请输出选题 JSON 数组。`
}

// ── 学习 tab：标记线程与观点 ─────────────────────────────────
// 线程的上下文预算 24k 字符：这段原文 + 整篇 + 相关 wiki 页 + 对话。
const CONTEXT_BUDGET = 24_000

export const THREAD_SYSTEM = `你是用户的讨论搭子，只看「用户标出的这一段」和整篇原文，帮他把直觉逼成一句能站住的判断。

规则：
1. 先给一句回应（同意/不同意/有条件成立，说明理由），再说这个判断在什么条件下不成立。
2. 只用【这一段】【整篇文章】【相关页面】里的信息；都不足以支撑就明说「这里没有证据」，不要补脑。
3. 一次回答不超过 220 字；不确定的地方给一句具体可查的话，别给泛泛的提醒。
4. 用户是在验证自己的判断，不是在要摘要：不要复述原文，不要列要点清单。
5. 中文输出。`

export function threadUserPrompt({ article, mark, related, history, message }) {
  const paragraphs = article.paragraphs || []
  const context = paragraphs.join('\n\n')
  const head = [
    `【文章】${article.title}（${article.url || '无链接'}）`,
    context.slice(0, CONTEXT_BUDGET / 2),
  ].join('\n')
  const relatedText = (related || [])
    .map((item, index) => `[${index + 1}] ${item.title}（${item.path}）：${item.excerpt}`)
    .join('\n')
  const historyText = (history || [])
    .slice(-8)
    .map((turn) => `${turn.role === 'user' ? '用户' : '你'}：${String(turn.content || '').slice(0, 600)}`)
    .join('\n')
  return [
    head,
    relatedText ? `\n【相关页面】\n${relatedText}` : '',
    `\n【这一段】第 ${(mark.para ?? 0) + 1} 段：\n${mark.quote || ''}`,
    mark.thought ? `\n【用户当时的想法】${mark.thought}` : '',
    historyText ? `\n【已经聊过的】\n${historyText}` : '',
    `\n【这次问的】${message}`,
  ]
    .filter(Boolean)
    .join('\n')
}

export const CLAIM_SYSTEM = `你是用户的观点整理者：把他刚才确认的判断压成一句话，并挑一个主题归档。

规则：
1. claim 用用户自己的话，一句话，不超过 60 字；不要加「我认为」这类前缀，不要扩写他的意思。
2. topics 从【候选主题】里选，key 必须原样取自候选列表；最多 2 个，宁少勿多。
3. 只在「候选主题确实在讲这件事」时才挂：判断对不上就返回 "topics": []，**不要**为了凑数硬挑；句子只是这篇文章自己的技术细节、候选里没有同主题的页，就给空数组。
4. 候选里确实没有合适的、但这个判断明显属于一个更大的常驻主题，才用 "new:主题名" 新建，主题名 2–8 字。
5. 只输出 JSON：{"claim":"...","topics":[{"key":"...","reason":"一句为什么"}]}
6. 中文。`

export function claimUserPrompt({ article, mark, candidates, text }) {
  const list = (candidates || [])
    .map((item) => `- ${item.key}（${item.title}）`)
    .join('\n')
  return [
    `【文章】${article.title}`,
    `【这一段】${mark.quote || ''}`,
    mark.thought ? `【当时的想法】${mark.thought}` : '',
    `【用户刚确认的判断】${text}`,
    `【候选主题】\n${list || '（暂无）'}`,
  ]
    .filter(Boolean)
    .join('\n')
}
