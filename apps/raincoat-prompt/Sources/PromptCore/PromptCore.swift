import Foundation

public enum AgentTarget: String, CaseIterable, Codable, Sendable {
    case general, chatGPT, deepResearch, bitto, workBuddy, codex, claude, deepseek, gemini, grok, qoder, doubao

    public var title: String {
        switch self {
        case .general: "通用 Agent"
        case .chatGPT: "ChatGPT"
        case .deepResearch: "ChatGPT Deep Research"
        case .bitto: "Bitto"
        case .workBuddy: "WorkBuddy"
        case .codex: "Codex CLI"
        case .claude: "Claude / Claude Code"
        case .deepseek: "DeepSeek App"
        case .gemini: "Gemini"
        case .grok: "Grok"
        case .qoder: "Qoder"
        case .doubao: "豆包"
        }
    }

    public static func detect(bundleID: String?, windowTitle: String?) -> AgentTarget? {
        switch bundleID {
        case "ai.bitto.desktop": return .bitto
        case "com.anthropic.claudefordesktop": return .claude
        case "com.tencent.workbuddy.mac", "com.workbuddy.workbuddy": return .workBuddy
        case "com.deepseek.dsh": return .deepseek
        case "com.qoder.ide", "com.qoder.desktop", "com.alibaba.qoder": return .qoder
        case "com.bytedance.doubao", "com.volcengine.doubao", "com.bytedance.cici": return .doubao
        case "com.openai.chat": return .chatGPT
        case "com.openai.codex", "com.google.Chrome", "com.apple.Safari", "com.microsoft.edgemac", "org.mozilla.firefox", "company.thebrowser.Browser":
            let title = windowTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            func matches(_ name: String) -> Bool {
                title == name || title.hasPrefix(name + " - ") || title.hasPrefix(name + " — ")
            }
            if matches("ChatGPT") { return .chatGPT }
            if bundleID == "com.openai.codex" { return nil }
            if matches("Gemini") || matches("Google Gemini") { return .gemini }
            if matches("Grok") { return .grok }
            if matches("Qoder") { return .qoder }
            if matches("豆包") || matches("Doubao") { return .doubao }
            return nil
        default: return nil
        }
    }

    private static let routingPattern = try! NSRegularExpression(
        pattern: #"^\s*(?:这条\s*|请\s*)?(?:发给|用(?:\s+|(?=豆包)))\s*(ChatGPT(?:[ \t]+Deep[ \t]+Research)?|Bitto|WorkBuddy|Claude(?:[ \t]+Code)?|DeepSeek(?:[ \t]+App)?|Gemini|Grok|Qoder|豆包|Doubao|Codex(?:[ \t]+CLI)?)(?:[\s：:，,。]+|$)"#,
        options: .caseInsensitive
    )

    private static func route(in text: String) -> (target: AgentTarget, end: String.Index)? {
        guard let match = routingPattern.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              let range = Range(match.range, in: text),
              let destination = Range(match.range(at: 1), in: text)
        else { return nil }

        let words = text[destination].lowercased().split(whereSeparator: \.isWhitespace)
        let target: AgentTarget
        switch words.first {
        case "chatgpt": target = words.count == 1 ? .chatGPT : .deepResearch
        case "bitto": target = .bitto
        case "workbuddy": target = .workBuddy
        case "claude": target = .claude
        case "deepseek": target = .deepseek
        case "gemini": target = .gemini
        case "grok": target = .grok
        case "qoder": target = .qoder
        case "豆包", "doubao": target = .doubao
        case "codex": target = .codex
        default: return nil
        }
        return (target, range.upperBound)
    }

    public static func explicit(in text: String) -> AgentTarget? {
        route(in: text)?.target
    }

    public static func taskText(in text: String) -> String {
        guard let route = route(in: text) else { return text }
        return String(text[route.end...])
    }
}

public enum ModelLabel {
    public static let known = [
        "GPT-6 Astra", "GPT-6.1 Sol", "GPT-6.1 Terra", "GPT-6 Luna",
        "DeepSeek V4.1 Flash", "DeepSeek V4 Flash", "DeepSeek V4 Pro",
        "Claude Opus 5.5", "Claude Fable 5.2", "Gemini 3 Pro", "Gemini 3 Flash", "Kimi K2.5"
    ]

    private static let aliases = (try? KnowledgeBase.loadFromEnvironment().allKnownModelAliases) ?? known

    static func key(_ label: String) -> String {
        label.lowercased().filter { $0.isLetter || $0.isNumber || $0 == "." }
    }

    public static func detect(in lines: [String]) -> String? {
        detect(in: lines, known: aliases)
    }

    public static func detect(in lines: [String], known: [String]) -> String? {
        var canonical: [String: String] = [:]
        for name in known {
            let key = key(name)
            if !key.isEmpty, canonical[key] == nil { canonical[key] = name }
        }
        let matches = Set(lines.compactMap { line in
            let label = line.replacingOccurrences(
                of: #"^\s*(?:选择模型|模型|select model|model)\s*[:：]\s*"#,
                with: "", options: [.regularExpression, .caseInsensitive]
            )
            return canonical[key(label)]
        })
        return matches.count == 1 ? matches.first : nil
    }
}
