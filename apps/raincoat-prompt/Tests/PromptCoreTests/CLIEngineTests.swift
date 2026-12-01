import Darwin
import Foundation
import Testing
@testable import PromptCore

@Test(arguments: [RewriteEngineID.claudeCLI, .codexCLI, .workBuddyCLI, .qoderCLI])
func runsCLIAdaptersWithIsolatedDirectoryAndExactInput(id: RewriteEngineID) async throws {
    try await withCLIFixture { root in
        let mode: RewriteMode = id == .codexCLI ? .deep : .fast
        let prompt = try rewriteTestPrompt(mode: mode)
        let cwd = root.appendingPathComponent("cwd")
        let expectedInput = root.appendingPathComponent("input")
        let input = id == .claudeCLI ? prompt.userPrompt : prompt.systemPrompt + "\n\n" + prompt.userPrompt
        try Data(input.utf8).write(to: expectedInput)

        let invocation: String
        let output: String
        switch id {
        case .claudeCLI:
            let system = root.appendingPathComponent("system")
            try Data(prompt.systemPrompt.utf8).write(to: system)
            invocation = #"""
            [ "$1" = '-p' ]
            [ "$2" = '--output-format' ]
            [ "$3" = 'stream-json' ]
            [ "$4" = '--verbose' ]
            [ "$5" = '--include-partial-messages' ]
            [ "$6" = '--tools' ]
            [ -z "$7" ]
            [ "$8" = '--no-session-persistence' ]
            [ "$9" = '--system-prompt' ]
            printf '%s' "${10}" | /usr/bin/cmp -s "$fixture/system" -
            [ "${11}" = '--safe-mode' ]
            [ "${12}" = '--strict-mcp-config' ]
            [ "${13}" = '--effort' ]
            [ "${14}" = 'low' ]
            [ "${15}" = '--model' ]
            [ "${16}" = 'test-model' ]
            """#
            output = claudeDeltas
        case .codexCLI:
            invocation = #"""
            [ "$1" = 'exec' ]
            [ "$2" = '-s' ]
            [ "$3" = 'read-only' ]
            [ "$4" = '--ephemeral' ]
            [ "$5" = '--skip-git-repo-check' ]
            [ "$6" = '-C' ]
            [ "$7" -ef "$PWD" ]
            [ "$8" = '--json' ]
            [ "$9" = '-m' ]
            [ "${10}" = 'test-model' ]
            [ "${11}" = '-c' ]
            [ "${12}" = 'model_reasoning_effort=high' ]
            for last do :; done
            [ "$last" = '-' ]
            """#
            output = #"""
            {"type":"item.completed","item":{"id":"reasoning","type":"reasoning","text":"内部推理"}}
            {"type":"item.completed","item":{"id":"progress","type":"agent_message","text":"进度播报"}}
            {"type":"item.started","item":{"id":"answer","type":"agent_message","text":""}}
            {"type":"item.delta","item_id":"answer","delta":{"text":"分析"}}
            {"type":"item.updated","item":{"id":"answer","type":"agent_message","text":"分析{{待补充：范围}}"}}
            {"type":"item.completed","item":{"id":"answer","type":"agent_message","text":"分析{{待补充：范围}}\n<<<SUMMARY>>>\n增加证据。"}}
            """#
        case .workBuddyCLI:
            invocation = headlessInvocation + "\n" + #"""
            [ "${10}" = '--include-partial-messages' ]
            [ "${11}" = '--settings' ]
            [ "${12}" = '{"disableAllHooks":true}' ]
            [ "${13}" = '--model' ]
            [ "${14}" = 'test-model' ]
            """#
            output = #"""
            {"type":"system","subtype":"init"}
            {"type":"assistant","message":{"content":[{"type":"thinking","thinking":"内部推理"},{"type":"text","text":"分析{{待补充：范围}}\n<<<SUMMARY>>>\n增加证据。"}]}}
            {"type":"result","result":"分析{{待补充：范围}}\n<<<SUMMARY>>>\n增加证据。"}
            """#
        case .qoderCLI:
            invocation = headlessInvocation + "\n" + #"""
            [ "${10}" = '--model' ]
            [ "${11}" = 'test-model' ]
            """#
            output = """
            分析{{待补充：范围}}
            <<<SUMMARY>>>
            增加证据。
            """
        case .openAICompatible:
            Issue.record("Expected a CLI adapter")
            return
        }

        let executable = try mockCLI(root, """
        fixture="$(dirname "$0")"
        [ -z "$(/bin/ls -A)" ]
        printf '%s' "$PWD" > "$fixture/cwd"
        \(invocation)
        /usr/bin/cmp -s "$fixture/input" -
        /bin/cat <<'OUTPUT'
        \(output)
        OUTPUT
        """)
        let engine = CLIEngine(id: id, executableURL: executable, model: "test-model", fastTimeout: 3, deepTimeout: 3)
        let events = try await collectRewrite(engine, prompt: prompt)
        guard case .completed(let result) = events.last else {
            Issue.record("Expected a completed rewrite")
            return
        }
        #expect(result.prompt == "分析{{待补充：范围}}")
        #expect(result.summary == "增加证据。")
        #expect(result.placeholders.map(\.hint) == ["范围"])
        let deltas = events.compactMap { if case .delta(let text) = $0 { text } else { nil } }
        #expect(deltas.joined().trimmingCharacters(in: .newlines) == "分析{{待补充：范围}}\n<<<SUMMARY>>>\n增加证据。")
        if id == .claudeCLI || id == .codexCLI { #expect(deltas.count > 1) }
        let actualCWD = try String(contentsOf: cwd, encoding: .utf8)
        #expect(actualCWD.contains("raincoat-rewrite-"))
        #expect(!FileManager.default.fileExists(atPath: actualCWD))
    }
}

@Test func CLIYieldsDeltaBeforeProcessExitAndRecoversSplitUTF8() async throws {
    try await withCLIFixture { root in
        let executable = try mockCLI(root, #"""
        fixture="$(dirname "$0")"
        /bin/cat >/dev/null
        printf '{"type":"content_block_delta","delta":{"text":"\345'
        /bin/sleep 0.05
        printf '\210\206析"}}\n'
        while [ ! -e "$fixture/resume" ]; do /bin/sleep 0.03; done
        printf '%s' '{"type":"result","result":"分析\n<<<SUMMARY>>>\n思路"}'
        """#)
        let prompt = try rewriteTestPrompt()
        let engine = CLIEngine(id: .claudeCLI, executableURL: executable, fastTimeout: 3)
        var events = engine.streamRewrite(prompt).makeAsyncIterator()
        #expect(try await events.next() == .delta("分析"))
        try Data().write(to: root.appendingPathComponent("resume"))
        #expect(try await events.next() == .delta("\n<<<SUMMARY>>>\n思路"))
        #expect(try await events.next() == .completed(RewriteOutputParser.parse("分析\n<<<SUMMARY>>>\n思路")))
        #expect(try await events.next() == nil)
    }
}

@Test func CLIDrainsStderrAndReportsNonzeroExit() async throws {
    try await withCLIFixture { root in
        let executable = try mockCLI(root, """
        /usr/bin/yes noisy | /usr/bin/head -c 100000 >&2
        printf '\\npermission denied\\n' >&2
        exit 17
        """)
        let engine = CLIEngine(id: .codexCLI, executableURL: executable, fastTimeout: 3)
        do {
            _ = try await collectRewrite(engine, prompt: rewriteTestPrompt())
            Issue.record("Expected exit failure")
        } catch RewriteEngineError.processFailed(let code, let summary) {
            #expect(code == 17)
            #expect(summary.hasSuffix("permission denied"))
            #expect(summary.utf8.count <= 4096)
        }
    }
}

@Test func CLIRejectsEmptyResponse() async throws {
    try await withCLIFixture { root in
        let executable = try mockCLI(root, "exit 0")
        let engine = CLIEngine(id: .claudeCLI, executableURL: executable)
        let prompt = try rewriteTestPrompt()
        await #expect(throws: RewriteEngineError.emptyResponse) { try await collectRewrite(engine, prompt: prompt) }
    }
}

@Test(arguments: [true, false])
func CLITerminatesAndCleansDirectoryOnCancellationOrTimeout(cancel: Bool) async throws {
    try await withCLIFixture { root in
        let executable = try mockCLI(root, #"""
        trap '' TERM
        fixture="${0%/*}"
        /bin/sleep 30 &
        child=$!
        printf '%s\n%s\n%s\n' "$$" "$PWD" "$child" > "$fixture/process.tmp"
        /bin/mv "$fixture/process.tmp" "$fixture/process"
        wait "$child"
        """#)
        let mode: RewriteMode = cancel ? .fast : .deep
        let engine = CLIEngine(id: .claudeCLI, executableURL: executable, fastTimeout: 12, deepTimeout: 4)
        let prompt = try rewriteTestPrompt(mode: mode)
        let consumer = Task { try await collectRewrite(engine, prompt: prompt) }
        defer { consumer.cancel() }
        let marker = root.appendingPathComponent("process")
        let started = await waitForRewriteTestCondition { FileManager.default.fileExists(atPath: marker.path) }
        try #require(started)
        let records = try String(contentsOf: marker, encoding: .utf8).split(separator: "\n")
        try #require(records.count == 3)
        let pid = try #require(Int32(records[0]))
        let directory = String(records[1])
        let child = try #require(Int32(records[2]))
        if cancel {
            consumer.cancel()
            #expect(try await consumer.value.isEmpty)
        } else {
            await #expect(throws: RewriteEngineError.timedOut) { try await consumer.value }
        }
        let cleaned = await waitForRewriteTestCondition {
            kill(pid, 0) == -1 && errno == ESRCH && kill(child, 0) == -1 && errno == ESRCH
                && !FileManager.default.fileExists(atPath: directory)
        }
        #expect(cleaned)
    }
}

@Test func engineRegistryHonorsPreferenceAndFallbackOrderAndSkipsInternalScripts() async throws {
    try await withCLIFixture { root in
        let forbidden = root.appendingPathComponent("WorkBuddy.app/Contents/Resources/app.asar.unpacked/bin")
        try FileManager.default.createDirectory(at: forbidden, withIntermediateDirectories: true)
        let internalCLI = try mockCLI(forbidden, "exit 0", name: "codebuddy")
        try FileManager.default.createSymbolicLink(at: root.appendingPathComponent("codebuddy"), withDestinationURL: internalCLI)
        let config = OpenAICompatibleConfig(preset: .doubaoArk, fastModel: "fast", deepModel: "deep")
        let store = InMemorySecretStore()
        var preferences = EnginePreferences(preferredEngine: .qoderCLI, openAICompatible: config)
        func registry() -> EngineRegistry {
            EngineRegistry(preferences: preferences, secretStore: store, searchPaths: [forbidden.path, root.path])
        }

        #expect(registry().recommendedEngineID == nil)
        #expect(!registry().apiKeyConfigured)
        store.setSecret(UUID().uuidString, for: try config.secretAccount())
        #expect(registry().recommendedEngineID == .openAICompatible)
        #expect(registry().apiKeyConfigured)
        let qoder = try mockCLI(root, "exit 0", name: "qoder")
        let qodercli = try mockCLI(root, "exit 0", name: "qodercli")
        let buddy = try mockCLI(root, "exit 0", name: "workbuddy")
        #expect(registry().recommendedEngineID == .qoderCLI)
        #expect(registry().descriptors.first { $0.id == .qoderCLI }?.executablePath == qodercli.path)
        try FileManager.default.removeItem(at: qodercli)
        #expect(registry().descriptors.first { $0.id == .qoderCLI }?.executablePath == qoder.path)
        #expect(registry().descriptors.first { $0.id == .workBuddyCLI }?.executablePath == buddy.path)

        preferences.preferredEngine = nil
        #expect(registry().recommendedEngineID == .workBuddyCLI)
        _ = try mockCLI(root, "exit 0", name: "codex")
        #expect(registry().recommendedEngineID == .codexCLI)
        let claude = try mockCLI(root, "exit 0", name: "claude")
        #expect(registry().recommendedEngineID == .claudeCLI)
        #expect(try registry().makeEngine(.claudeCLI).id == .claudeCLI)
        preferences.preferredEngine = .openAICompatible
        #expect(registry().recommendedEngineID == .openAICompatible)
        let injected = EngineRegistry(searchPaths: [root.path]) { $0.lastPathComponent == "codex" }
        #expect(injected.recommendedEngineID == .codexCLI)
        let search = EngineRegistry.defaultSearchPaths(path: "/first:/first:relative:/second", home: root)
        #expect(search == ["/first", "/second", "/opt/homebrew/bin", "/usr/local/bin",
                           root.appendingPathComponent(".local/bin").path, root.appendingPathComponent(".npm-global/bin").path])
        #expect(registry().descriptors.first { $0.id == .claudeCLI }?.executablePath == claude.path)
    }
}

private let headlessInvocation = #"""
[ "$1" = '-p' ] && [ "$2" = '--output-format' ] && [ "$3" = 'stream-json' ]
[ "$4" = '--tools' ] && [ -z "$5" ] && [ "$6" = '--strict-mcp-config' ]
[ "$7" = '--no-session-persistence' ] && [ "$8" = '--setting-sources' ] && [ -z "$9" ]
"""#

private let claudeDeltas = #"""
{"type":"stream_event","event":{"type":"content_block_delta","delta":{"text":"分析"}}}
{"type":"stream_event","event":{"type":"content_block_delta","delta":{"text":"{{待补充：范围}}\n<<<SUMMARY>>>\n增加证据。"}}}
{"type":"assistant","message":{"content":[{"type":"text","text":"分析{{待补充：范围}}\n<<<SUMMARY>>>\n增加证据。"}]}}
{"type":"result","result":"分析{{待补充：范围}}\n<<<SUMMARY>>>\n增加证据。"}
"""#

private func withCLIFixture(_ operation: (URL) async throws -> Void) async throws {
    let fm = FileManager.default
    let root = fm.temporaryDirectory.appendingPathComponent("raincoat-cli-tests-\(UUID())", isDirectory: true)
    try fm.createDirectory(at: root, withIntermediateDirectories: false)
    defer { try? fm.removeItem(at: root) }
    try await operation(root)
}

private func mockCLI(_ root: URL, _ body: String, name: String = "mock-cli") throws -> URL {
    let file = root.appendingPathComponent(name)
    try Data("#!/bin/sh\nset -eu\n\(body)\n".utf8).write(to: file)
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: file.path)
    return file
}

func rewriteTestPrompt(mode: RewriteMode = .fast) throws -> MetaPrompt {
    try MetaPromptBuilder(knowledgeBase: KnowledgeBase.bundled())
        .build(MetaPromptRequest(originalTask: "分析退货率", target: .bitto, mode: mode))
}

func collectRewrite(_ engine: any RewriteEngine, prompt: MetaPrompt) async throws -> [RewriteStreamEvent] {
    var result: [RewriteStreamEvent] = []
    for try await event in engine.streamRewrite(prompt) { result.append(event) }
    return result
}

func waitForRewriteTestCondition(_ condition: () -> Bool) async -> Bool {
    let deadline = ContinuousClock.now + .seconds(8)
    while !condition(), ContinuousClock.now < deadline {
        try? await Task.sleep(for: .milliseconds(10))
    }
    return condition()
}
