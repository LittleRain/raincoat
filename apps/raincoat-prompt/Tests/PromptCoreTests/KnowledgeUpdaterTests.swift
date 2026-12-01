import CryptoKit
import Foundation
import os
import Testing
@testable import PromptCore

@Test @MainActor func installsNewerKnowledgeAndReplacesExistingDirectory() async throws {
    let fixture = try UpdateFixture()
    defer { fixture.cleanUp() }
    let current = try KnowledgeBase.bundled()
    try fixture.stub(version: "1.9.9")
    let updater = fixture.makeUpdater()
    #expect(await updater.checkForUpdate(current: current)?.version == "1.9.9")
    #expect(try KnowledgeBase.load(from: fixture.cache).version == "1.9.9")

    let marker = fixture.cache.appendingPathComponent("old-file")
    try Data().write(to: marker)
    try fixture.stub(version: "1.10.0-rc.2")
    #expect(await updater.checkForUpdate(current: current, force: true)?.version == "1.10.0-rc.2")
    #expect(try KnowledgeBase.load(from: fixture.cache).version == "1.10.0-rc.2")
    #expect(!FileManager.default.fileExists(atPath: marker.path))

    for version in ["1.10.0-rc.1", "1.10.0-rc.2+build.5"] {
        try fixture.stub(version: version)
        #expect(await updater.checkForUpdate(current: current, force: true) == nil)
        #expect(fixture.requests == ["manifest.json"])
    }

    for version in ["1.10.0-rc.10", "1.10.0"] {
        try fixture.stub(version: version)
        #expect(await updater.checkForUpdate(current: current, force: true)?.version == version)
        #expect(try KnowledgeBase.load(from: fixture.cache).version == version)
    }
    #expect(try fixture.children() == ["knowledge"])
}

@Test @MainActor func ignoresEqualLowerAndInvalidRemoteVersionsBeforeDownloadingCards() async throws {
    let fixture = try UpdateFixture()
    defer { fixture.cleanUp() }
    let current = try KnowledgeBase.bundled()
    let updater = fixture.makeUpdater()

    for version in [current.version, current.version + "+changed", "1.0.0", "1.0.1-rc.2", "2.0", "2.01.0", "2.0.0-a.01", "2.0.0+"] {
        try fixture.stub(version: version)
        #expect(await updater.checkForUpdate(current: current, force: true) == nil)
        #expect(fixture.requests == ["manifest.json"])
    }
    #expect(try fixture.children().isEmpty)
}

@Test @MainActor func checksAtMostDailyUnlessForced() async throws {
    let fixture = try UpdateFixture()
    defer { fixture.cleanUp() }
    let date = Date(timeIntervalSince1970: 10_000)
    let clock = OSAllocatedUnfairLock(initialState: date)
    let now: @Sendable () -> Date = { clock.withLock { $0 } }
    let current = try KnowledgeBase.bundled()
    try fixture.stub(version: current.version)
    let updater = fixture.makeUpdater(now: now)
    #expect(await updater.checkForUpdate(current: current) == nil)
    #expect(fixture.requests == ["manifest.json"])

    clock.withLock { $0 = date.addingTimeInterval(86_399) }
    let relaunched = fixture.makeUpdater(now: now)
    #expect(await relaunched.checkForUpdate(current: current) == nil)
    #expect(fixture.requests == ["manifest.json"])

    clock.withLock { $0 = date.addingTimeInterval(86_400) }
    #expect(await relaunched.checkForUpdate(current: current) == nil)
    #expect(fixture.requests.count == 2)
    #expect(await relaunched.checkForUpdate(current: current, force: true) == nil)
    #expect(fixture.requests.count == 3)
}

private enum InvalidUpdate: String, CaseIterable {
    case hash, missing, markdown, unsafePath, oversized, transport
}

@Test(arguments: InvalidUpdate.allCases) @MainActor
private func rejectsBadDownloadAndPreservesCache(failure: InvalidUpdate) async throws {
    let fixture = try UpdateFixture()
    defer { fixture.cleanUp() }
    let current = try KnowledgeBase.bundled()
    let updater = fixture.makeUpdater()
    try fixture.stub(version: "2.0.0")
    try #require(await updater.checkForUpdate(current: current)?.version == "2.0.0")
    let file = fixture.cache.appendingPathComponent("models/general.md")
    let before = try Data(contentsOf: file)

    try fixture.stub(version: "3.0.0", failure: failure)
    #expect(await updater.checkForUpdate(current: current, force: true) == nil)
    #expect(fixture.requests.contains("manifest.json"))
    if failure == .unsafePath { #expect(fixture.requests == ["manifest.json"]) }
    else { #expect(fixture.requests.contains("models/general.md")) }
    #expect(try KnowledgeBase.load(from: fixture.cache).version == "2.0.0")
    #expect(try Data(contentsOf: file) == before)
    #expect(try fixture.children() == ["knowledge"])
}

@Test @MainActor func loadsEnvironmentOverrideBeforeCacheAndFallsBackOnCorruption() async throws {
    let fixture = try UpdateFixture()
    defer { fixture.cleanUp() }
    let baseline = try KnowledgeBase.bundled()
    try fixture.stub(version: "2.0.0")
    try #require(await fixture.makeUpdater().checkForUpdate(current: baseline) != nil)

    let override = fixture.root.appendingPathComponent("local")
    try FileManager.default.copyItem(at: fixture.cache, to: override)
    let manifest = override.appendingPathComponent("manifest.json")
    let data = try Data(contentsOf: manifest)
    let text = try #require(String(data: data, encoding: .utf8))
    try Data(text.replacingOccurrences(of: "2.0.0", with: "0.9.0").utf8).write(to: manifest)
    let environment = ["RAINCOAT_PROMPT_KB_DIR": override.path]
    func load() throws -> String {
        try KnowledgeBase.loadFromEnvironment(environment: environment, cacheDirectory: fixture.cache).version
    }
    #expect(try load() == "0.9.0")
    try FileManager.default.removeItem(at: manifest)
    #expect(try load() == "2.0.0")
    try Data().write(to: fixture.cache.appendingPathComponent("models/general.md"))
    #expect(try load() == baseline.version)
}

@Test @MainActor func disablesInvalidRemoteAddressesWithoutRequesting() async throws {
    let fixture = try UpdateFixture()
    defer { fixture.cleanUp() }
    let current = try KnowledgeBase.bundled()
    try fixture.stub(version: "2.0.0")
    for address in ["", " OFF ", "file:///tmp/knowledge", "https://user@knowledge.invalid"] {
        #expect(KnowledgeUpdater.configuredRemoteURL(environment: ["RAINCOAT_PROMPT_KB_REMOTE_URL": address]) == nil)
    }
    let disabled = KnowledgeUpdater(remoteBaseURL: nil, cacheDirectory: fixture.cache,
                                    session: fixture.session, userDefaults: fixture.defaults)
    let fileURL = KnowledgeUpdater(remoteBaseURL: fixture.cache, cacheDirectory: fixture.cache,
                                   session: fixture.session, userDefaults: fixture.defaults)
    #expect(await disabled.checkForUpdate(current: current, force: true) == nil)
    #expect(await fileURL.checkForUpdate(current: current, force: true) == nil)
    #expect(fixture.requests.isEmpty)
}

@Test @MainActor func followsOnlySameOriginRedirects() async throws {
    let fixture = try UpdateFixture()
    defer { fixture.cleanUp() }
    let current = try KnowledgeBase.bundled()
    let updater = fixture.makeUpdater()
    for address in ["https://other.knowledge.invalid/manifest.json", "file:///tmp/manifest.json"] {
        let redirect = try #require(URL(string: address))
        try fixture.stub(version: "2.0.0", redirect: redirect)
        #expect(await updater.checkForUpdate(current: current, force: true) == nil)
        #expect(fixture.requests == ["manifest.json"])
        #expect(try fixture.children().isEmpty)
    }
    let redirect = fixture.remote.appendingPathComponent("relocated.json")
    try fixture.stub(version: "2.0.0", redirect: redirect)
    #expect(await updater.checkForUpdate(current: current, force: true)?.version == "2.0.0")
    #expect(Array(fixture.requests.prefix(2)) == ["manifest.json", "relocated.json"])
}

@MainActor
private struct UpdateFixture {
    let root: URL
    let cache: URL
    let remote: URL
    let suite: String
    let defaults: UserDefaults
    let session: URLSession

    init() throws {
        let token = UUID().uuidString.lowercased()
        suite = "raincoat.knowledge-tests.\(token)"
        defaults = try #require(UserDefaults(suiteName: suite))
        remote = try #require(URL(string: "https://\(token).knowledge.invalid/"))
        root = FileManager.default.temporaryDirectory.appendingPathComponent(token, isDirectory: true)
        cache = root.appendingPathComponent("knowledge", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [KnowledgeURLProtocol.self]
        session = URLSession(configuration: config)
    }

    var requests: [String] {
        KnowledgeURLProtocol.stubs.withLock { $0[remote.host ?? ""]?.requests ?? [] }
    }

    func children() throws -> [String] {
        try FileManager.default.contentsOfDirectory(atPath: root.path).sorted()
    }

    func makeUpdater(now: @escaping @Sendable () -> Date = { .now }) -> KnowledgeUpdater {
        KnowledgeUpdater(remoteBaseURL: remote, cacheDirectory: cache, session: session,
                         userDefaults: defaults, now: now)
    }

    func stub(version: String, failure: InvalidUpdate? = nil, redirect: URL? = nil) throws {
        let source = try #require(Bundle.module.resourceURL).appendingPathComponent("knowledge")
        let manifestData = try Data(contentsOf: source.appendingPathComponent("manifest.json"))
        var manifest = try #require(JSONSerialization.jsonObject(with: manifestData) as? [String: Any])
        var files = try #require(manifest["files"] as? [[String: String]])
        let testPath = "models/general.md"
        var responses: [String: Data] = [:]
        for index in files.indices {
            let path = try #require(files[index]["path"])
            let data = try Data(contentsOf: source.appendingPathComponent(path))
            responses[path] = data
            if path != testPath { continue }
            switch failure {
            case .hash: responses[path] = Data("tampered".utf8)
            case .missing, .transport: responses[path] = nil
            case .markdown:
                let invalid = Data("invalid frontmatter".utf8)
                responses[path] = invalid
                files[index]["sha256"] = SHA256.hash(data: invalid).map { String(format: "%02x", $0) }.joined()
            case .unsafePath: files[index]["path"] = "models/../../escape.md"
            case .oversized: responses[path] = Data(repeating: 0x61, count: 1_048_577)
            case nil: break
            }
        }
        manifest["version"] = version
        manifest["files"] = files
        let manifestBytes = try JSONSerialization.data(withJSONObject: manifest)
        responses["manifest.json"] = manifestBytes
        responses["relocated.json"] = manifestBytes
        let host = try #require(remote.host)
        let badTransport = failure == .transport ? testPath : nil
        let stub = KnowledgeURLProtocol.Stub(responses: responses, badTransport: badTransport, redirect: redirect)
        KnowledgeURLProtocol.stubs.withLock { $0[host] = stub }
    }

    func cleanUp() {
        session.invalidateAndCancel()
        defaults.removePersistentDomain(forName: suite)
        KnowledgeURLProtocol.stubs.withLock { _ = $0.removeValue(forKey: remote.host ?? "") }
        try? FileManager.default.removeItem(at: root)
    }
}

private final class KnowledgeURLProtocol: URLProtocol, @unchecked Sendable {
    struct Stub {
        let responses: [String: Data]
        let badTransport: String?
        let redirect: URL?
        var requests: [String] = []
    }

    static let stubs = OSAllocatedUnfairLock(initialState: [String: Stub]())
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url, let host = url.host else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        let path = String(url.path.dropFirst())
        let stub = Self.stubs.withLock { stubs in
            stubs[host]?.requests.append(path)
            return stubs[host]
        }
        guard let stub, stub.badTransport != path else {
            client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet))
            return
        }
        if path == "manifest.json", let redirect = stub.redirect {
            let response = HTTPURLResponse(url: url, statusCode: 302, httpVersion: "HTTP/1.1",
                                           headerFields: ["Location": redirect.absoluteString])!
            client?.urlProtocol(self, wasRedirectedTo: URLRequest(url: redirect), redirectResponse: response)
            client?.urlProtocolDidFinishLoading(self)
            return
        }
        let data = stub.responses[path]
        let status = data == nil ? 404 : 200
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        if let data { client?.urlProtocol(self, didLoad: data) }
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
