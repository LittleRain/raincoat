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

    private static let browserBundleIDs: Set<String> = [
        "com.google.Chrome",
        "com.google.Chrome.canary",
        "com.google.Chrome.beta",
        "com.apple.Safari",
        "com.apple.SafariTechnologyPreview",
        "com.microsoft.edgemac",
        "com.microsoft.edgemac.Beta",
        "org.mozilla.firefox",
        "company.thebrowser.Browser",
        "company.thebrowser.dia",
        "com.brave.Browser",
        "com.citrolabs.ego.lite",
        "com.operasoftware.Opera",
        "com.vivaldi.Vivaldi"
    ]

    private static let browserAppPrefixes = [
        "com.google.Chrome.app.",
        "com.citrolabs.ego.lite.app.",
        "com.microsoft.edgemac.app.",
        "com.brave.Browser.app."
    ]

    private static let terminalBundleIDs: Set<String> = [
        "com.googlecode.iterm2",
        "com.apple.Terminal",
        "dev.warp.Warp-Stable",
        "dev.warp.Warp",
        "com.mitchellh.ghostty",
        "net.kovidgoyal.kitty",
        "org.alacritty"
    ]

    private static let ideAndMultiHostBundleIDs: Set<String> = [
        "com.openai.codex",
        "com.t3tools.t3code",
        "com.microsoft.VSCode",
        "com.todesktop.230313mzl4w4u92",
        "com.exafunction.windsurf"
    ]

    public static func isBrowser(bundleID: String?) -> Bool {
        guard let bundleID, !bundleID.isEmpty else { return false }
        if browserBundleIDs.contains(bundleID) { return true }
        return browserAppPrefixes.contains { bundleID.hasPrefix($0) }
    }

    public static func isTerminal(bundleID: String?) -> Bool {
        guard let bundleID, !bundleID.isEmpty else { return false }
        return terminalBundleIDs.contains(bundleID)
    }

    public static func isMultiAgentHost(bundleID: String?) -> Bool {
        guard let bundleID, !bundleID.isEmpty else { return false }
        return ideAndMultiHostBundleIDs.contains(bundleID)
            || isBrowser(bundleID: bundleID)
            || isTerminal(bundleID: bundleID)
    }

    public static func needsWindowTitle(bundleID: String?) -> Bool {
        guard let bundleID, !bundleID.isEmpty else { return true }
        if isMultiAgentHost(bundleID: bundleID) { return true }
        return detect(bundleID: bundleID, windowTitle: nil) == nil
    }

    public static func detect(bundleID: String?, windowTitle: String?) -> AgentTarget? {
        detect(bundleID: bundleID, windowTitle: windowTitle, url: nil)
    }

    public static func detect(bundleID: String?, windowTitle: String?, url: String?) -> AgentTarget? {
        switch bundleID {
        case "ai.bitto.desktop": return .bitto
        case "com.anthropic.claudefordesktop": return .claude
        case "com.tencent.workbuddy.mac", "com.workbuddy.workbuddy": return .workBuddy
        case "com.deepseek.dsh": return .deepseek
        case "com.qoder.ide", "com.qoder.desktop", "com.alibaba.qoder": return .qoder
        case "com.bytedance.doubao", "com.volcengine.doubao", "com.bytedance.cici": return .doubao
        case "com.openai.chat": return .chatGPT
        case "com.anysphere.sand": return .grok
        case "com.google.antigravity": return .gemini
        case "com.openai.codex":
            let segments = titleSegments(windowTitle)
            if matchesDeepResearch(segments) { return .deepResearch }
            if segments.contains("codex") || segments.contains("codex cli") { return .codex }
            return .chatGPT
        default:
            if isBrowser(bundleID: bundleID) {
                if let urlTarget = detectBrowserURL(url, windowTitle: windowTitle) {
                    return urlTarget
                }
                return detectTitleSegments(windowTitle)
            }
            if isTerminal(bundleID: bundleID) || (bundleID.map { ideAndMultiHostBundleIDs.contains($0) } ?? false) {
                return detectMultiHostTitle(windowTitle)
            }
            return nil
        }
    }

    public static func detectTerminalCommand(_ commandName: String) -> AgentTarget? {
        let trimmed = commandName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let base = URL(fileURLWithPath: trimmed).lastPathComponent.lowercased()
        switch base {
        case "claude", "claude-code": return .claude
        case "codex", "codex-cli": return .codex
        case "qoder", "qodercli", "qoder-cli": return .qoder
        case "workbuddy", "codebuddy": return .workBuddy
        case "gemini", "gemini-cli": return .gemini
        case "bitto": return .bitto
        default:
            if base.hasPrefix("codex-") { return .codex }
            let components = URL(fileURLWithPath: trimmed).pathComponents.map { $0.lowercased() }
            if let claudeIndex = components.firstIndex(of: "claude"),
               claudeIndex + 1 < components.count,
               components[claudeIndex + 1] == "versions" {
                return .claude
            }
            return nil
        }
    }

    private static func titleSegments(_ windowTitle: String?) -> [String] {
        let raw = windowTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !raw.isEmpty else { return [] }
        let separator = #"\s+(?:[-—–|·/]|::)\s+"#
        let marked = raw.replacingOccurrences(of: separator, with: "\u{0001}", options: .regularExpression)
        return marked
            .split(separator: "\u{0001}", omittingEmptySubsequences: true)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
            .filter { !$0.isEmpty }
    }

    private static func matchesDeepResearch(_ segments: [String]) -> Bool {
        segments.contains("chatgpt deep research")
            || (segments.contains("chatgpt") && segments.contains("deep research"))
    }

    private static func detectBrowserURL(_ rawURL: String?, windowTitle: String?) -> AgentTarget? {
        guard let trimmed = rawURL?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        let candidate = trimmed.contains("://") ? trimmed : "https://\(trimmed)"
        guard let parsed = URL(string: candidate), let host = parsed.host?.lowercased() else {
            return nil
        }
        let pathAndQuery = (parsed.path + " " + (parsed.query ?? "")).lowercased()
        if host == "chatgpt.com" || host == "chat.openai.com" || host.hasSuffix(".chatgpt.com") {
            let segments = titleSegments(windowTitle)
            if segments.contains("deep research")
                || matchesDeepResearch(segments)
                || pathAndQuery.contains("deep-research")
                || pathAndQuery.contains("deep_research") {
                return .deepResearch
            }
            return .chatGPT
        }
        if host == "claude.ai" || host.hasSuffix(".claude.ai") { return .claude }
        if host == "chat.deepseek.com" || host == "deepseek.com" || host.hasSuffix(".deepseek.com") { return .deepseek }
        if host == "gemini.google.com" || host == "aistudio.google.com" { return .gemini }
        if host == "grok.com" || host.hasSuffix(".grok.com") { return .grok }
        if (host == "x.com" || host == "www.x.com" || host == "twitter.com" || host == "www.twitter.com"),
           pathAndQuery.contains("/grok") {
            return .grok
        }
        if host == "doubao.com" || host == "www.doubao.com" || host.hasSuffix(".doubao.com") { return .doubao }
        if host == "qoder.com" || host == "www.qoder.com" || host == "qoder.ai" || host.hasSuffix(".qoder.ai") {
            return .qoder
        }
        if host == "bitto.ai" || host == "www.bitto.ai" || host.hasSuffix(".bitto.ai") { return .bitto }
        return nil
    }

    private static func detectTitleSegments(_ windowTitle: String?) -> AgentTarget? {
        let segments = titleSegments(windowTitle)
        guard !segments.isEmpty else { return nil }
        return matchTarget(inNormalizedSegments: segments)
    }

    private static func detectMultiHostTitle(_ windowTitle: String?) -> AgentTarget? {
        let segments = titleSegments(windowTitle)
        guard !segments.isEmpty else { return nil }
        var normalized: [String] = []
        for segment in segments {
            let strippedPrefix = stripLeadingSymbols(segment)
            if !strippedPrefix.isEmpty { normalized.append(strippedPrefix) }
            let withoutParens = strippedPrefix
                .replacingOccurrences(of: #"\s*[\(（][^()（）]{1,40}[\)）]\s*$"#, with: "", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !withoutParens.isEmpty, withoutParens != strippedPrefix {
                normalized.append(withoutParens)
            }
            let withoutFlags = withoutParens
                .replacingOccurrences(of: #"\s+(?:--?[a-z0-9_-]+(?:\s+\S+)*|v\d+(?:\.\d+)*)\s*$"#, with: "", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !withoutFlags.isEmpty, withoutFlags != withoutParens {
                normalized.append(withoutFlags)
            }
        }
        return matchTarget(inNormalizedSegments: normalized)
    }

    private static func stripLeadingSymbols(_ text: String) -> String {
        guard let firstAlnum = text.firstIndex(where: { $0.isLetter || $0.isNumber }) else {
            return text
        }
        return String(text[firstAlnum...]).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func matchTarget(inNormalizedSegments segments: [String]) -> AgentTarget? {
        if matchesDeepResearch(segments) { return .deepResearch }
        if segments.contains("chatgpt") { return .chatGPT }
        if segments.contains("claude") || segments.contains("claude code") { return .claude }
        if segments.contains("deepseek") { return .deepseek }
        if segments.contains("gemini") || segments.contains("google gemini") || segments.contains("gemini cli") {
            return .gemini
        }
        if segments.contains("grok") { return .grok }
        if segments.contains("qoder") || segments.contains("qoder cli") || segments.contains("qodercli") {
            return .qoder
        }
        if segments.contains("豆包") || segments.contains("doubao") { return .doubao }
        if segments.contains("bitto") { return .bitto }
        if segments.contains("workbuddy") || segments.contains("codebuddy") { return .workBuddy }
        if segments.contains("codex") || segments.contains("codex cli") { return .codex }
        return nil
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

    private static let genericAliasKeys: Set<String> = [
        "general", "通用", "chatgpt", "claude", "claudecode", "codex", "codexcli",
        "deepseek", "bitto", "gemini", "grok", "qoder", "qodercli", "豆包", "doubao",
        "kimi", "workbuddy", "codebuddy", "deepresearch", "chatgptdeepresearch",
        "元宝", "通义千问", "glm", "minimax"
    ]

    private static let supplementalAliases: [(patternKey: String, targetKey: String)] = [
        ("orchestratorneon", "gemini4neon"),
        ("geminiproorchestratorneon", "gemini4neon"),
        ("gemini4.0neon", "gemini4neon"),
        ("opus5.5", "claudeopus5.5"),
        ("claudeopus55", "claudeopus5.5"),
        ("sonnet5.5", "claudesonnet5.5"),
        ("claudesonnet55", "claudesonnet5.5"),
        ("haiku5.5", "claudehaiku5.5"),
        ("claudehaiku55", "claudehaiku5.5"),
        ("fable5.2", "claudefable5.2"),
        ("claudefable52", "claudefable5.2"),
        ("opus4.6", "claudeopus4"),
        ("claudeopus4.6", "claudeopus4"),
        ("opus4.5", "claudeopus4"),
        ("claudeopus4.5", "claudeopus4"),
        ("opus4", "claudeopus4"),
        ("sonnet4.6", "claudesonnet4"),
        ("claudesonnet4.6", "claudesonnet4"),
        ("sonnet4.5", "claudesonnet4"),
        ("claudesonnet4.5", "claudesonnet4"),
        ("sonnet4", "claudesonnet4"),
        ("v4.1flash", "deepseekv4.1flash"),
        ("deepseekv41flash", "deepseekv4.1flash"),
        ("v4flash", "deepseekv4flash"),
        ("v4pro", "deepseekv4pro"),
        ("deepseekreasoner", "deepseekr1"),
        ("gpt5.4", "gpt5"),
        ("gpt5.3", "gpt5"),
        ("gpt5.2", "gpt5"),
        ("gpt5.1", "gpt5"),
        ("gpt5", "gpt5"),
        ("gpt4o", "gpt5"),
        ("gpt6.2sol", "gpt6.2sol"),
        ("6.2sol", "gpt6.2sol"),
        ("gpt6.2astra", "gpt6.2astra"),
        ("6.2astra", "gpt6.2astra"),
        ("gpt6.1sol", "gpt6.1sol"),
        ("6.1sol", "gpt6.1sol"),
        ("gpt6.1terra", "gpt6.1terra"),
        ("6.1terra", "gpt6.1terra"),
        ("gemini3.1pro", "gemini3pro"),
        ("gemini2.5pro", "gemini3pro"),
        ("gemini2.5flash", "gemini3flash"),
        ("doubaoseed1.6", "doubaoseed"),
        ("doubaoseed", "doubaoseed"),
        ("kimik2.5", "kimik2.5"),
        ("k2.5", "kimik2.5")
    ]

    static func key(_ label: String) -> String {
        label.lowercased().filter { $0.isLetter || $0.isNumber || $0 == "." }
    }

    public static func detect(in lines: [String]) -> String? {
        detect(in: lines, known: aliases)
    }

    public static func detect(in lines: [String], known: [String]) -> String? {
        let canonical = buildSpecificCanonical(known: known)
        let matches = matchSet(in: lines, canonical: canonical)
        return matches.count == 1 ? matches.first : nil
    }

    public static func detect(
        prioritizedGroups: [[String]],
        known: [String],
        preferredAliases: Set<String> = []
    ) -> String? {
        let canonical = buildSpecificCanonical(known: known)
        let preferredKeys = Set(preferredAliases.map(key))
        for group in prioritizedGroups {
            let matches = matchSet(in: group, canonical: canonical)
            if matches.count == 1 { return matches.first }
            if matches.count > 1, !preferredKeys.isEmpty {
                let narrowed = matches.filter { preferredKeys.contains(key($0)) }
                if narrowed.count == 1 { return narrowed.first }
            }
        }
        return nil
    }

    private static func buildSpecificCanonical(known: [String]) -> [String: String] {
        var canonical: [String: String] = [:]
        for name in known {
            let normalized = key(name)
            guard !normalized.isEmpty, !genericAliasKeys.contains(normalized) else { continue }
            if canonical[normalized] == nil {
                canonical[normalized] = name
            }
        }
        for (patternKey, targetKey) in supplementalAliases {
            if let targetName = canonical[targetKey], canonical[patternKey] == nil {
                canonical[patternKey] = targetName
            }
        }
        return canonical
    }

    private static func matchSet(in lines: [String], canonical: [String: String]) -> Set<String> {
        guard !canonical.isEmpty else { return [] }
        var matches: Set<String> = []
        for line in lines {
            for chip in uiChips(from: line) {
                if let match = firstMatch(forChip: chip, canonical: canonical) {
                    matches.insert(match)
                }
            }
        }
        return matches
    }

    private static func uiChips(from line: String) -> [String] {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 80 else { return [] }
        let chipSeparator = #"(?:\t|\s{2,}|\s+(?:[·•|])\s+)"#
        let marked = trimmed.replacingOccurrences(of: chipSeparator, with: "\u{0001}", options: .regularExpression)
        let parts = marked
            .split(separator: "\u{0001}", omittingEmptySubsequences: true)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        if parts.count > 1 {
            return [trimmed] + parts
        }
        return [trimmed]
    }

    private static func firstMatch(forChip chip: String, canonical: [String: String]) -> String? {
        if let direct = canonical[key(chip)] {
            return direct
        }
        let base = stripModelLabelPrefix(chip)
        guard !base.isEmpty else { return nil }
        if base != chip, let match = canonical[key(base)] {
            return match
        }

        let withoutChevron = stripTrailingChevron(base)
        if !withoutChevron.isEmpty, withoutChevron != base, let match = canonical[key(withoutChevron)] {
            return match
        }

        var current = withoutChevron
        for _ in 0..<4 {
            let next = stripOneTrailingBadge(current)
            guard !next.isEmpty, next != current else { break }
            current = next
            if let match = canonical[key(current)] {
                return match
            }
        }
        return nil
    }

    private static func stripModelLabelPrefix(_ text: String) -> String {
        let stripped = text.replacingOccurrences(
            of: #"^\s*(?:(?:选择模型|当前模型|切换模型|select model|current model)\s*[:：]?\s*|(?:模型|model)\s*[:：]\s*)"#,
            with: "",
            options: [.regularExpression, .caseInsensitive]
        ).trimmingCharacters(in: .whitespacesAndNewlines)
        return stripped
    }

    private static func stripTrailingChevron(_ text: String) -> String {
        var result = text.replacingOccurrences(
            of: #"[\s▾▿⌄∨▼►▸>›^‹<✓✔•·|]+$"#,
            with: "",
            options: .regularExpression
        )
        result = result.replacingOccurrences(
            of: #"(?:\s+[vV^>])$"#,
            with: "",
            options: .regularExpression
        )
        return result.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func stripOneTrailingBadge(_ text: String) -> String {
        let strippedParen = text.replacingOccurrences(
            of: #"\s*[\(（][^()（）]{1,24}[\)）]\s*$"#,
            with: "",
            options: .regularExpression
        )
        if strippedParen != text {
            return stripTrailingSeparators(strippedParen)
        }
        let strippedToken = text.replacingOccurrences(
            of: #"(?:(?:\s*[·•|/-]\s*)|\s+)(?:thinking|reasoning|extended|fast|auto|high|medium|low|max|xhigh|pro|preview|beta|深度思考|思考|推理|联网搜索|联网|极速)$"#,
            with: "",
            options: [.regularExpression, .caseInsensitive]
        )
        return stripTrailingSeparators(strippedToken)
    }

    private static func stripTrailingSeparators(_ text: String) -> String {
        text.replacingOccurrences(
            of: #"[\s·•|/]+$"#,
            with: "",
            options: .regularExpression
        ).trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
