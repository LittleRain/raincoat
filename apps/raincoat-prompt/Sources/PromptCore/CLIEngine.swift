import Darwin
import Foundation
import os

public struct CLIEngine: RewriteEngine {
    public let id: RewriteEngineID
    private let executableURL: URL
    private let model: String?
    private let fastTimeout: TimeInterval
    private let deepTimeout: TimeInterval

    public init(
        id: RewriteEngineID, executableURL: URL, model: String? = nil,
        fastTimeout: TimeInterval = 60, deepTimeout: TimeInterval = 180
    ) {
        self.id = id
        self.executableURL = executableURL
        self.model = model
        self.fastTimeout = fastTimeout
        self.deepTimeout = deepTimeout
    }

    public func streamRewrite(_ metaPrompt: MetaPrompt) -> AsyncThrowingStream<RewriteStreamEvent, Error> {
        AsyncThrowingStream { continuation in
            let cancelled = OSAllocatedUnfairLock(initialState: false)
            continuation.onTermination = { _ in cancelled.withLock { $0 = true } }
            // poll() and waitUntilExit() belong off Swift's cooperative executor.
            DispatchQueue.global(qos: .userInitiated).async {
                do {
                    guard executableURL.isFileURL, FileManager.default.isExecutableFile(atPath: executableURL.path) else {
                        throw RewriteEngineError.unavailable(id)
                    }
                    var decoder = CLIOutputDecoder(id: id)
                    let timeout = metaPrompt.mode == .fast ? fastTimeout : deepTimeout
                    let adapter = try invocation(for: metaPrompt)
                    try CLIProcess.run(
                        executableURL: executableURL, arguments: adapter.arguments,
                        input: Data(adapter.input.utf8), timeout: timeout, cancelled: cancelled
                    ) { chunk in
                        decoder.consume(chunk) { continuation.yield(.delta($0)) }
                    }
                    let text = try decoder.finish { continuation.yield(.delta($0)) }
                    guard !cancelled.withLock({ $0 }) else { throw RewriteEngineError.cancelled }
                    continuation.yield(try completedRewrite(text))
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
        }
    }

    private func invocation(for prompt: MetaPrompt) throws -> (
        arguments: @Sendable (URL) -> [String], input: String
    ) {
        let effort = prompt.mode == .fast ? "low" : "high"
        let combined = prompt.systemPrompt + "\n\n" + prompt.userPrompt
        switch id {
        case .claudeCLI:
            let arguments = [
                "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
                "--tools", "", "--no-session-persistence", "--system-prompt", prompt.systemPrompt,
                "--safe-mode", "--strict-mcp-config", "--effort", effort
            ] + modelArguments("--model")
            return ({ _ in arguments }, prompt.userPrompt)
        case .codexCLI:
            let options = modelArguments("-m") + [
                "-c", "model_reasoning_effort=\(effort)",
                "--disable", "shell_tool", "--disable", "hooks", "--disable", "plugins",
                "--disable", "multi_agent_v2", "--disable", "enable_mcp_apps",
                "-c", "mcp_servers={}", "-c", "web_search=\"disabled\"", "-"
            ]
            return ({ directory in [
                "exec", "-s", "read-only", "--ephemeral", "--skip-git-repo-check", "-C", directory.path, "--json"
            ] + options }, combined)
        case .workBuddyCLI, .qoderCLI:
            let codeBuddyOptions = id == .workBuddyCLI ? [
                "--include-partial-messages", "--settings", #"{"disableAllHooks":true}"#
            ] : []
            let arguments = [
                "-p", "--output-format", "stream-json", "--tools", "", "--strict-mcp-config",
                "--no-session-persistence", "--setting-sources", ""
            ] + codeBuddyOptions + modelArguments("--model")
            return ({ _ in arguments }, combined)
        case .openAICompatible:
            throw RewriteEngineError.invalidConfiguration("兼容 API 需使用 HTTP 引擎。")
        }
    }

    private func modelArguments(_ flag: String) -> [String] {
        guard let model, !model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return [] }
        return [flag, model]
    }
}

private enum CLIProcess {
    static func run(
        executableURL: URL, arguments: (URL) -> [String], input: Data, timeout: TimeInterval,
        cancelled: OSAllocatedUnfairLock<Bool>, onOutput: (Data) -> Void
    ) throws {
        guard timeout.isFinite, timeout > 0, timeout <= Double(Int32.max) else {
            throw RewriteEngineError.invalidConfiguration("CLI 超时秒数无效。")
        }
        guard !cancelled.withLock({ $0 }) else { throw RewriteEngineError.cancelled }
        let deadline = ContinuousClock.now + .seconds(timeout)
        let fm = FileManager.default
        let directory = fm.temporaryDirectory.appendingPathComponent("raincoat-rewrite-\(UUID())", isDirectory: true)
        try fm.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? fm.removeItem(at: directory) }

        let process = Process()
        process.executableURL = executableURL
        process.arguments = arguments(directory)
        process.currentDirectoryURL = directory
        var environment = ProcessInfo.processInfo.environment
        environment["PWD"] = directory.path
        let path = environment["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
        environment["PATH"] = EngineRegistry.defaultSearchPaths(path: path).joined(separator: ":")
        // An app can be launched from inside a running Claude session, too.
        environment["CLAUDECODE"] = nil
        process.environment = environment

        let stdin = Pipe(), stdout = Pipe(), stderr = Pipe()
        process.standardInput = stdin
        process.standardOutput = stdout
        process.standardError = stderr
        let writer = stdin.fileHandleForWriting
        let output = stdout.fileHandleForReading
        let diagnostics = stderr.fileHandleForReading
        let writeFD = writer.fileDescriptor
        defer {
            try? writer.close()
            try? output.close()
            try? diagnostics.close()
        }
        for fd in [writeFD, output.fileDescriptor, diagnostics.fileDescriptor] {
            guard fcntl(fd, F_SETFL, O_NONBLOCK) != -1 else { throw ioError() }
        }
        guard fcntl(writeFD, F_SETNOSIGPIPE, 1) != -1 else { throw ioError() }
        try process.run()
        let pid = process.processIdentifier
        let processGroup = getpgid(pid) == pid ? pid : nil
        defer {
            if process.isRunning { stop(process, group: processGroup) }
            process.waitUntilExit()
        }

        var fds = [
            pollfd(fd: writeFD, events: Int16(POLLOUT), revents: 0),
            pollfd(fd: output.fileDescriptor, events: Int16(POLLIN), revents: 0),
            pollfd(fd: diagnostics.fileDescriptor, events: Int16(POLLIN), revents: 0)
        ]
        var offset = 0
        var bytes = [UInt8](repeating: 0, count: 8192)
        var diagnosticTail = Data()
        while true {
            guard !cancelled.withLock({ $0 }) else { throw RewriteEngineError.cancelled }
            guard ContinuousClock.now < deadline else { throw RewriteEngineError.timedOut }

            if offset == input.count, fds[0].fd >= 0 {
                try writer.close()
                fds[0].fd = -1
            }
            let ready = poll(&fds, nfds_t(fds.count), 25)
            if ready < 0 {
                if errno == EINTR { continue }
                throw ioError()
            }
            if !process.isRunning && (ready == 0 || fds[1...].allSatisfy({ $0.fd < 0 })) { break }

            if fds[0].revents != 0 {
                let count = input.withUnsafeBytes {
                    write(writeFD, $0.baseAddress?.advanced(by: offset), min(input.count - offset, 8192))
                }
                if count > 0 {
                    offset += count
                } else if count < 0 {
                    if errno == EPIPE {
                        try writer.close()
                        fds[0].fd = -1
                    } else if errno != EAGAIN && errno != EINTR {
                        throw ioError()
                    }
                }
            }
            for index in 1...2 where fds[index].revents != 0 {
                let count = read(fds[index].fd, &bytes, bytes.count)
                if count == 0 {
                    fds[index].fd = -1
                } else if count > 0 {
                    if index == 1 {
                        onOutput(Data(bytes.prefix(count)))
                    } else {
                        diagnosticTail.append(contentsOf: bytes.prefix(count))
                        if diagnosticTail.count > 4096 { diagnosticTail.removeFirst(diagnosticTail.count - 4096) }
                    }
                } else if errno != EAGAIN && errno != EINTR {
                    throw ioError()
                }
            }
        }
        process.waitUntilExit()
        if process.terminationStatus != 0 {
            let summary = String(decoding: diagnosticTail, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            throw RewriteEngineError.processFailed(exitCode: process.terminationStatus, stderr: summary)
        }
    }

    private static func stop(_ process: Process, group: pid_t?) {
        process.terminate()
        if let group { kill(-group, SIGTERM) }
        let grace = ContinuousClock.now + .milliseconds(150)
        while ContinuousClock.now < grace {
            if let group {
                if kill(-group, 0) == -1 && errno == ESRCH { return }
            } else if !process.isRunning {
                return
            }
            _ = poll(nil, 0, 10)
        }
        if let group {
            kill(-group, SIGKILL)
        } else if process.isRunning {
            kill(process.processIdentifier, SIGKILL)
        }
    }

    private static func ioError() -> POSIXError {
        POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
}

private struct CLIOutputDecoder {
    let id: RewriteEngineID
    private var buffer = Data()
    private var streamed = ""
    private var final: String?
    private var plainText = ""
    private var currentItemID: String?
    private var failed = false
    private var sawProtocol = false

    init(id: RewriteEngineID) {
        self.id = id
    }

    mutating func consume(_ data: Data, emit: (String) -> Void) {
        buffer.append(data)
        while let newline = buffer.firstIndex(of: 10) {
            consumeLine(buffer[..<newline], hasNewline: true, emit: emit)
            buffer.removeFirst(newline - buffer.startIndex + 1)
        }
    }

    mutating func finish(emit: (String) -> Void) throws -> String {
        if !buffer.isEmpty { consumeLine(buffer, hasNewline: false, emit: emit) }
        if failed { throw RewriteEngineError.invalidResponse }
        if let final, let suffix = unstreamedSuffix(in: final) {
            if !suffix.isEmpty { emit(suffix) }
            return final
        }
        if let final, id == .codexCLI { return final }
        return !streamed.isEmpty ? streamed : plainText
    }

    private mutating func consumeLine(_ bytes: Data, hasNewline: Bool, emit: (String) -> Void) {
        let bytes = bytes.last == 13 ? bytes.dropLast() : bytes
        guard let event = (try? JSONSerialization.jsonObject(with: bytes)) as? [String: Any],
              let type = event["type"] as? String else {
            if !sawProtocol, id == .workBuddyCLI || id == .qoderCLI {
                let text = String(decoding: bytes, as: UTF8.self) + (hasNewline ? "\n" : "")
                plainText += text
                emit(text)
            }
            return
        }
        sawProtocol = true
        if id == .codexCLI {
            consumeCodex(type, event: event, emit: emit)
        } else {
            consumeClaude(type, event: event, emit: emit)
        }
    }

    private mutating func consumeClaude(_ type: String, event: [String: Any], emit: (String) -> Void) {
        switch type {
        case "stream_event":
            guard let inner = event["event"] as? [String: Any],
                  inner["type"] as? String == "content_block_delta",
                  let delta = inner["delta"] as? [String: Any], let text = delta["text"] as? String else { return }
            append(text, emit: emit)
        case "content_block_delta":
            if let delta = event["delta"] as? [String: Any], let text = delta["text"] as? String {
                append(text, emit: emit)
            }
        case "assistant":
            let message = event["message"] as? [String: Any]
            if let text = Self.messageText(message?["content"] ?? event["content"]), !text.isEmpty {
                final = (final ?? "") + text
            }
        case "result":
            failed = event["is_error"] as? Bool == true
            if let text = event["result"] as? String, !text.isEmpty { final = text }
        default:
            break
        }
    }

    private mutating func consumeCodex(_ type: String, event: [String: Any], emit: (String) -> Void) {
        if type == "turn.failed" { failed = true }
        guard type.hasPrefix("item.") else { return }
        let item = event["item"] as? [String: Any]
        let itemID = item?["id"] as? String ?? event["item_id"] as? String
        let itemType = item?["type"] as? String ?? event["item_type"] as? String
        let isCurrentItem = itemID != nil && itemID == currentItemID
        guard itemType == "agent_message" || (itemType == nil && isCurrentItem) else { return }
        if let itemID, !isCurrentItem {
            currentItemID = itemID
            streamed = ""
            final = nil
        }
        let text = Self.messageText(item?["text"] ?? item?["content"])
        if type == "item.completed" {
            if let text, !text.isEmpty { final = text }
        } else if let delta = Self.messageText(event["delta"] ?? item?["delta"]) {
            append(delta, emit: emit)
        } else if type == "item.updated", let text, let suffix = unstreamedSuffix(in: text) {
            append(suffix, emit: emit)
        }
    }

    private func unstreamedSuffix(in text: String) -> String? {
        // A streamed fragment can end in the middle of a grapheme cluster.
        guard text.utf8.starts(with: streamed.utf8) else { return nil }
        return String(decoding: text.utf8.dropFirst(streamed.utf8.count), as: UTF8.self)
    }

    private mutating func append(_ text: String, emit: (String) -> Void) {
        guard !text.isEmpty else { return }
        streamed += text
        emit(text)
    }

    private static func messageText(_ value: Any?) -> String? {
        if let text = value as? String { return text }
        if let block = value as? [String: Any] { return block["text"] as? String ?? block["content"] as? String }
        if let blocks = value as? [[String: Any]] {
            return blocks.filter { $0["type"] as? String == "text" }.compactMap { $0["text"] as? String }.joined()
        }
        return nil
    }
}
