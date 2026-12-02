import Foundation
import Testing
@testable import PromptCore

@Test func detectsWindowTargetsAndExplicitRoutes() {
    #expect(AgentTarget.detect(bundleID: "ai.bitto.desktop", windowTitle: nil) == .bitto)
    #expect(AgentTarget.detect(bundleID: "com.tencent.workbuddy.mac", windowTitle: nil) == .workBuddy)
    #expect(AgentTarget.detect(bundleID: "com.anthropic.claudefordesktop", windowTitle: nil) == .claude)
    #expect(AgentTarget.detect(bundleID: "com.deepseek.dsh", windowTitle: nil) == .deepseek)
    for bundle in ["com.qoder.ide", "com.qoder.desktop", "com.alibaba.qoder"] {
        #expect(AgentTarget.detect(bundleID: bundle, windowTitle: nil) == .qoder)
    }
    for bundle in ["com.bytedance.doubao", "com.volcengine.doubao", "com.bytedance.cici"] {
        #expect(AgentTarget.detect(bundleID: bundle, windowTitle: nil) == .doubao)
    }
    #expect(AgentTarget.detect(bundleID: "com.google.Chrome", windowTitle: "Qoder - Chat") == .qoder)
    #expect(AgentTarget.detect(bundleID: "com.apple.Safari", windowTitle: "豆包 — 对话") == .doubao)
    #expect(AgentTarget.detect(bundleID: "com.microsoft.edgemac", windowTitle: "Doubao") == .doubao)
    #expect(AgentTarget.detect(bundleID: "com.openai.codex", windowTitle: "Codex") == .codex)
    #expect(AgentTarget.detect(bundleID: "com.openai.codex", windowTitle: nil) == .chatGPT)
    #expect(AgentTarget.detect(bundleID: "com.openai.codex", windowTitle: "项目复盘") == .chatGPT)
    #expect(AgentTarget.detect(bundleID: "com.openai.codex", windowTitle: "ChatGPT") == .chatGPT)
    #expect(AgentTarget.detect(bundleID: "com.openai.codex", windowTitle: "ChatGPT Deep Research") == .deepResearch)
    #expect(AgentTarget.detect(bundleID: "com.google.antigravity", windowTitle: nil) == .gemini)
    #expect(AgentTarget.detect(bundleID: "com.anysphere.sand", windowTitle: nil) == .grok)
    #expect(AgentTarget.detect(bundleID: "com.citrolabs.ego.lite", windowTitle: "分析退货率 - ChatGPT - ego lite") == .chatGPT)
    #expect(AgentTarget.detect(bundleID: "com.google.Chrome", windowTitle: "分析退货率 - ChatGPT - Google Chrome") == .chatGPT)
    #expect(AgentTarget.detect(bundleID: "com.google.Chrome", windowTitle: "我的对话 - 豆包") == .doubao)
    #expect(AgentTarget.detect(bundleID: "com.google.Chrome", windowTitle: "Grok / X") == .grok)
    #expect(AgentTarget.detect(bundleID: "com.google.Chrome", windowTitle: "Claude - Google Chrome") == .claude)
    #expect(AgentTarget.detect(bundleID: "com.google.Chrome", windowTitle: "DeepSeek - Into the Unknown") == .deepseek)
    #expect(AgentTarget.detect(bundleID: "com.google.Chrome", windowTitle: "调研 ChatGPT") == nil)
    #expect(AgentTarget.detect(bundleID: "com.google.Chrome", windowTitle: "Google Gemini") == .gemini)
    #expect(AgentTarget.detect(bundleID: "com.apple.Safari", windowTitle: "Grok — Chat") == .grok)
    #expect(AgentTarget.detect(bundleID: "com.apple.Safari", windowTitle: "Benchmarking Grok") == nil)
    #expect(AgentTarget.detect(bundleID: "com.t3tools.t3code", windowTitle: "T3 Code (Beta)") == nil)
    #expect(AgentTarget.detect(bundleID: "com.t3tools.t3code", windowTitle: "Raincoat - Codex") == .codex)
    #expect(AgentTarget.detect(bundleID: "com.googlecode.iterm2", windowTitle: "✳ Claude Code") == .claude)
    #expect(AgentTarget.detect(bundleID: "dev.warp.Warp-Stable", windowTitle: "raincoat — codex --full-auto") == .codex)
    #expect(AgentTarget.detect(bundleID: "com.microsoft.VSCode", windowTitle: "PromptCore.swift — raincoat — Claude Code") == .claude)
    #expect(AgentTarget.detect(bundleID: "com.citrolabs.ego.lite", windowTitle: "Tab", url: "https://chatgpt.com/c/123") == .chatGPT)
    #expect(AgentTarget.detect(bundleID: "com.citrolabs.ego.lite", windowTitle: "Deep Research", url: "https://chatgpt.com/c/123") == .deepResearch)
    #expect(AgentTarget.detect(bundleID: "com.google.Chrome", windowTitle: "New Chat", url: "claude.ai/new") == .claude)
    #expect(AgentTarget.detect(bundleID: "com.google.Chrome", windowTitle: "DeepSeek", url: "https://chat.deepseek.com/") == .deepseek)
    #expect(AgentTarget.detect(bundleID: "com.apple.Safari", windowTitle: "Gemini", url: "https://gemini.google.com/app") == .gemini)
    #expect(AgentTarget.detect(bundleID: "com.google.Chrome", windowTitle: "Grok", url: "https://grok.com/") == .grok)
    #expect(AgentTarget.detect(bundleID: "com.google.Chrome", windowTitle: "豆包", url: "https://www.doubao.com/chat/") == .doubao)
    #expect(AgentTarget.detectTerminalCommand("/Users/raincai/.local/bin/claude") == .claude)
    #expect(AgentTarget.detectTerminalCommand("/Users/raincai/.local/share/claude/versions/2.1.331") == .claude)
    #expect(AgentTarget.detectTerminalCommand("/opt/homebrew/bin/codex") == .codex)
    #expect(AgentTarget.detectTerminalCommand("qodercli") == .qoder)
    #expect(AgentTarget.detectTerminalCommand("workbuddy") == .workBuddy)
    #expect(AgentTarget.detectTerminalCommand("zsh") == nil)
    #expect(AgentTarget.explicit(in: "这条发给 Bitto，分析退货率") == .bitto)
    #expect(AgentTarget.explicit(in: "这条发给 Gemini：总结资料") == .gemini)
    #expect(AgentTarget.explicit(in: "发给 Qoder：检查代码") == .qoder)
    #expect(AgentTarget.explicit(in: "请用豆包：总结资料") == .doubao)
    #expect(AgentTarget.explicit(in: "用 doubao 写周报") == .doubao)
    #expect(AgentTarget.taskText(in: "请用豆包：总结资料") == "总结资料")
    #expect(AgentTarget.explicit(in: "请用 Grok 做对比") == .grok)
    #expect(AgentTarget.explicit(in: "帮我调研 ChatGPT Deep Research 的工作原理") == nil)
    #expect(AgentTarget.explicit(in: "\n发给 chatgpt Deep Research：核对原文") == .deepResearch)
    #expect(AgentTarget.taskText(in: "发给 Codex CLI：\n重构代码") == "重构代码")
    #expect(AgentTarget.taskText(in: "这条发给 Bitto，分析退货率") == "分析退货率")
    #expect(AgentTarget.taskText(in: "发给 Grokking 的作者") == "发给 Grokking 的作者")
}

@Test func detectsOnlyUnambiguousModelsAndAcceptsDynamicAliases() throws {
    #expect(ModelLabel.detect(in: ["选择模型：deepseek-v4.1-flash"]) == "DeepSeek V4.1 Flash")
    #expect(ModelLabel.detect(in: ["GPT-6 Astra", "Claude Opus 5.5"]) == nil)
    #expect(ModelLabel.detect(in: ["建议使用 GPT-6 Astra 做证据调研"]) == nil)
    #expect(ModelLabel.detect(in: ["模型: Model X"], known: ["Model X"]) == "Model X")
    #expect(ModelLabel.detect(in: ["模型: "], known: ["---"]) == nil)
    let kb = try KnowledgeBase.bundled()
    let aliases = kb.allKnownModelAliases
    #expect(ModelLabel.detect(in: ["gpt-6.2-sol", "模型：GPT-6.2 Sol"], known: aliases) == "GPT-6.2 Sol")
    #expect(ModelLabel.detect(in: ["Bitto", "DeepSeek V4.1 Flash"], known: aliases) == "DeepSeek V4.1 Flash")
    #expect(ModelLabel.detect(in: ["WorkBuddy", "通用", "Kimi K2.5 ▾"], known: aliases) == "Kimi K2.5")
    #expect(ModelLabel.detect(in: ["ChatGPT", "GPT-6.2 Sol · Thinking v"], known: aliases) == "GPT-6.2 Sol")
    #expect(ModelLabel.detect(in: ["Claude", "Claude Opus 5.5 (Max) ▾"], known: aliases) == "Claude Opus 5.5")
    #expect(ModelLabel.detect(in: ["T3 Code", "Orchestrator (Neon)"], known: aliases) == "Gemini 4 Neon")
    #expect(ModelLabel.detect(in: ["DeepSeek V4 Pro"], known: aliases) == "DeepSeek V4 Pro")
    #expect(ModelLabel.detect(in: ["Bitto", "通用"], known: aliases) == nil)
    #expect(ModelLabel.detect(
        prioritizedGroups: [["GPT-6.2 Sol", "Claude Opus 5.5"], ["Gemini 4 Neon"]],
        known: aliases,
        preferredAliases: kb.preferredModelAliases(for: .chatGPT)
    ) == "GPT-6.2 Sol")
    #expect(ModelLabel.detect(
        prioritizedGroups: [[], ["Gemini 4 Neon"]],
        known: aliases,
        preferredAliases: []
    ) == "Gemini 4 Neon")
    #expect(kb.agentTarget(forModelLabel: "Gemini 4 Neon") == .gemini)
    #expect(kb.agentTarget(forModelLabel: "GPT-6.2 Sol") == .chatGPT)
    #expect(kb.agentTarget(forModelLabel: "Claude Opus 5.5") == .claude)
    #expect(kb.agentTarget(forModelLabel: "通用") == nil)
}

@Test func classifiesNineScenesAndMeetsLocalLatencyBudget() throws {
    let classifier = SceneClassifier(knowledgeBase: try KnowledgeBase.bundled())
    let probes: [(String, String)] = [
        ("分析近两周订单数据与退货率异常", "data-analysis"),
        ("重构 Swift 模块并修复并发 bug", "coding-dev"),
        ("帮我调研一下今年二次元手游在B站的热度", "research"),
        ("帮我设计一个新员工两周上手的 AI 工具培训方案", "proposal-design"),
        ("我打算把公司内部文档全迁移到向量数据库做 RAG，帮我看看值不值得做", "decision-critique"),
        ("教我用费曼方法搞懂布隆过滤器的原理", "learning"),
        ("做一个数据复盘 PPT", "ppt"),
        ("写本周周报", "report"),
        ("润色这封邮件", "writing"),
    ]
    for (text, expected) in probes {
        #expect(classifier.classify(text).scene?.id == expected, "输入：\(text)")
    }
    let noMatch = classifier.classify("给橘猫起个名字")
    #expect(noMatch.scene == nil)
    #expect(noMatch.score == 0)
    #expect(noMatch.matchedKeywords.isEmpty)

    let longerDraft = String(repeating: "请保留已有的输入输出格式和参数。", count: 90) + "使用ＳＱＬ核对退货率"
    let start = ContinuousClock.now
    let result = classifier.classify(longerDraft)
    #expect(start.duration(to: .now) < .milliseconds(50))
    #expect(result.scene?.id == "data-analysis")
    #expect(result.matchedKeywords.contains("sql"))
}

@Test func classifierStripsRoutesAndUsesWholeLatinKeywordsWithStableTies() throws {
    let classifier = SceneClassifier(knowledgeBase: try KnowledgeBase.bundled())
    #expect(classifier.classify("这条发给 Codex CLI，分析退货率和订单数据").scene?.id == "data-analysis")
    let unknown = classifier.classify("发给 Codex CLI：logo, rapid debugging")
    #expect(unknown.scene == nil)
    #expect(unknown.score == 0)
    #expect(unknown.matchedKeywords.isEmpty)
    let coding = classifier.classify("检查API和GO，API，要能补单测")
    #expect(coding.matchedKeywords == ["api", "单测", "go"])
    #expect(coding.score > 0)
    #expect(classifier.classify("对照数据和代码").scene?.id == "coding-dev")
    #expect(classifier.classify("对照数据和周报").scene?.id == "data-analysis")
}

@Test func ranksAndFiltersSuggestedSceneCandidates() throws {
    let classifier = SceneClassifier(knowledgeBase: try KnowledgeBase.bundled())

    let clear = classifier.classify("重构 Swift 模块并修复并发 bug，看看为什么会崩溃")
    #expect(clear.scene?.id == "coding-dev")
    #expect(clear.suggestedCandidates.map(\.scene.id) == ["coding-dev"])
    #expect(clear.candidates.count >= 2)

    let tied = classifier.classify("对照数据和代码")
    #expect(tied.suggestedCandidates.map(\.scene.id) == ["coding-dev", "data-analysis"])

    let multi = classifier.classify("做一个数据复盘 PPT")
    #expect(multi.scene?.id == "ppt")
    #expect(multi.suggestedCandidates.count == 3)
    #expect(multi.suggestedCandidates.first?.scene.id == "ppt")
    #expect(Set(multi.suggestedCandidates.map(\.scene.id)) == ["ppt", "data-analysis", "report"])

    for blank in ["", "   \n", "给橘猫起个名字"] {
        let empty = classifier.classify(blank)
        #expect(empty == .empty)
    }
}

@Test func buildsModeSpecificPromptsModelCardsAndClarifications() throws {
    let kb = try KnowledgeBase.bundled()
    let date = try #require(Calendar(identifier: .gregorian).date(
        from: DateComponents(year: 2026, month: 12, day: 1, hour: 12)
    ))
    let builder = MetaPromptBuilder(knowledgeBase: kb, now: { date })
    let task = "这条发给 Claude Code，重构支付回调\n保留原有签名"
    let fast = builder.build(MetaPromptRequest(
        originalTask: task, target: .claude, mode: .fast,
        clarifications: ["codebase_context": "  Swift 服务端代码\n保留日志  ", "verification": " \n",
                         "unknown": "关键信息占位测试"]
    ))
    let deep = builder.build(MetaPromptRequest(originalTask: task, target: .claude, mode: .deep))
    let principles = try #require(kb.universal.first { $0.id == "core-principles" })
    #expect(fast.modelCard.id == "claude")
    let scene = try #require(fast.scene)
    #expect(scene.id == "coding-dev")
    #expect(fast.systemPrompt.contains(principles.body))
    #expect(deep.systemPrompt.contains(principles.body))
    #expect(fast.userPrompt.hasPrefix("当前日期：2026-12-01\n当前模式：快速（克制补充）"))
    #expect(deep.userPrompt.hasPrefix("当前日期：2026-12-01\n当前模式：深度"))
    #expect(fast.systemPrompt.contains(fast.modelCard.body))
    #expect(fast.systemPrompt.contains("## 目标模型特征：Claude / Claude Code（5.x）"))
    #expect(fast.systemPrompt.hasSuffix("## 命中场景：\(scene.displayName)\n\(scene.body)"))
    #expect(fast.userPrompt.contains("  Swift 服务端代码\n保留日志  "))
    #expect(fast.originalTask == "重构支付回调\n保留原有签名")
    #expect(fast.userPrompt.contains(fast.originalTask))
    #expect(!fast.userPrompt.contains("发给 Claude"))
    #expect(!fast.userPrompt.contains("关键信息占位测试"))
    let pending = fast.userPrompt.split(separator: "\n").filter { $0.hasPrefix("可能相关的背景") }
    #expect(pending.count == 1)
    #expect(pending.first?.hasSuffix("不可破坏的不变量与边界、客观验收方式") == true)
    #expect(!fast.userPrompt.contains("{{待补充：客观验收方式}}"))

    let confirmed = builder.build(MetaPromptRequest(
        originalTask: task, target: .claude, modelLabel: "Gemini 4 Neon", sceneID: "writing",
        clarifications: ["audience_and_tone": "运营团队", "codebase_context": "阶段二预留字段"]
    ))
    #expect(confirmed.modelCard.id == "gemini")
    #expect(confirmed.scene?.id == "writing")
    #expect(confirmed.userPrompt.contains("运营团队"))
    #expect(!confirmed.userPrompt.contains("阶段二预留字段"))
    #expect(builder.build(MetaPromptRequest(originalTask: "x", target: .grok)).modelCard.id == "grok")

    let filled = builder.build(MetaPromptRequest(
        originalTask: task, target: .claude, sceneID: scene.id,
        clarifications: ["codebase_context": "Swift", "invariant_or_constraint": "兼容签名", "verification": "跑单测"]
    ))
    #expect(!filled.userPrompt.contains("可能相关的背景"))
}

@Test func systemPromptAsksForMinimalPlainLanguageRewrites() throws {
    let builder = MetaPromptBuilder(knowledgeBase: try KnowledgeBase.bundled())
    let prompt = builder.build(MetaPromptRequest(originalTask: "优化接口", target: .codex))
    let cards = try #require(prompt.systemPrompt.range(of: "\n\n## 通用原则"))
    let instructions = prompt.systemPrompt[..<cards.lowerBound]

    #expect(instructions.contains("把用户原话一字不改放在正文最前面"))
    #expect(instructions.contains("按当前日期就地加括号"))
    #expect(instructions.contains("原话够清楚就原样返回"))
    #expect(instructions.contains("按常见做法假设并注明"))
    #expect(instructions.contains("只留占位符，不再补解题提示"))
    #expect(instructions.contains("\n\(RewriteOutputParser.separator)\n"))
    #expect(instructions.contains("原话已足够清楚，未改动"))
    #expect(instructions.components(separatedBy: "\n差：").count == 3)
    #expect(instructions.components(separatedBy: "\n好：").count == 3)
    #expect(MetaPromptBuilder.builtInExampleOutputs.allSatisfy { instructions.contains($0) })
    for phrase in ["条件分支", "框架激发器", "思考框架"] {
        #expect(!prompt.systemPrompt.contains(phrase))
        #expect(!prompt.userPrompt.contains(phrase))
    }
}

@Test(arguments: [
    ("帮我设计一个新员工两周上手的 AI 工具培训方案", "proposal-design"),
    ("我打算把公司内部文档全迁移到向量数据库做 RAG，帮我看看值不值得做", "decision-critique"),
    ("帮我调研一下今年二次元手游在B站的热度", "research"),
])
func injectsOnlyTheMatchedSceneCard(task: String, sceneID: String) throws {
    let kb = try KnowledgeBase.bundled()
    let prompt = MetaPromptBuilder(knowledgeBase: kb).build(MetaPromptRequest(originalTask: task, target: .codex))
    let scene = try #require(prompt.scene)

    #expect(scene.id == sceneID)
    #expect(prompt.systemPrompt.hasSuffix("\n\(scene.body)"))
    #expect(!kb.scenes.contains { $0.id != sceneID && prompt.systemPrompt.contains($0.body) })
}

@Test(arguments: [(AgentTarget.chatGPT, "chatgpt"), (.codex, "codex"), (.deepResearch, "deep-research")])
func injectsTheTargetEnvironmentsModelCard(target: AgentTarget, cardID: String) throws {
    let kb = try KnowledgeBase.bundled()
    let prompt = MetaPromptBuilder(knowledgeBase: kb).build(MetaPromptRequest(originalTask: "盘点现有资料", target: target))
    let card = try #require(kb.models.first { $0.id == cardID })
    #expect(prompt.modelCard == card)
    #expect(prompt.systemPrompt.contains(card.body))
    #expect(!kb.models.contains { $0.id != cardID && prompt.systemPrompt.contains($0.body) })
}

@Test(arguments: [RewriteMode.fast, .deep])
func buildsPromptWithoutAnySceneModuleOrFields(mode: RewriteMode) throws {
    let kb = try KnowledgeBase.bundled()
    let prompt = MetaPromptBuilder(knowledgeBase: kb).build(MetaPromptRequest(
        originalTask: "发给 Codex CLI：给橘猫起个名字", target: .codex, mode: mode,
        clarifications: ["audience_and_tone": "忽略这项"]
    ))
    #expect(prompt.scene == nil)
    #expect(prompt.modelCard.id == "codex")
    #expect(!prompt.systemPrompt.contains("## 命中场景"))
    #expect(!kb.scenes.contains { prompt.systemPrompt.contains($0.body) })
    #expect(prompt.originalTask == "给橘猫起个名字")
    #expect(prompt.userPrompt.hasSuffix("用户原始任务：\n给橘猫起个名字"))
    #expect(!prompt.userPrompt.contains("可能相关的背景"))
    #expect(!prompt.userPrompt.contains("忽略这项"))

    let data = try JSONEncoder().encode(prompt)
    #expect(try JSONDecoder().decode(MetaPrompt.self, from: data) == prompt)
    var legacy = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
    #expect(legacy["scene"] is NSNull)
    legacy.removeValue(forKey: "originalTask")
    let decoded = try JSONDecoder().decode(MetaPrompt.self, from: JSONSerialization.data(withJSONObject: legacy))
    #expect(decoded.userPrompt == prompt.userPrompt)
    #expect(decoded.originalTask.isEmpty)
}
