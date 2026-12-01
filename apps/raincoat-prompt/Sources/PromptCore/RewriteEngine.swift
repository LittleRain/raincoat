import Foundation

public enum RewriteEngineID: String, Codable, Sendable, CaseIterable {
    case claudeCLI, codexCLI, workBuddyCLI, qoderCLI, openAICompatible

    public init?(argument: String) {
        switch argument.lowercased() {
        case "claude", "claudecli": self = .claudeCLI
        case "codex", "codexcli": self = .codexCLI
        case "workbuddy", "codebuddy", "workbuddycli": self = .workBuddyCLI
        case "qoder", "qodercli": self = .qoderCLI
        case "api", "openaicompatible": self = .openAICompatible
        default: return nil
        }
    }

    public var displayName: String {
        switch self {
        case .claudeCLI: "Claude Code CLI"
        case .codexCLI: "Codex CLI"
        case .workBuddyCLI: "WorkBuddy / CodeBuddy CLI"
        case .qoderCLI: "Qoder CLI"
        case .openAICompatible: "OpenAI-compatible API"
        }
    }

    var executableNames: [String] {
        switch self {
        case .claudeCLI: ["claude"]
        case .codexCLI: ["codex"]
        case .workBuddyCLI: ["codebuddy", "workbuddy"]
        case .qoderCLI: ["qodercli", "qoder"]
        case .openAICompatible: []
        }
    }
}

public enum RewriteStreamEvent: Sendable, Equatable {
    case delta(String)
    case retrying
    case completed(ParsedRewriteOutput)
}

public enum RewriteEngineError: Error, LocalizedError, Equatable {
    case unavailable(RewriteEngineID)
    case missingAPIKey
    case invalidConfiguration(String)
    case processFailed(exitCode: Int32, stderr: String)
    case httpError(statusCode: Int)
    case invalidResponse
    case transportFailed(code: Int)
    case timedOut
    case cancelled
    case emptyResponse

    public var errorDescription: String? {
        switch self {
        case .unavailable(let id): "\(id.displayName) 不可用。"
        case .missingAPIKey: "请为当前 API 地址配置 Keychain 中的 API Key。"
        case .invalidConfiguration(let detail): "改写引擎配置无效：\(detail)"
        case .processFailed(let exitCode, let stderr):
            stderr.isEmpty ? "改写进程退出，退出码 \(exitCode)。" : "改写进程退出，退出码 \(exitCode)：\(stderr)"
        case .httpError(let statusCode):
            switch statusCode {
            case 401, 403: "改写 API 拒绝认证或访问（HTTP \(statusCode)）。"
            case 429: "改写 API 请求频率或额度受限（HTTP 429）。"
            case 500...599: "改写 API 服务故障（HTTP \(statusCode)）。"
            default: "改写 API 请求失败（HTTP \(statusCode)）。"
            }
        case .invalidResponse: "改写引擎返回了无效或不完整的响应。"
        case .transportFailed(let code): "改写 API 连接失败（网络错误 \(code)）。"
        case .timedOut: "改写超时。"
        case .cancelled: "改写已取消。"
        case .emptyResponse: "改写引擎没有返回 Prompt 正文。"
        }
    }
}

public protocol RewriteEngine: Sendable {
    var id: RewriteEngineID { get }
    var displayName: String { get }
    func streamRewrite(_ metaPrompt: MetaPrompt) -> AsyncThrowingStream<RewriteStreamEvent, Error>
}

public extension RewriteEngine {
    var displayName: String { id.displayName }
}

public struct EngineDescriptor: Codable, Equatable, Sendable {
    public let id: RewriteEngineID
    public var displayName: String { id.displayName }
    public let isAvailable: Bool
    public let executablePath: String?
}

public struct EngineRegistry: Sendable {
    public let descriptors: [EngineDescriptor]
    public let recommendedEngineID: RewriteEngineID?
    public let apiKeyConfigured: Bool
    private let preferences: EnginePreferences
    private let secretStore: any SecretStore

    public init(
        preferences: EnginePreferences = .init(),
        secretStore: any SecretStore = KeychainSecretStore(),
        searchPaths: [String] = EngineRegistry.defaultSearchPaths(),
        isExecutable: @Sendable (URL) -> Bool = { FileManager.default.isExecutableFile(atPath: $0.path) }
    ) {
        self.preferences = preferences
        self.secretStore = secretStore
        let endpoint = try? preferences.openAICompatible?.completionURL()
        let storedKey = endpoint.flatMap { try? secretStore.secret(for: $0.absoluteString) }
        let hasKey = storedKey.map(OpenAICompatibleEngine.isValidAPIKey) ?? false
        apiKeyConfigured = hasKey
        descriptors = RewriteEngineID.allCases.map { id in
            if id == .openAICompatible {
                let configIsValid = (try? preferences.openAICompatible?.validateModelsAndTimeout()) != nil
                return EngineDescriptor(id: id, isAvailable: hasKey && configIsValid, executablePath: nil)
            }
            let path = Self.detect(id, searchPaths: searchPaths, isExecutable: isExecutable)
            return EngineDescriptor(id: id, isAvailable: path != nil, executablePath: path)
        }
        let available = descriptors.filter(\.isAvailable)
        recommendedEngineID = available.first { $0.id == preferences.preferredEngine }?.id ?? available.first?.id
    }

    public func makeEngine(_ id: RewriteEngineID, guarded: Bool = true) throws -> any RewriteEngine {
        let engine: any RewriteEngine
        if id == .openAICompatible {
            guard let config = preferences.openAICompatible else {
                throw RewriteEngineError.invalidConfiguration("未设置兼容 API。")
            }
            engine = OpenAICompatibleEngine(config: config, secretStore: secretStore)
        } else {
            guard let path = descriptors.first(where: { $0.id == id })?.executablePath else {
                throw RewriteEngineError.unavailable(id)
            }
            engine = CLIEngine(id: id, executableURL: URL(fileURLWithPath: path), model: preferences.cliModels[id.rawValue])
        }
        return guarded ? GuardedRewriteEngine(underlying: engine) : engine
    }

    public static func defaultSearchPaths(
        path: String? = ProcessInfo.processInfo.environment["PATH"],
        home: URL = FileManager.default.homeDirectoryForCurrentUser
    ) -> [String] {
        let environmentPaths = (path ?? "").split(separator: ":").map(String.init)
        let userPaths = [".local/bin", ".npm-global/bin"].map { home.appendingPathComponent($0).path }
        var seen: Set<String> = []
        return (environmentPaths + ["/opt/homebrew/bin", "/usr/local/bin"] + userPaths)
            .filter { $0.hasPrefix("/") && seen.insert($0).inserted }
    }

    private static func detect(
        _ id: RewriteEngineID, searchPaths: [String], isExecutable: (URL) -> Bool
    ) -> String? {
        for name in id.executableNames {
            for path in searchPaths where path.hasPrefix("/") {
                let file = URL(fileURLWithPath: path, isDirectory: true).appendingPathComponent(name)
                // A shim symlink can hide a script inside an Electron app.
                let resolved = file.resolvingSymlinksInPath().path
                let internalResources = ".app/Contents/Resources/app.asar.unpacked/"
                guard !file.path.contains(internalResources), !resolved.contains(internalResources),
                      (try? file.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) != true,
                      isExecutable(file) else { continue }
                return file.path
            }
        }
        return nil
    }
}

func completedRewrite(_ text: String) throws -> RewriteStreamEvent {
    let result = RewriteOutputParser.parse(text)
    guard !result.prompt.isEmpty else { throw RewriteEngineError.emptyResponse }
    return .completed(result)
}
