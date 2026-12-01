import Foundation

public enum GuardrailViolation: Sendable, Equatable {
    case forbiddenPhrase(String)
    case exceededAddedCharacters(actual: Int, limit: Int)
    case copiedBuiltInExample(String)
}

public struct GuardrailReport: Sendable, Equatable {
    public var isClean: Bool { violations.isEmpty }
    public let violations: [GuardrailViolation]
    public let feedback: String?
}

public struct RewriteGuardrail: Sendable {
    private static let forbiddenPhrases = [
        "条件分支", "框架激发器", "思考框架", "高杠杆", "惯性模板", "核心矛盾与硬约束", "顶级实践者视角",
        "反奉承", "世界顶级", "拥有20年经验", "请认真深度思考", "一步一步思考", "think step by step",
        "double-check", "再三检查", "【输入】", "【分析要求】", "【输出结构】", "【验收】"
    ]

    private let fastLimit: Int
    private let deepLimit: Int

    public init(fastLimit: Int = 160, deepLimit: Int = 220) {
        self.fastLimit = fastLimit
        self.deepLimit = deepLimit
    }

    public func check(output: ParsedRewriteOutput, against metaPrompt: MetaPrompt) -> GuardrailReport {
        let prompt = output.prompt
        let original = metaPrompt.originalTask
        let phrases = Self.forbiddenPhrases.filter { phrase in
            prompt.range(of: phrase, options: .caseInsensitive) != nil
                && original.range(of: phrase, options: .caseInsensitive) == nil
        }
        var violations = phrases.map(GuardrailViolation.forbiddenPhrase)
        var corrections: [String] = []
        if !phrases.isEmpty {
            corrections.append("删掉新增的\(phrases.map { "“\($0)”" }.joined(separator: "、"))")
        }

        let limit = metaPrompt.mode == .fast ? fastLimit : deepLimit
        let added = max(0, prompt.count - original.count)
        let exceededLimit = !original.isEmpty && added > limit
        if exceededLimit {
            violations.append(.exceededAddedCharacters(actual: added, limit: limit))
        }
        if let fragment = Self.copiedExample(in: prompt, excluding: original) {
            violations.append(.copiedBuiltInExample(fragment))
            corrections.append("别照抄示例")
        }
        guard !violations.isEmpty else { return GuardrailReport(violations: [], feedback: nil) }

        let edits = corrections.isEmpty ? "" : corrections.joined(separator: "，") + "。"
        let length = exceededLimit ? "，新增不超过 \(limit) 字" : ""
        return GuardrailReport(violations: violations, feedback: edits + "保留原话，把新增内容压缩到 1～2 句大白话\(length)。")
    }

    private static func copiedExample(in prompt: String, excluding original: String) -> String? {
        guard prompt != original else { return nil }
        for example in MetaPromptBuilder.builtInExampleOutputs {
            for start in example.indices {
                guard var end = example.index(start, offsetBy: 18, limitedBy: example.endIndex) else { break }
                // A longer match can be new even if the original contains its first 18 characters.
                while true {
                    let fragment = example[start..<end]
                    guard prompt.contains(fragment) else { break }
                    if !original.contains(fragment) { return String(fragment) }
                    guard end < example.endIndex else { break }
                    example.formIndex(after: &end)
                }
            }
        }
        return nil
    }
}

public struct GuardedRewriteEngine: RewriteEngine {
    public var id: RewriteEngineID { underlying.id }
    public var displayName: String { underlying.displayName }
    private let underlying: any RewriteEngine
    private let guardrail: RewriteGuardrail

    public init(underlying: any RewriteEngine, guardrail: RewriteGuardrail = .init()) {
        self.underlying = underlying
        self.guardrail = guardrail
    }

    public func streamRewrite(_ metaPrompt: MetaPrompt) -> AsyncThrowingStream<RewriteStreamEvent, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    var request = metaPrompt
                    attempts: for attempt in 0..<2 {
                        try Task.checkCancellation()
                        for try await event in underlying.streamRewrite(request) {
                            try Task.checkCancellation()
                            if attempt == 0, case .completed(let output) = event {
                                let report = guardrail.check(output: output, against: metaPrompt)
                                if !report.isClean {
                                    try Task.checkCancellation()
                                    request = metaPrompt.retrying(with: report.feedback ?? "")
                                    continuation.yield(.retrying)
                                    continue attempts
                                }
                            }
                            continuation.yield(event)
                            if case .completed = event { break attempts }
                        }
                        // A stream that ends without a completed result does not trigger a retry.
                        break
                    }
                    continuation.finish()
                } catch is CancellationError {
                    continuation.finish(throwing: RewriteEngineError.cancelled)
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}
