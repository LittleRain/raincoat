import AppKit
import Foundation
import PromptCore

private enum DebugCommand {
    case classify
    case engines
    case recognize
    case prompt(AgentTarget, model: String?, mode: RewriteMode, sceneID: String?,
                clarifications: [String: String], action: PromptAction)

    enum PromptAction {
        case inspect
        case rewrite(RewriteEngineID?)
    }

    init?(arguments: [String]) {
        if arguments == ["--classify"] {
            self = .classify
            return
        }
        if arguments == ["--engines"] {
            self = .engines
            return
        }
        if arguments == ["--recognize"] {
            self = .recognize
            return
        }
        guard arguments.count >= 2, ["--meta-prompt", "--rewrite"].contains(arguments[0]),
              let target = AgentTarget(rawValue: arguments[1]) else { return nil }

        var options = arguments.dropFirst(2)
        var model: String?
        if let first = options.first, !first.hasPrefix("-"), !first.isEmpty {
            model = options.popFirst()
        }
        var mode = RewriteMode.fast
        var sceneID: String?
        var clarifications: [String: String] = [:]
        let isRewrite = arguments[0] == "--rewrite"
        var engineID: RewriteEngineID?
        while let option = options.popFirst() {
            switch option {
            case "--deep" where mode == .fast:
                mode = .deep
            case "--scene" where sceneID == nil:
                guard let id = options.popFirst(), !id.hasPrefix("-"), !id.isEmpty else { return nil }
                sceneID = id
            case "--clarify":
                guard let entry = options.first, !entry.hasPrefix("--") || entry.contains("=") else { continue }
                options.removeFirst()
                let parts = entry.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
                guard parts.count == 2, !parts[0].isEmpty else { continue }
                clarifications[String(parts[0])] = String(parts[1])
            case "--engine" where isRewrite && engineID == nil:
                guard let id = options.popFirst(), let engine = RewriteEngineID(argument: id) else { return nil }
                engineID = engine
            default:
                return nil
            }
        }
        self = .prompt(target, model: model, mode: mode, sceneID: sceneID,
                       clarifications: clarifications,
                       action: isRewrite ? .rewrite(engineID) : .inspect)
    }

    func run() async throws {
        switch self {
        case .engines:
            let registry = EngineRegistry(preferences: .load())
            try Self.emit(EnginesOutput(engines: registry.descriptors, recommendedEngine: registry.recommendedEngineID,
                                        apiKeyConfigured: registry.apiKeyConfigured))
        case .recognize:
            let output = await MainActor.run { Self.recognizeSnapshot() }
            try Self.emit(output)
        case .classify:
            let knowledgeBase = try KnowledgeBase.loadFromEnvironment()
            let result = SceneClassifier(knowledgeBase: knowledgeBase).classify(Self.readInput())
            try Self.emit(ClassifyOutput(
                scene: result.scene?.id,
                displayName: result.scene?.displayName,
                score: result.score,
                matchedKeywords: result.matchedKeywords,
                suggestedCandidates: result.suggestedCandidates.map(ClassifyOutput.Candidate.init)
            ))
        case .prompt(let target, let model, let mode, let sceneID, let clarifications, let action):
            let knowledgeBase = try KnowledgeBase.loadFromEnvironment()
            if let sceneID, knowledgeBase.scene(id: sceneID) == nil {
                Self.failUsage("未知场景：\(sceneID)")
            }
            let request = MetaPromptRequest(
                originalTask: Self.readInput(), target: target, modelLabel: model, mode: mode, sceneID: sceneID,
                clarifications: clarifications
            )
            let metaPrompt = MetaPromptBuilder(knowledgeBase: knowledgeBase).build(request)
            switch action {
            case .inspect:
                try Self.emit(metaPrompt)
            case .rewrite(let id):
                try await Self.rewrite(metaPrompt, engineID: id)
            }
        }
    }

    private static func rewrite(_ metaPrompt: MetaPrompt, engineID: RewriteEngineID?) async throws {
        let registry = EngineRegistry(preferences: .load())
        guard let selected = engineID ?? registry.recommendedEngineID else {
            throw RewriteEngineError.invalidConfiguration("未发现本机 CLI 或已配置的兼容 API。")
        }
        let engine = try registry.makeEngine(selected)
        for try await event in engine.streamRewrite(metaPrompt) {
            if case .completed(let output) = event {
                try Self.emit(RewriteOutput(
                    engine: engine.id, scene: metaPrompt.scene?.id, modelCard: metaPrompt.modelCard.id,
                    prompt: output.prompt, summary: output.summary,
                    placeholders: output.placeholders.map(RewriteOutput.Placeholder.init)
                ))
                return
            }
        }
        throw RewriteEngineError.emptyResponse
    }

    static func failUsage(_ message: String) -> Never {
        let usage = """
        Usage: RaincoatPrompt --classify | --engines | --recognize
               RaincoatPrompt --meta-prompt <target> [model] [--deep] [--scene <id>] [--clarify key=value]...
               RaincoatPrompt --rewrite <target> [model] [--deep] [--scene <id>] [--clarify key=value]... [--engine <id>]
        """
        FileHandle.standardError.write(Data("\(message)\n\(usage)\n".utf8))
        exit(64)
    }

    @MainActor
    private static func recognizeSnapshot() -> RecognizeOutput {
        let defaults = UserDefaults.standard
        let frontmost = NSWorkspace.shared.frontmostApplication.map {
            RecognizeOutput.ObservedApp(WindowObservation.observe($0))
        }
        let running = NSWorkspace.shared.runningApplications
            .filter { $0.activationPolicy == .regular }
            .compactMap { app -> RecognizeOutput.ObservedApp? in
                let observation = WindowObservation.observe(app)
                guard observation.target != nil || AgentTarget.isMultiAgentHost(bundleID: app.bundleIdentifier) else {
                    return nil
                }
                return RecognizeOutput.ObservedApp(observation)
            }
        return RecognizeOutput(
            accessibilityGranted: RecognitionPermissions.accessibilityGranted,
            screenRecordingGranted: RecognitionPermissions.screenRecordingGranted,
            screenRecognitionEnabled: defaults.bool(forKey: "screenRecognition"),
            frontmostApp: frontmost,
            runningAgents: running
        )
    }

    private static func readInput() -> String {
        String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
    }

    private static func emit<T: Encodable>(_ value: T) throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .prettyPrinted, .withoutEscapingSlashes]
        var data = try encoder.encode(value)
        data.append(0x0a)
        try FileHandle.standardOutput.write(contentsOf: data)
    }
}

private struct ClassifyOutput: Encodable {
    struct Candidate: Encodable {
        let scene: String
        let displayName: String
        let score: Int
        let matchedKeywords: [String]

        init(_ candidate: SceneCandidate) {
            scene = candidate.scene.id
            displayName = candidate.scene.displayName
            score = candidate.score
            matchedKeywords = candidate.matchedKeywords
        }

        private enum CodingKeys: String, CodingKey { case scene, displayName, score, matchedKeywords }
    }

    let scene: String?
    let displayName: String?
    let score: Int
    let matchedKeywords: [String]
    let suggestedCandidates: [Candidate]

    private enum CodingKeys: String, CodingKey { case scene, displayName, score, matchedKeywords, suggestedCandidates }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(scene, forKey: .scene)
        try container.encode(displayName, forKey: .displayName)
        try container.encode(score, forKey: .score)
        try container.encode(matchedKeywords, forKey: .matchedKeywords)
        try container.encode(suggestedCandidates, forKey: .suggestedCandidates)
    }
}

private struct EnginesOutput: Encodable {
    let engines: [EngineDescriptor]
    let recommendedEngine: RewriteEngineID?
    let apiKeyConfigured: Bool
}

private struct RecognizeOutput: Encodable {
    struct ObservedApp: Encodable {
        let name: String?
        let bundleID: String?
        let pid: pid_t?
        let detectedTarget: String?
        let windowID: UInt32?
        let windowTitle: String?
        let browserURL: String?
        let needsAccessibilityPermission: Bool

        init(_ observation: WindowObservation) {
            name = observation.appName
            bundleID = observation.bundleID
            pid = observation.pid
            detectedTarget = observation.target?.rawValue
            windowID = observation.windowID
            windowTitle = observation.windowTitle
            browserURL = observation.browserURL
            needsAccessibilityPermission = observation.needsAccessibilityPermission
        }

        private enum CodingKeys: String, CodingKey {
            case name, bundleID, pid, detectedTarget, windowID, windowTitle, browserURL, needsAccessibilityPermission
        }

        func encode(to encoder: Encoder) throws {
            var container = encoder.container(keyedBy: CodingKeys.self)
            try container.encode(name, forKey: .name)
            try container.encode(bundleID, forKey: .bundleID)
            try container.encode(pid, forKey: .pid)
            try container.encode(detectedTarget, forKey: .detectedTarget)
            try container.encode(windowID, forKey: .windowID)
            try container.encode(windowTitle, forKey: .windowTitle)
            try container.encode(browserURL, forKey: .browserURL)
            try container.encode(needsAccessibilityPermission, forKey: .needsAccessibilityPermission)
        }
    }

    let accessibilityGranted: Bool
    let screenRecordingGranted: Bool
    let screenRecognitionEnabled: Bool
    let frontmostApp: ObservedApp?
    let runningAgents: [ObservedApp]

    private enum CodingKeys: String, CodingKey {
        case accessibilityGranted, screenRecordingGranted, screenRecognitionEnabled, frontmostApp, runningAgents
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(accessibilityGranted, forKey: .accessibilityGranted)
        try container.encode(screenRecordingGranted, forKey: .screenRecordingGranted)
        try container.encode(screenRecognitionEnabled, forKey: .screenRecognitionEnabled)
        try container.encode(frontmostApp, forKey: .frontmostApp)
        try container.encode(runningAgents, forKey: .runningAgents)
    }
}

private struct RewriteOutput: Encodable {
    struct Placeholder: Encodable {
        let raw: String
        let hint: String
        let location: Int
        let length: Int

        init(_ span: PlaceholderSpan) {
            raw = span.raw
            hint = span.hint
            location = span.utf16Range.location
            length = span.utf16Range.length
        }
    }

    let engine: RewriteEngineID
    let scene: String?
    let modelCard: String
    let prompt: String
    let summary: String?
    let placeholders: [Placeholder]

    private enum CodingKeys: String, CodingKey { case engine, scene, modelCard, prompt, summary, placeholders }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(engine, forKey: .engine)
        try container.encode(scene, forKey: .scene)
        try container.encode(modelCard, forKey: .modelCard)
        try container.encode(prompt, forKey: .prompt)
        try container.encode(summary, forKey: .summary)
        try container.encode(placeholders, forKey: .placeholders)
    }
}

let arguments = Array(CommandLine.arguments.dropFirst())
if arguments.isEmpty {
    let application = NSApplication.shared
    let delegate = PromptApplication()
    application.delegate = delegate
    application.setActivationPolicy(.accessory)
    application.run()
} else {
    guard let command = DebugCommand(arguments: arguments) else {
        DebugCommand.failUsage("无效的调试命令参数。")
    }
    do {
        try await command.run()
    } catch {
        FileHandle.standardError.write(Data("\(error.localizedDescription)\n".utf8))
        exit(70)
    }
}
