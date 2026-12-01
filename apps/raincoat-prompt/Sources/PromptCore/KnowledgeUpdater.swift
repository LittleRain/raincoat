import Darwin
import Foundation

@MainActor
public final class KnowledgeUpdater {
    private static let lastCheckKey = "knowledgeLastUpdateCheck"
    private let remoteBaseURL: URL?
    private let cacheDirectory: URL
    private let session: URLSession
    private let userDefaults: UserDefaults
    private let now: @Sendable () -> Date
    private var isChecking = false

    public init(
        remoteBaseURL: URL? = KnowledgeUpdater.configuredRemoteURL(),
        cacheDirectory: URL = KnowledgeBase.defaultCacheDirectory,
        session: URLSession = URLSession(configuration: .ephemeral),
        userDefaults: UserDefaults = .standard,
        now: @escaping @Sendable () -> Date = { .now }
    ) {
        self.remoteBaseURL = remoteBaseURL
        self.cacheDirectory = cacheDirectory
        self.session = session
        self.userDefaults = userDefaults
        self.now = now
    }

    public nonisolated static func configuredRemoteURL(
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) -> URL? {
        let address = environment["RAINCOAT_PROMPT_KB_REMOTE_URL"]?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            ?? "https://raw.githubusercontent.com/LittleRain/raincoat/main/apps/raincoat-prompt/Sources/PromptCore/Resources/knowledge/"
        guard !address.isEmpty, address.lowercased() != "off", let url = URL(string: address),
              WebOrigin(url) != nil, url.query == nil, url.fragment == nil else { return nil }
        return url
    }

    public func checkForUpdate(current: KnowledgeBase, force: Bool = false) async -> KnowledgeBase? {
        guard !isChecking, let remoteBaseURL, let origin = WebOrigin(remoteBaseURL),
              remoteBaseURL.query == nil, remoteBaseURL.fragment == nil,
              cacheDirectory.isFileURL, let currentVersion = SemanticVersion(current.version) else { return nil }
        let date = now()
        if !force, let last = userDefaults.object(forKey: Self.lastCheckKey) as? Date,
           date >= last, date.timeIntervalSince(last) < 24 * 60 * 60 { return nil }
        isChecking = true
        userDefaults.set(date, forKey: Self.lastCheckKey)
        defer { isChecking = false }
        return try? await Self.download(
            from: remoteBaseURL, origin: origin, over: currentVersion, to: cacheDirectory, session: session
        )
    }

    private nonisolated static func download(
        from remote: URL, origin: WebOrigin, over current: SemanticVersion, to cache: URL, session: URLSession
    ) async throws -> KnowledgeBase? {
        let data = try await fetch(remote.appendingPathComponent("manifest.json"), origin: origin, session: session)
        let manifest = try KnowledgeManifest.decode(data)
        guard let version = SemanticVersion(manifest.version), version > current,
              !manifest.files.isEmpty, manifest.files.count <= 128 else { return nil }

        func isNewerThanCache() -> Bool {
            guard let installed = (try? KnowledgeBase.load(from: cache)).flatMap({ SemanticVersion($0.version) })
            else { return true }
            return version > installed
        }
        guard isNewerThanCache() else { return nil }

        let fm = FileManager.default
        let parent = cache.deletingLastPathComponent()
        try fm.createDirectory(at: parent, withIntermediateDirectories: true)
        let staging = parent.appendingPathComponent(".knowledge-\(UUID())", isDirectory: true)
        try fm.createDirectory(at: staging, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? fm.removeItem(at: staging) }
        try data.write(to: staging.appendingPathComponent("manifest.json"))
        for file in manifest.files {
            let contents = try await fetch(remote.appendingPathComponent(file.path), origin: origin, session: session)
            let destination = staging.appendingPathComponent(file.path)
            try fm.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
            try contents.write(to: destination)
        }
        let verified = try KnowledgeBase.load(from: staging)
        try Task.checkCancellation()

        // Serialize the final version check and exchange across app instances.
        let lock = open(parent.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC)
        guard lock >= 0 else { return nil }
        defer { close(lock) }
        guard flock(lock, LOCK_EX | LOCK_NB) == 0, isNewerThanCache() else { return nil }

        // Both names are siblings. An exchange leaves the old directory at the staging name for cleanup.
        if renameatx_np(AT_FDCWD, staging.path, AT_FDCWD, cache.path, UInt32(RENAME_EXCL)) != 0 {
            guard errno == EEXIST,
                  renameatx_np(AT_FDCWD, staging.path, AT_FDCWD, cache.path, UInt32(RENAME_SWAP)) == 0
            else { return nil }
        }
        return verified
    }

    private nonisolated static func fetch(_ url: URL, origin: WebOrigin, session: URLSession) async throws -> Data {
        let limit = 1_048_576
        let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        let (bytes, response) = try await session.bytes(for: request, delegate: SameOriginRedirects(origin: origin))
        defer { bytes.task.cancel() }
        guard let http = response as? HTTPURLResponse, http.statusCode == 200,
              http.url.flatMap(WebOrigin.init) == origin else { throw URLError(.badServerResponse) }
        guard http.expectedContentLength <= limit else { throw URLError(.dataLengthExceedsMaximum) }
        var data = Data()
        for try await byte in bytes {
            try Task.checkCancellation()
            guard data.count < limit else { throw URLError(.dataLengthExceedsMaximum) }
            data.append(byte)
        }
        return data
    }
}

private struct WebOrigin: Equatable, Sendable {
    let scheme: String
    let host: String
    let port: Int

    init?(_ url: URL) {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = url.host?.lowercased(), !host.isEmpty,
              url.user == nil, url.password == nil else { return nil }
        self.scheme = scheme
        self.host = host
        port = url.port ?? (scheme == "https" ? 443 : 80)
    }
}

private final class SameOriginRedirects: NSObject, URLSessionTaskDelegate {
    let origin: WebOrigin

    init(origin: WebOrigin) { self.origin = origin }

    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(request.url.flatMap(WebOrigin.init) == origin ? request : nil)
    }
}

private struct SemanticVersion: Comparable, Sendable {
    private let core: [Substring]
    private let prerelease: [Substring]

    init?(_ text: String) {
        let build = text.split(separator: "+", omittingEmptySubsequences: false)
        guard build.count <= 2, build.dropFirst().allSatisfy({ Self.identifiers($0) != nil }) else { return nil }
        let parts = build[0].split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
        let core = parts[0].split(separator: ".", omittingEmptySubsequences: false)
        guard core.count == 3, core.allSatisfy(Self.isCanonicalNumber) else { return nil }
        if parts.count == 2 {
            guard let tags = Self.identifiers(parts[1]),
                  tags.allSatisfy({ !Self.isNumber($0) || Self.isCanonicalNumber($0) }) else { return nil }
            prerelease = tags
        } else {
            prerelease = []
        }
        self.core = core
    }

    static func < (lhs: Self, rhs: Self) -> Bool {
        for (a, b) in zip(lhs.core, rhs.core) where a != b {
            return numericLess(a, b)
        }
        if lhs.prerelease.isEmpty || rhs.prerelease.isEmpty {
            return !lhs.prerelease.isEmpty && rhs.prerelease.isEmpty
        }
        for (a, b) in zip(lhs.prerelease, rhs.prerelease) where a != b {
            switch (isNumber(a), isNumber(b)) {
            case (true, true): return numericLess(a, b)
            case (true, false): return true
            case (false, true): return false
            case (false, false): return a < b
            }
        }
        return lhs.prerelease.count < rhs.prerelease.count
    }

    private static func identifiers(_ text: Substring) -> [Substring]? {
        let tags = text.split(separator: ".", omittingEmptySubsequences: false)
        guard tags.allSatisfy({ !$0.isEmpty && $0.utf8.allSatisfy {
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45
        } }) else { return nil }
        return tags
    }

    private static func isNumber(_ text: Substring) -> Bool {
        !text.isEmpty && text.utf8.allSatisfy { (48...57).contains($0) }
    }

    private static func isCanonicalNumber(_ text: Substring) -> Bool {
        isNumber(text) && (text.count == 1 || text.first != "0")
    }

    private static func numericLess(_ lhs: Substring, _ rhs: Substring) -> Bool {
        (lhs.count, lhs) < (rhs.count, rhs)
    }
}
