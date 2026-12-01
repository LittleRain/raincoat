import Foundation
import os
import Testing
@testable import PromptCore

@Test(arguments: [(RewriteMode.fast, "fast", 1024), (.deep, "deep", 1536)])
func apiStreamsSplitUTF8AndSendsModeSpecificRequest(mode: RewriteMode, model: String, maxTokens: Int) async throws {
    let config = apiTestConfig()
    let prompt = try rewriteTestPrompt(mode: mode)
    let key = UUID().uuidString
    let store = InMemorySecretStore()
    store.setSecret(key, for: try config.secretAccount())
    let body = #"""
    : ping

    data: {"choices":[{"delta":{"role":"assistant"}}]}

    data: {"choices":[{"delta":
    data: {"content":"分析"}}]}

    data: {"choices":[{"delta":{"content":"{{待补充：时间范围}}\n<<<SUMMARY>>>\n补充口径。"}}]}

    data: {"choices":[{"delta":{},"finish_reason":"stop"}]}

    data: {"choices":[]}

    data: [DONE]

    """#.replacingOccurrences(of: "\n", with: "\r\n") + "\r\n"
    let bytes = Data(body.utf8)
    let utf8Split = try #require(bytes.firstIndex(of: 0xe5)) + 1
    let received = OSAllocatedUnfairLock(initialState: false)
    let stub = APIStub(chunks: [bytes.prefix(utf8Split), bytes.dropFirst(utf8Split)], finish: false, onRequest: { request in
        let authorizationMatches = request.value(forHTTPHeaderField: "Authorization") == "Bearer \(key)"
        #expect(authorizationMatches)
        #expect(request.httpMethod == "POST")
        #expect(request.value(forHTTPHeaderField: "Accept") == "text/event-stream")
        #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
        #expect(request.url?.absoluteString == config.baseURL + "/chat/completions")
        guard let body = request.httpBody ?? request.httpBodyStream.flatMap(readAPIStubBody),
              let json = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] else {
            Issue.record("Missing JSON request")
            return
        }
        #expect(json["model"] as? String == model)
        #expect(json["max_tokens"] as? Int == maxTokens)
        #expect(json["stream"] as? Bool == true)
        #expect(json["messages"] as? [[String: String]] == [
            ["role": "system", "content": prompt.systemPrompt],
            ["role": "user", "content": prompt.userPrompt]
        ])
        received.withLock { $0 = true }
    })
    try await withAPIStub(config: config, stub: stub) { session in
        let engine = OpenAICompatibleEngine(config: config, secretStore: store, session: session)
        let output = try await collectRewrite(engine, prompt: prompt)
        #expect(output == [
            .delta("分析"), .delta("{{待补充：时间范围}}\n<<<SUMMARY>>>\n补充口径。"),
            .completed(RewriteOutputParser.parse("分析{{待补充：时间范围}}\n<<<SUMMARY>>>\n补充口径。"))
        ])
        #expect(received.withLock { $0 })
    }
}

@Test func normalizesPresetEndpointsAndRejectsCredentialsInURLs() throws {
    let configs: [(OpenAICompatiblePreset, String)] = [
        (.doubaoArk, "https://ark.cn-beijing.volces.com/api/v3/chat/completions"),
        (.deepSeek, "https://api.deepseek.com/v1/chat/completions"),
        (.kimi, "https://api.moonshot.cn/v1/chat/completions"),
        (.openAI, "https://api.openai.com/v1/chat/completions")
    ]
    for (preset, url) in configs {
        let config = OpenAICompatibleConfig(preset: preset, fastModel: "fast", deepModel: "deep")
        #expect(try config.completionURL().absoluteString == url)
        var withEndpoint = config
        withEndpoint.baseURL = url + "// "
        #expect(try withEndpoint.secretAccount() == config.secretAccount())
    }
    var custom = OpenAICompatibleConfig(preset: .custom, baseURL: "HTTPS://LOCALHOST:443/v1/", fastModel: "fast", deepModel: "deep")
    #expect(try custom.completionURL().absoluteString == "https://localhost/v1/chat/completions")
    for badURL in ["", "file:///tmp", "https://user@example.com", "https://example.com/v1?param=x", "https://example.com/#fragment"] {
        custom.baseURL = badURL
        #expect(throws: RewriteEngineError.self) { try custom.completionURL() }
    }
}

@Test(arguments: [401, 403, 429, 500, 503])
func apiReportsHTTPStatus(status: Int) async throws {
    let config = apiTestConfig()
    let store = InMemorySecretStore()
    store.setSecret(UUID().uuidString, for: try config.secretAccount())
    let stub = APIStub(status: status, chunks: [Data("failure payload".utf8)])
    try await withAPIStub(config: config, stub: stub) { session in
        let prompt = try rewriteTestPrompt()
        let engine = OpenAICompatibleEngine(config: config, secretStore: store, session: session)
        await #expect(throws: RewriteEngineError.httpError(statusCode: status)) {
            try await collectRewrite(engine, prompt: prompt)
        }
    }
}

@Test(arguments: [true, false])
func apiStopsTransportOnTimeoutOrCancellation(cancel: Bool) async throws {
    let config = apiTestConfig(timeout: cancel ? 5 : 0.4)
    let store = InMemorySecretStore()
    store.setSecret(UUID().uuidString, for: try config.secretAccount())
    let started = OSAllocatedUnfairLock(initialState: false)
    let stopped = OSAllocatedUnfairLock(initialState: false)
    let stub = APIStub(finish: false, onStop: { stopped.withLock { $0 = true } }) { _ in
        started.withLock { $0 = true }
    }
    try await withAPIStub(config: config, stub: stub) { session in
        let prompt = try rewriteTestPrompt()
        let engine = OpenAICompatibleEngine(config: config, secretStore: store, session: session)
        let consumer = Task { try await collectRewrite(engine, prompt: prompt) }
        defer { consumer.cancel() }
        try #require(await waitForRewriteTestCondition { started.withLock { $0 } })
        if cancel {
            consumer.cancel()
            #expect(try await consumer.value.isEmpty)
        } else {
            await #expect(throws: RewriteEngineError.timedOut) { try await consumer.value }
        }
        #expect(await waitForRewriteTestCondition { stopped.withLock { $0 } })
    }
}

@Test func apiDoesNotRequestWithoutKeyOrWithInvalidConfiguration() async throws {
    var config = apiTestConfig()
    let store = InMemorySecretStore()
    let stub = APIStub(onRequest: { _ in Issue.record("Unexpected network request") })
    try await withAPIStub(config: config, stub: stub) { session in
        let prompt = try rewriteTestPrompt()
        let noKey = OpenAICompatibleEngine(config: config, secretStore: store, session: session)
        await #expect(throws: RewriteEngineError.missingAPIKey) { try await collectRewrite(noKey, prompt: prompt) }
        config.deepModel = ""
        let invalid = OpenAICompatibleEngine(config: config, secretStore: store, session: session)
        await #expect(throws: RewriteEngineError.invalidConfiguration("请填写快速和深度档位的 API 模型。")) {
            try await collectRewrite(invalid, prompt: prompt)
        }
    }
}

@Test(arguments: [
    ("data: [DONE]\n\n", RewriteEngineError.emptyResponse),
    ("data: {[invalid]}\n\n", RewriteEngineError.invalidResponse),
    (#"data: {"choices":[{"delta":{"content":"半句"}}]}"# + "\n\n", RewriteEngineError.invalidResponse)
])
func apiRejectsEmptyMalformedAndTruncatedStream(body: String, expected: RewriteEngineError) async throws {
    let config = apiTestConfig()
    let store = InMemorySecretStore()
    store.setSecret(UUID().uuidString, for: try config.secretAccount())
    try await withAPIStub(config: config, stub: APIStub(chunks: [Data(body.utf8)])) { session in
        let prompt = try rewriteTestPrompt()
        let engine = OpenAICompatibleEngine(config: config, secretStore: store, session: session)
        await #expect(throws: expected) { try await collectRewrite(engine, prompt: prompt) }
    }
}

@Test func enginePreferencesPersistSeparatelyFromEndpointSecrets() throws {
    let suite = "raincoat-prompt-tests.\(UUID())"
    let defaults = try #require(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    #expect(EnginePreferences.load(from: defaults) == .init())

    let config = apiTestConfig()
    let prefs = EnginePreferences(preferredEngine: .openAICompatible, cliModels: ["claudeCLI": "fast"], openAICompatible: config)
    let secrets = InMemorySecretStore()
    let key = UUID().uuidString
    let endpoint = try config.secretAccount()
    secrets.setSecret(key, for: endpoint)
    try prefs.save(to: defaults)
    #expect(EnginePreferences.load(from: defaults) == prefs)
    let saved = try #require(defaults.data(forKey: "rewriteEnginePreferences"))
    #expect(saved.range(of: Data(key.utf8)) == nil)
    let isolated = InMemorySecretStore()
    #expect(isolated.secret(for: endpoint) == nil)
    #expect(secrets.secret(for: try apiTestConfig().secretAccount()) == nil)
    let replacement = UUID().uuidString
    secrets.setSecret(replacement, for: endpoint)
    #expect(secrets.secret(for: endpoint) == replacement)
    secrets.removeSecret(for: endpoint)
    #expect(secrets.secret(for: endpoint) == nil)
    #expect(EnginePreferences.load(from: defaults) == prefs)
}

private func apiTestConfig(timeout: TimeInterval = 5) -> OpenAICompatibleConfig {
    OpenAICompatibleConfig(
        preset: .custom, baseURL: "https://rewrite-test.invalid/\(UUID())",
        fastModel: "fast", deepModel: "deep", timeoutSeconds: timeout
    )
}

private struct APIStub: Sendable {
    var status: Int = 200
    var chunks: [Data] = []
    var finish = true
    var onStop: @Sendable () -> Void = {}
    var onRequest: @Sendable (URLRequest) -> Void = { _ in }
}

private func withAPIStub(
    config: OpenAICompatibleConfig, stub: APIStub, operation: (URLSession) async throws -> Void
) async throws {
    let url = try config.completionURL()
    RewriteURLProtocol.stubs.withLock { $0[url] = stub }
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [RewriteURLProtocol.self]
    let session = URLSession(configuration: configuration)
    defer {
        session.invalidateAndCancel()
        RewriteURLProtocol.stubs.withLock { _ = $0.removeValue(forKey: url) }
    }
    try await operation(session)
}

private final class RewriteURLProtocol: URLProtocol, @unchecked Sendable {
    static let stubs = OSAllocatedUnfairLock(initialState: [URL: APIStub]())

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url, let stub = Self.stubs.withLock({ $0[url] }),
              let response = HTTPURLResponse(url: url, statusCode: stub.status, httpVersion: "HTTP/1.1",
                                             headerFields: ["Content-Type": "text/event-stream"]) else {
            client?.urlProtocol(self, didFailWithError: URLError(.resourceUnavailable))
            return
        }
        stub.onRequest(request)
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        for chunk in stub.chunks { client?.urlProtocol(self, didLoad: chunk) }
        if stub.finish { client?.urlProtocolDidFinishLoading(self) }
    }

    override func stopLoading() {
        guard let url = request.url else { return }
        let callback = Self.stubs.withLock { $0[url]?.onStop }
        callback?()
    }
}

private func readAPIStubBody(_ stream: InputStream) -> Data? {
    stream.open()
    defer { stream.close() }
    var body = Data()
    var buffer = [UInt8](repeating: 0, count: 4096)
    while true {
        let count = stream.read(&buffer, maxLength: buffer.count)
        if count < 0 { return nil }
        if count == 0 { return body }
        body.append(contentsOf: buffer.prefix(count))
    }
}
