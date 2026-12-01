import os
import Testing
@testable import PromptCore

@Test func guardrailAllowsFirstPrinciplesAndUnchangedInput() throws {
    let prompt = try rewriteTestPrompt()
    let guardrail = RewriteGuardrail()
    let unchanged = guardrail.check(output: RewriteOutputParser.parse(prompt.originalTask), against: prompt)
    #expect(unchanged.isClean)
    #expect(unchanged.feedback == nil)

    let output = RewriteOutputParser.parse("\(prompt.originalTask)\n用第一性原理判断哪些口径会影响结论。")
    #expect(guardrail.check(output: output, against: prompt).isClean)
}

@Test(arguments: [
    ("条件分支", "条件分支", "条件分支"),
    ("思考框架", "思考框架", "思考框架"),
    ("double-check", "DoUbLe-ChEcK", "DOUBLE-CHECK"),
    ("think step by step", "THINK STEP BY STEP", "Think Step by Step"),
    ("【输入】", "【输入】", "【输入】")
])
func guardrailRejectsNewForbiddenPhrasesAndExemptsTheOriginal(
    phrase: String, rewritten: String, original: String
) throws {
    let kb = try KnowledgeBase.bundled()
    let builder = MetaPromptBuilder(knowledgeBase: kb)
    let prompt = builder.build(MetaPromptRequest(originalTask: "校对邮件", target: .general))
    let output = RewriteOutputParser.parse("校对邮件\n\(rewritten)")
    let guardrail = RewriteGuardrail()
    let report = guardrail.check(output: output, against: prompt)
    #expect(!report.isClean)
    #expect(report.violations == [.forbiddenPhrase(phrase)])
    #expect(report.feedback?.contains(phrase) == true)

    let quoted = builder.build(MetaPromptRequest(originalTask: "校对邮件里的 \(original)", target: .general))
    #expect(guardrail.check(output: output, against: quoted).isClean)
}

@Test(arguments: [(RewriteMode.fast, 160), (.deep, 220)])
func guardrailChecksNetAddedCharacters(mode: RewriteMode, limit: Int) throws {
    let prompt = try rewriteTestPrompt(mode: mode)
    let guardrail = RewriteGuardrail()
    let atLimit = prompt.originalTask + String(repeating: "字", count: limit)
    #expect(guardrail.check(output: RewriteOutputParser.parse(atLimit), against: prompt).isClean)

    let actual = limit + 1
    let rewritten = "核对订单量" + String(repeating: "字", count: actual)
    let report = guardrail.check(output: RewriteOutputParser.parse(rewritten), against: prompt)
    #expect(report.violations == [.exceededAddedCharacters(actual: actual, limit: limit)])
    #expect(report.feedback?.contains("新增不超过 \(limit) 字") == true)

    let custom = RewriteGuardrail(fastLimit: 0, deepLimit: 0)
    let oneMore = RewriteOutputParser.parse(prompt.originalTask + "字")
    #expect(custom.check(output: oneMore, against: prompt).violations == [.exceededAddedCharacters(actual: 1, limit: 0)])
}

@Test func guardrailDetectsOnlyNewExampleFragmentsAtLeastEighteenCharactersLong() throws {
    let kb = try KnowledgeBase.bundled()
    let builder = MetaPromptBuilder(knowledgeBase: kb)
    let prompt = builder.build(MetaPromptRequest(originalTask: "校对邮件", target: .general))
    let example = try #require(MetaPromptBuilder.builtInExampleOutputs.last)
    let copied = String(example.dropFirst(12).prefix(19))
    #expect(copied.count == 19)
    let eighteen = String(copied.prefix(18))
    let guardrail = RewriteGuardrail()
    let output = RewriteOutputParser.parse(prompt.originalTask + "\n" + eighteen)
    let report = guardrail.check(output: output, against: prompt)
    #expect(report.violations == [.copiedBuiltInExample(eighteen)])
    #expect(report.feedback?.contains("别照抄示例") == true)

    let short = RewriteOutputParser.parse(prompt.originalTask + "\n" + copied.prefix(17))
    #expect(guardrail.check(output: short, against: prompt).isClean)
    let quoted = builder.build(MetaPromptRequest(originalTask: "校对邮件\n" + eighteen, target: .general))
    #expect(guardrail.check(output: output, against: quoted).isClean)

    let pieces = builder.build(MetaPromptRequest(originalTask: eighteen + "\n" + copied.suffix(18), target: .general))
    let merged = RewriteOutputParser.parse(copied)
    #expect(guardrail.check(output: merged, against: pieces).violations == [.copiedBuiltInExample(copied)])
}

@Test func guardedRewriteKeepsTheFirstCleanCompletion() async throws {
    let prompt = try rewriteTestPrompt()
    let text = "\(prompt.originalTask)\n<<<SUMMARY>>>\n原话已足够清楚，未改动"
    let raw = StubRewriteEngine(responses: [text])
    let engine = GuardedRewriteEngine(underlying: raw)
    #expect(engine.id == raw.id)
    #expect(engine.displayName == raw.displayName)
    #expect(try await collectRewrite(engine, prompt: prompt) == [.delta(text), .completed(RewriteOutputParser.parse(text))])
    #expect(raw.requests == [prompt])
}

@Test(arguments: [true, false])
func guardedRewriteRetriesOnlyOnceWithFeedback(secondAttemptClean: Bool) async throws {
    let prompt = try rewriteTestPrompt()
    let first = prompt.originalTask + "\n按思考框架分析。"
    let second = prompt.originalTask + (secondAttemptClean ? "\n按同一统计口径比较。" : "\n再三检查。")
    let raw = StubRewriteEngine(responses: [first, second])
    let engine = GuardedRewriteEngine(underlying: raw)
    let events = try await collectRewrite(engine, prompt: prompt)
    #expect(events == [.delta(first), .retrying, .delta(second), .completed(RewriteOutputParser.parse(second))])
    let requests = raw.requests
    try #require(requests.count == 2)
    #expect(requests[0] == prompt)
    #expect(requests[1].originalTask == prompt.originalTask)
    #expect(requests[1].systemPrompt == prompt.systemPrompt)
    #expect(requests[1].userPrompt.hasPrefix(prompt.userPrompt))
    #expect(requests[1].userPrompt.contains("删掉新增的“思考框架”"))
    #expect(requests[1].scene == prompt.scene)
    #expect(requests[1].modelCard == prompt.modelCard)
    #expect(requests[1].mode == prompt.mode)
}

@Test func registryWrapsCLIAndAPIEnginesByDefault() throws {
    let preferences = EnginePreferences(openAICompatible: .init(preset: .openAI, fastModel: "fast", deepModel: "deep"))
    let registry = EngineRegistry(preferences: preferences, secretStore: InMemorySecretStore(), searchPaths: ["/fixture"]) {
        $0.lastPathComponent == "claude"
    }
    #expect(try registry.makeEngine(.claudeCLI) is GuardedRewriteEngine)
    #expect(try registry.makeEngine(.openAICompatible) is GuardedRewriteEngine)
    #expect(try registry.makeEngine(.claudeCLI, guarded: false) is CLIEngine)
    #expect(try registry.makeEngine(.openAICompatible, guarded: false) is OpenAICompatibleEngine)
}

private struct StubRewriteEngine: RewriteEngine {
    let id = RewriteEngineID.claudeCLI
    let displayName = "Stub"
    private let recorded = OSAllocatedUnfairLock(initialState: [MetaPrompt]())
    let responses: [String]

    var requests: [MetaPrompt] { recorded.withLock { $0 } }

    func streamRewrite(_ metaPrompt: MetaPrompt) -> AsyncThrowingStream<RewriteStreamEvent, Error> {
        let index = recorded.withLock { requests in
            let index = requests.count
            requests.append(metaPrompt)
            return index
        }
        return AsyncThrowingStream { continuation in
            guard responses.indices.contains(index) else {
                continuation.finish(throwing: RewriteEngineError.invalidResponse)
                return
            }
            let text = responses[index]
            continuation.yield(.delta(text))
            continuation.yield(.completed(RewriteOutputParser.parse(text)))
            continuation.finish()
        }
    }
}
