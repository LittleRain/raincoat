import Foundation
import LocalAuthentication
import os
import Security

public enum OpenAICompatiblePreset: String, Codable, Sendable, CaseIterable {
    case doubaoArk, deepSeek, kimi, openAI, custom

    public var defaultBaseURL: String? {
        switch self {
        case .doubaoArk: "https://ark.cn-beijing.volces.com/api/v3"
        case .deepSeek: "https://api.deepseek.com/v1"
        case .kimi: "https://api.moonshot.cn/v1"
        case .openAI: "https://api.openai.com/v1"
        case .custom: nil
        }
    }
}

public struct OpenAICompatibleConfig: Codable, Equatable, Sendable {
    public var preset: OpenAICompatiblePreset
    public var baseURL: String
    public var fastModel: String
    public var deepModel: String
    public var timeoutSeconds: TimeInterval

    public init(
        preset: OpenAICompatiblePreset,
        baseURL: String? = nil,
        fastModel: String,
        deepModel: String,
        timeoutSeconds: TimeInterval = 180
    ) {
        self.preset = preset
        self.baseURL = baseURL ?? preset.defaultBaseURL ?? ""
        self.fastModel = fastModel
        self.deepModel = deepModel
        self.timeoutSeconds = timeoutSeconds
    }

    public func completionURL() throws -> URL {
        guard var parts = URLComponents(string: baseURL.trimmingCharacters(in: .whitespacesAndNewlines)),
              let scheme = parts.scheme?.lowercased(), scheme == "https" || scheme == "http",
              let host = parts.host?.lowercased(), !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil else {
            throw RewriteEngineError.invalidConfiguration("API 地址应为不含凭据、查询参数或片段的 HTTP(S) URL。")
        }
        parts.scheme = scheme
        parts.host = host
        if (scheme == "https" && parts.port == 443) || (scheme == "http" && parts.port == 80) {
            parts.port = nil
        }
        var path = parts.percentEncodedPath
        while path.hasSuffix("/") { path.removeLast() }
        if !path.hasSuffix("/chat/completions") { path += "/chat/completions" }
        parts.percentEncodedPath = path
        guard let url = parts.url else {
            throw RewriteEngineError.invalidConfiguration("API 地址无法解析。")
        }
        return url.standardized
    }

    /// Scope credentials to the normalized endpoint, including its path.
    public func secretAccount() throws -> String {
        try completionURL().absoluteString
    }

    public func validateModelsAndTimeout() throws {
        guard !model(for: .fast).isEmpty, !model(for: .deep).isEmpty else {
            throw RewriteEngineError.invalidConfiguration("请填写快速和深度档位的 API 模型。")
        }
        guard timeoutSeconds.isFinite, timeoutSeconds > 0, timeoutSeconds <= Double(Int32.max) else {
            throw RewriteEngineError.invalidConfiguration("API 超时秒数无效。")
        }
    }

    func model(for mode: RewriteMode) -> String {
        (mode == .fast ? fastModel : deepModel).trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

public struct EnginePreferences: Codable, Equatable, Sendable {
    public var preferredEngine: RewriteEngineID?
    public var cliModels: [String: String]
    public var openAICompatible: OpenAICompatibleConfig?

    public init(
        preferredEngine: RewriteEngineID? = nil,
        cliModels: [String: String] = [:],
        openAICompatible: OpenAICompatibleConfig? = nil
    ) {
        self.preferredEngine = preferredEngine
        self.cliModels = cliModels
        self.openAICompatible = openAICompatible
    }

    private static let storageKey = "rewriteEnginePreferences"

    public static func load(from defaults: UserDefaults = .standard) -> Self {
        guard let data = defaults.data(forKey: storageKey),
              let preferences = try? JSONDecoder().decode(Self.self, from: data) else { return .init() }
        return preferences
    }

    public func save(to defaults: UserDefaults = .standard) throws {
        defaults.set(try JSONEncoder().encode(self), forKey: Self.storageKey)
    }
}

public protocol SecretStore: Sendable {
    func secret(for account: String) throws -> String?
    func setSecret(_ value: String, for account: String) throws
    func removeSecret(for account: String) throws
}

public struct KeychainSecretStore: SecretStore {
    private let service: String

    public init(service: String = "io.raincoat.prompt.rewrite") {
        self.service = service
    }

    public func secret(for account: String) throws -> String? {
        var query = item(for: account)
        let context = LAContext()
        context.interactionNotAllowed = true
        query[kSecUseAuthenticationContext as String] = context
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        try check(status)
        guard let data = result as? Data, let secret = String(data: data, encoding: .utf8) else {
            throw KeychainError(status: errSecDecode)
        }
        return secret
    }

    public func setSecret(_ value: String, for account: String) throws {
        let query = item(for: account)
        let data = Data(value.utf8)
        var newItem = query
        newItem[kSecValueData as String] = data
        let status = SecItemAdd(newItem as CFDictionary, nil)
        if status == errSecDuplicateItem {
            try check(SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary))
        } else {
            try check(status)
        }
    }

    public func removeSecret(for account: String) throws {
        let status = SecItemDelete(item(for: account) as CFDictionary)
        if status != errSecItemNotFound { try check(status) }
    }

    private func item(for account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
    }

    private func check(_ status: OSStatus) throws {
        if status != errSecSuccess { throw KeychainError(status: status) }
    }

    private struct KeychainError: LocalizedError {
        let status: OSStatus
        var errorDescription: String? { "无法访问改写引擎的 Keychain 凭据（\(status)）。" }
    }
}

public final class InMemorySecretStore: SecretStore {
    private let secrets = OSAllocatedUnfairLock(initialState: [String: String]())

    public init() {}

    public func secret(for account: String) -> String? {
        secrets.withLock { $0[account] }
    }

    public func setSecret(_ value: String, for account: String) {
        secrets.withLock { $0[account] = value }
    }

    public func removeSecret(for account: String) {
        secrets.withLock { _ = $0.removeValue(forKey: account) }
    }
}
