import Foundation

public struct OpenAICompatibleEngine: RewriteEngine {
    public let id = RewriteEngineID.openAICompatible
    private let config: OpenAICompatibleConfig
    private let secretStore: any SecretStore
    private let session: URLSession

    public init(
        config: OpenAICompatibleConfig,
        secretStore: any SecretStore = KeychainSecretStore(),
        session: URLSession = .shared
    ) {
        self.config = config
        self.secretStore = secretStore
        self.session = session
    }

    public func streamRewrite(_ metaPrompt: MetaPrompt) -> AsyncThrowingStream<RewriteStreamEvent, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    let request = try makeRequest(metaPrompt)
                    let text = try await withThrowingTaskGroup(of: String.self) { group in
                        group.addTask { try await receive(request, continuation: continuation) }
                        group.addTask {
                            try await Task.sleep(for: .seconds(config.timeoutSeconds))
                            throw RewriteEngineError.timedOut
                        }
                        defer { group.cancelAll() }
                        guard let result = try await group.next() else { throw RewriteEngineError.emptyResponse }
                        return result
                    }
                    try Task.checkCancellation()
                    continuation.yield(try completedRewrite(text))
                    continuation.finish()
                } catch is CancellationError {
                    continuation.finish(throwing: RewriteEngineError.cancelled)
                } catch let error as URLError {
                    switch error.code {
                    case .timedOut: continuation.finish(throwing: RewriteEngineError.timedOut)
                    case .cancelled: continuation.finish(throwing: RewriteEngineError.cancelled)
                    default: continuation.finish(throwing: RewriteEngineError.transportFailed(code: error.errorCode))
                    }
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    public static func isValidAPIKey(_ value: String) -> Bool {
        !value.isEmpty && value.utf8.allSatisfy { (33...126).contains($0) }
    }

    private func makeRequest(_ metaPrompt: MetaPrompt) throws -> URLRequest {
        try Task.checkCancellation()
        let url = try config.completionURL()
        try config.validateModelsAndTimeout()
        guard let key = try secretStore.secret(for: url.absoluteString), !key.isEmpty else {
            throw RewriteEngineError.missingAPIKey
        }
        guard Self.isValidAPIKey(key) else {
            throw RewriteEngineError.invalidConfiguration("API Key 格式无效。")
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: config.timeoutSeconds)
        request.httpMethod = "POST"
        request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.httpBody = try JSONEncoder().encode(ChatRequest(
            model: config.model(for: metaPrompt.mode),
            messages: [
                .init(role: "system", content: metaPrompt.systemPrompt),
                .init(role: "user", content: metaPrompt.userPrompt)
            ],
            max_tokens: metaPrompt.mode == .fast ? 1024 : 1536
        ))
        return request
    }

    private func receive(
        _ request: URLRequest,
        continuation: AsyncThrowingStream<RewriteStreamEvent, Error>.Continuation
    ) async throws -> String {
        let (bytes, response) = try await session.bytes(for: request, delegate: RejectRedirects())
        defer { bytes.task.cancel() }
        guard let http = response as? HTTPURLResponse else { throw RewriteEngineError.invalidResponse }
        guard (200...299).contains(http.statusCode) else {
            throw RewriteEngineError.httpError(statusCode: http.statusCode)
        }

        var text = ""
        var stream = SSEDecoder()
        for try await byte in bytes {
            try Task.checkCancellation()
            if let event = try stream.consume(byte) {
                if event == .end { return text }
                if case .text(let delta) = event {
                    text += delta
                    continuation.yield(.delta(delta))
                }
            }
        }
        // Some compatible servers close after finish_reason without a DONE record.
        if let event = try stream.finish() {
            if event == .end { return text }
            if case .text(let delta) = event {
                text += delta
                continuation.yield(.delta(delta))
            }
        }
        guard stream.sawFinishReason else { throw RewriteEngineError.invalidResponse }
        return text
    }

    private struct ChatRequest: Encodable {
        struct Message: Encodable {
            let role: String
            let content: String
        }

        let model: String
        let messages: [Message]
        let max_tokens: Int
        let stream = true
    }
}

private final class RejectRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

private struct SSEDecoder {
    enum Event: Equatable {
        case text(String), end
    }

    private struct Chunk: Decodable {
        struct Choice: Decodable {
            struct Delta: Decodable {
                let content: String?
            }

            let delta: Delta?
            let finish_reason: String?
        }

        let choices: [Choice]
    }

    private var line: [UInt8] = []
    private var dataLines: [String] = []
    private var afterCR = false
    private(set) var sawFinishReason = false

    mutating func consume(_ byte: UInt8) throws -> Event? {
        let isCRLF = byte == 10 && afterCR
        afterCR = byte == 13
        if isCRLF { return nil }
        if byte == 10 || byte == 13 { return try finishLine() }
        line.append(byte)
        return nil
    }

    mutating func finish() throws -> Event? {
        if !line.isEmpty, let event = try finishLine() { return event }
        return try dispatch()
    }

    private mutating func finishLine() throws -> Event? {
        if line.isEmpty { return try dispatch() }
        let value = String(decoding: line, as: UTF8.self)
        line.removeAll(keepingCapacity: true)
        if value.hasPrefix("data:") {
            var data = value.dropFirst(5)
            if data.first == " " { data = data.dropFirst() }
            dataLines.append(String(data))
        }
        return nil
    }

    private mutating func dispatch() throws -> Event? {
        guard !dataLines.isEmpty else { return nil }
        let raw = dataLines.joined(separator: "\n")
        dataLines.removeAll(keepingCapacity: true)
        let payload = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if payload.isEmpty { return nil }
        if payload == "[DONE]" { return .end }
        guard let chunk = try? JSONDecoder().decode(Chunk.self, from: Data(payload.utf8)) else {
            throw RewriteEngineError.invalidResponse
        }
        guard let choice = chunk.choices.first else { return nil }
        if choice.finish_reason != nil { sawFinishReason = true }
        guard let text = choice.delta?.content, !text.isEmpty else { return nil }
        return .text(text)
    }
}
