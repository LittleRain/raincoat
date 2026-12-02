import CryptoKit
import Darwin
import Foundation

public enum KnowledgeBaseError: Error, LocalizedError, Equatable {
    case missingManifest
    case invalidManifest(String)
    case unsafePath(String)
    case missingFile(String)
    case hashMismatch(String)
    case invalidMarkdown(String, String)

    public var errorDescription: String? {
        switch self {
        case .missingManifest: "知识库缺少 manifest.json"
        case .invalidManifest(let detail): "知识库清单无效：\(detail)"
        case .unsafePath(let path): "知识库清单包含不安全路径：\(path)"
        case .missingFile(let path): "知识库文件不存在或不是常规文件：\(path)"
        case .hashMismatch(let path): "知识库 SHA-256 校验失败：\(path)"
        case .invalidMarkdown(let path, let detail): "知识库 Markdown 无效（\(path)）：\(detail)"
        }
    }
}

public struct UniversalPrinciple: Sendable, Equatable {
    public let id: String
    public let title: String
    public let priority: Int
    public let modes: [RewriteMode]
    public let updatedAt: String
    public let sources: [String]
    public let body: String
}

public struct ModelCard: Codable, Sendable, Equatable {
    public let id: String
    public let displayName: String
    public let aliases: [String]
    public let agentTargets: [String]
    public let modelVersion: String
    public let updatedAt: String
    public let preferredFormat: String
    public let sources: [String]
    public let body: String
}

public struct ClarifyingField: Codable, Sendable, Equatable {
    public let key: String
    public let label: String
    public let placeholder: String
}

public struct SceneCard: Codable, Sendable, Equatable {
    public let id: String
    public let displayName: String
    public let priority: Int
    public let updatedAt: String
    public let keywords: [String]
    public let clarifyingFields: [ClarifyingField]
    public let body: String
}

struct KnowledgeManifest: Decodable {
    struct File: Decodable {
        let path: String
        let sha256: String
    }

    let version: String
    let updatedAt: String
    let files: [File]

    static func decode(_ data: Data) throws -> Self {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let manifest: Self
        do {
            manifest = try decoder.decode(Self.self, from: data)
        } catch {
            throw KnowledgeBaseError.invalidManifest(error.localizedDescription)
        }
        guard !manifest.version.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !manifest.updatedAt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { throw KnowledgeBaseError.invalidManifest("缺少版本或更新时间") }

        var paths: Set<String> = []
        for file in manifest.files {
            let path = file.path
            let components = path.split(separator: "/", omittingEmptySubsequences: false)
            guard !path.contains("\\"), !path.utf8.contains(0),
                  !components.contains(where: { $0.isEmpty || $0 == ".." || $0 == "." })
            else { throw KnowledgeBaseError.unsafePath(path) }
            guard components.count == 2, ["universal", "models", "scenes"].contains(components[0]),
                  components[1].hasSuffix(".md"), components[1].count > 3
            else { throw KnowledgeBaseError.invalidManifest("卡片路径无效：\(path)") }
            guard paths.insert(path).inserted else {
                throw KnowledgeBaseError.invalidManifest("卡片路径重复：\(path)")
            }
        }
        return manifest
    }
}

public struct KnowledgeBase: Sendable {
    public let version: String
    public let updatedAt: String
    public let universal: [UniversalPrinciple]
    public let models: [ModelCard]
    public let scenes: [SceneCard]
    private let generalModel: ModelCard

    private init(
        manifest: KnowledgeManifest,
        universal: [UniversalPrinciple],
        models: [ModelCard],
        scenes: [SceneCard]
    ) throws {
        guard let generalModel = models.first(where: { $0.id == "general" })
        else { throw KnowledgeBaseError.invalidManifest("缺少 general 兜底卡") }
        guard !scenes.isEmpty else { throw KnowledgeBaseError.invalidManifest("缺少场景卡") }

        for mode in [RewriteMode.fast, .deep] where !universal.contains(where: { $0.modes.contains(mode) }) {
            throw KnowledgeBaseError.invalidManifest("缺少 \(mode.rawValue) 档通用心法")
        }
        for ids in [universal.map(\.id), models.map(\.id), scenes.map(\.id)] where Set(ids).count != ids.count {
            throw KnowledgeBaseError.invalidManifest("同一层级存在重复卡片 ID")
        }

        var aliasOwners: [String: String] = [:]
        for model in models {
            for alias in model.aliases {
                let key = ModelLabel.key(alias)
                guard !key.isEmpty, aliasOwners[key] == nil || aliasOwners[key] == model.id else {
                    throw KnowledgeBaseError.invalidManifest("无效或跨模型重复的别名：\(alias)")
                }
                aliasOwners[key] = model.id
            }
        }

        version = manifest.version
        updatedAt = manifest.updatedAt
        self.universal = universal.sorted { ($0.priority, $0.id) < ($1.priority, $1.id) }
        self.models = models.sorted { $0.id < $1.id }
        self.scenes = scenes.sorted { ($0.priority, $0.id) < ($1.priority, $1.id) }
        self.generalModel = generalModel
    }

    public static func bundled() throws -> KnowledgeBase {
        let main = Bundle.main
        if main.bundleURL.pathExtension == "app" {
            guard let resources = main.resourceURL else { throw KnowledgeBaseError.missingManifest }
            let resourceBundle = resources.appendingPathComponent("RaincoatPrompt_PromptCore.bundle", isDirectory: true)
            return try load(from: resourceBundle.appendingPathComponent("knowledge", isDirectory: true))
        }

        guard let resources = Bundle.module.resourceURL else { throw KnowledgeBaseError.missingManifest }
        return try load(from: resources.appendingPathComponent("knowledge", isDirectory: true))
    }

    public static func load(from directory: URL) throws -> KnowledgeBase {
        guard directory.isFileURL else { throw KnowledgeBaseError.missingManifest }
        let root = directory.standardizedFileURL.resolvingSymlinksInPath()
        let rootFD = open(root.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard rootFD >= 0 else { throw KnowledgeBaseError.missingManifest }
        defer { close(rootFD) }

        let manifestData: Data
        do {
            manifestData = try readFile("manifest.json", under: root, rootFD: rootFD)
        } catch KnowledgeBaseError.missingFile {
            throw KnowledgeBaseError.missingManifest
        }

        let manifest = try KnowledgeManifest.decode(manifestData)
        var universal: [UniversalPrinciple] = []
        var models: [ModelCard] = []
        var scenes: [SceneCard] = []
        for file in manifest.files {
            let path = file.path
            let data = try readFile(path, under: root, rootFD: rootFD)
            let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
            guard digest.caseInsensitiveCompare(file.sha256) == .orderedSame else {
                throw KnowledgeBaseError.hashMismatch(path)
            }
            guard let text = String(data: data, encoding: .utf8) else {
                throw KnowledgeBaseError.invalidMarkdown(path, "不是 UTF-8")
            }

            let card = try Frontmatter(text, path: path)
            switch path.prefix(while: { $0 != "/" }) {
            case "universal": universal.append(try card.principle())
            case "models": models.append(try card.model())
            default: scenes.append(try card.scene())
            }
        }
        return try KnowledgeBase(manifest: manifest, universal: universal, models: models, scenes: scenes)
    }

    private static func readFile(_ path: String, under root: URL, rootFD: Int32) throws -> Data {
        let url = root.appendingPathComponent(path).resolvingSymlinksInPath()
        let rootPath = root.pathComponents
        guard url.pathComponents.starts(with: rootPath), url.pathComponents.count > rootPath.count else {
            throw KnowledgeBaseError.unsafePath(path)
        }

        // Open the resolved path relative to the pinned root. A link swapped in
        // after resolution must not redirect a subsequent open outside it.
        let components = url.pathComponents.dropFirst(rootPath.count)
        var parentFD = rootFD
        defer { if parentFD != rootFD { close(parentFD) } }
        for component in components.dropLast() {
            let childFD = openat(parentFD, component, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
            guard childFD >= 0 else { throw KnowledgeBaseError.missingFile(path) }
            if parentFD != rootFD { close(parentFD) }
            parentFD = childFD
        }
        guard let name = components.last else { throw KnowledgeBaseError.unsafePath(path) }
        let fileFD = openat(parentFD, name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        guard fileFD >= 0 else {
            throw errno == ELOOP ? KnowledgeBaseError.unsafePath(path) : .missingFile(path)
        }
        let file = FileHandle(fileDescriptor: fileFD, closeOnDealloc: true)
        defer { try? file.close() }
        var info = stat()
        guard fstat(fileFD, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else {
            throw KnowledgeBaseError.missingFile(path)
        }
        return try file.readToEnd() ?? Data()
    }

    public static func loadWithFallback(
        overrideDirectory: URL?,
        fallback: () throws -> KnowledgeBase = { try bundled() }
    ) throws -> KnowledgeBase {
        if let overrideDirectory, let loaded = try? load(from: overrideDirectory) {
            return loaded
        }
        return try fallback()
    }

    public static var defaultCacheDirectory: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("RaincoatPrompt/knowledge", isDirectory: true)
    }

    public static func loadFromEnvironment(
        environment: [String: String] = ProcessInfo.processInfo.environment,
        cacheDirectory: URL = defaultCacheDirectory,
        fallback: () throws -> KnowledgeBase = { try bundled() }
    ) throws -> KnowledgeBase {
        if let override = environmentOverride(environment) { return override }
        if let cached = try? load(from: cacheDirectory) { return cached }
        return try fallback()
    }

    static func environmentOverride(_ environment: [String: String]) -> KnowledgeBase? {
        guard let path = environment["RAINCOAT_PROMPT_KB_DIR"], !path.isEmpty else { return nil }
        return try? load(from: URL(fileURLWithPath: path, isDirectory: true))
    }

    public func universalPrinciples(for mode: RewriteMode) -> [UniversalPrinciple] {
        universal.filter { $0.modes.contains(mode) }
    }

    public func modelCard(for target: AgentTarget, modelLabel: String?) -> ModelCard {
        if let modelLabel {
            let key = ModelLabel.key(modelLabel)
            if let card = models.first(where: { $0.aliases.contains { ModelLabel.key($0) == key } }) {
                return card
            }
        }
        return models.first { $0.agentTargets.contains(target.rawValue) } ?? generalModel
    }

    public func agentTarget(forModelLabel modelLabel: String) -> AgentTarget? {
        let key = ModelLabel.key(modelLabel)
        guard !key.isEmpty,
              let card = models.first(where: { $0.aliases.contains { ModelLabel.key($0) == key } })
        else { return nil }
        return card.agentTargets.compactMap(AgentTarget.init(rawValue:)).first { $0 != .general }
    }

    public func preferredModelAliases(for target: AgentTarget) -> Set<String> {
        guard target != .general,
              let card = models.first(where: { $0.agentTargets.contains(target.rawValue) })
        else { return [] }
        return Set(card.aliases)
    }

    public func scene(id: String) -> SceneCard? {
        scenes.first { $0.id == id }
    }

    public var allKnownModelAliases: [String] {
        Array(Set(models.flatMap(\.aliases))).sorted()
    }
}

// Cards use single-line scalars, JSON arrays and YAML block lists of field objects.
private struct Frontmatter {
    let path: String
    let body: String
    private let values: [String: String]
    private let clarifyingFields: [ClarifyingField]?

    init(_ text: String, path: String) throws {
        self.path = path
        let lines = text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        func invalid(_ detail: String) -> KnowledgeBaseError { .invalidMarkdown(path, detail) }
        guard lines.first == "---", let end = lines.dropFirst().firstIndex(of: "---") else {
            throw invalid("缺少 Frontmatter 分隔符")
        }
        let bodyLines = lines[(end + 1)...].drop(while: { $0.allSatisfy(\.isWhitespace) })
        guard let last = bodyLines.lastIndex(where: { !$0.allSatisfy(\.isWhitespace) }) else {
            throw invalid("缺少正文")
        }
        body = bodyLines[...last].joined(separator: "\n")

        var values: [String: String] = [:]
        var fieldRows: [[String: String]] = []
        var readingFields = false
        for line in lines[1..<end] {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty || trimmed.hasPrefix("#") { continue }
            if line.first?.isWhitespace == true {
                guard readingFields else { throw invalid("意外的缩进行") }
                let row: Substring
                if line.hasPrefix("  - ") {
                    fieldRows.append([:])
                    row = line.dropFirst(4)
                } else if line.hasPrefix("    "), !fieldRows.isEmpty {
                    row = line.dropFirst(4)
                } else {
                    throw invalid("clarifying_fields 对象列表缩进无效")
                }
                let (key, value) = try Self.entry(row, path: path)
                let index = fieldRows.count - 1
                guard fieldRows[index].updateValue(value, forKey: key) == nil else {
                    throw invalid("clarifying_fields 包含重复属性：\(key)")
                }
            } else {
                let (key, value) = try Self.entry(line, path: path)
                guard values.updateValue(value, forKey: key) == nil else {
                    throw invalid("包含重复属性：\(key)")
                }
                readingFields = key == "clarifying_fields" && value.isEmpty
            }
        }
        self.values = values
        if let rawFields = values["clarifying_fields"] {
            let fields: [ClarifyingField]
            if rawFields.isEmpty {
                guard !fieldRows.isEmpty else { throw invalid("clarifying_fields 必须是对象列表或 []") }
                fields = try fieldRows.map {
                    ClarifyingField(
                        key: try Self.scalar($0["key"], key: "clarifying_fields.key", path: path),
                        label: try Self.scalar($0["label"], key: "clarifying_fields.label", path: path),
                        placeholder: try Self.scalar($0["placeholder"], key: "clarifying_fields.placeholder", path: path)
                    )
                }
            } else {
                fields = try Self.json([ClarifyingField].self, rawFields, key: "clarifying_fields", path: path)
            }
            guard fields.count <= 3, Set(fields.map(\.key)).count == fields.count, fields.allSatisfy({
                [$0.key, $0.label, $0.placeholder].allSatisfy { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            }) else { throw invalid("clarifying_fields 必须含至多 3 个完整且不重复的对象") }
            clarifyingFields = fields
        } else {
            clarifyingFields = nil
        }
    }

    private static func entry(_ line: Substring, path: String) throws -> (String, String) {
        guard let colon = line.firstIndex(of: ":") else {
            throw KnowledgeBaseError.invalidMarkdown(path, "Frontmatter 缺少键值分隔符")
        }
        let key = line[..<colon].trimmingCharacters(in: .whitespaces)
        guard !key.isEmpty else { throw KnowledgeBaseError.invalidMarkdown(path, "Frontmatter 属性名为空") }
        return (key, line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces))
    }

    private static func json<T: Decodable>(_ type: T.Type, _ raw: String, key: String, path: String) throws -> T {
        do {
            return try JSONDecoder().decode(type, from: Data(raw.utf8))
        } catch {
            throw KnowledgeBaseError.invalidMarkdown(path, "\(key) 的 JSON 格式无效")
        }
    }

    private static func scalar(_ raw: String?, key: String, path: String) throws -> String {
        guard let raw, !raw.isEmpty else { throw KnowledgeBaseError.invalidMarkdown(path, "缺少 \(key)") }
        let value: String
        if raw.hasPrefix("\"") {
            value = try json(String.self, raw, key: key, path: path)
        } else if raw.hasPrefix("'") {
            guard raw.range(of: #"^'(?:[^']|'')*'$"#, options: .regularExpression) != nil else {
                throw KnowledgeBaseError.invalidMarkdown(path, "\(key) 的引号格式无效")
            }
            value = raw.dropFirst().dropLast().replacingOccurrences(of: "''", with: "'")
        } else if raw.hasPrefix("[") || raw.hasPrefix("{") {
            throw KnowledgeBaseError.invalidMarkdown(path, "\(key) 必须是标量")
        } else {
            value = raw
        }
        guard !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw KnowledgeBaseError.invalidMarkdown(path, "\(key) 为空")
        }
        return value
    }

    private func string(_ key: String) throws -> String {
        try Self.scalar(values[key], key: key, path: path)
    }

    private func strings(_ key: String) throws -> [String] {
        guard let raw = values[key] else { throw KnowledgeBaseError.invalidMarkdown(path, "缺少 \(key)") }
        return try Self.json([String].self, raw, key: key, path: path)
    }

    private func priority() throws -> Int {
        guard let priority = try Int(string("priority")) else {
            throw KnowledgeBaseError.invalidMarkdown(path, "priority 必须是整数")
        }
        return priority
    }

    func principle() throws -> UniversalPrinciple {
        let modes = try strings("modes").map { value in
            guard let mode = RewriteMode(rawValue: value) else {
                throw KnowledgeBaseError.invalidMarkdown(path, "未知模式 \(value)")
            }
            return mode
        }
        return try UniversalPrinciple(
            id: string("id"), title: string("title"), priority: priority(), modes: modes,
            updatedAt: string("updated_at"), sources: strings("sources"), body: body
        )
    }

    func model() throws -> ModelCard {
        try ModelCard(
            id: string("id"), displayName: string("display_name"), aliases: strings("aliases"),
            agentTargets: strings("agent_targets"), modelVersion: string("model_version"),
            updatedAt: string("updated_at"), preferredFormat: string("preferred_format"),
            sources: strings("sources"), body: body
        )
    }

    func scene() throws -> SceneCard {
        guard let clarifyingFields else { throw KnowledgeBaseError.invalidMarkdown(path, "缺少 clarifying_fields") }
        return try SceneCard(
            id: string("id"), displayName: string("display_name"), priority: priority(),
            updatedAt: string("updated_at"), keywords: strings("keywords"),
            clarifyingFields: clarifyingFields, body: body
        )
    }
}
