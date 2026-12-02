import Foundation

public struct SceneCandidate: Sendable, Equatable {
    public let scene: SceneCard
    public let score: Int
    public let matchedKeywords: [String]

    public init(scene: SceneCard, score: Int, matchedKeywords: [String]) {
        self.scene = scene
        self.score = score
        self.matchedKeywords = matchedKeywords
    }
}

public struct SceneClassification: Sendable, Equatable {
    public let scene: SceneCard?
    public let score: Int
    public let matchedKeywords: [String]
    public let candidates: [SceneCandidate]
    public let suggestedCandidates: [SceneCandidate]

    public static let empty = SceneClassification(
        scene: nil, score: 0, matchedKeywords: [], candidates: [], suggestedCandidates: []
    )

    public init(
        scene: SceneCard?,
        score: Int,
        matchedKeywords: [String],
        candidates: [SceneCandidate] = [],
        suggestedCandidates: [SceneCandidate] = []
    ) {
        self.scene = scene
        self.score = score
        self.matchedKeywords = matchedKeywords
        self.candidates = candidates
        self.suggestedCandidates = suggestedCandidates
    }
}

public struct SceneClassifier: Sendable {
    private struct Keyword: Sendable {
        let label: String
        let normalized: String
        let pattern: NSRegularExpression?
        let weight: Int

        init(label: String, normalized: String) {
            self.label = label
            self.normalized = normalized
            weight = 10 + min(normalized.count, 20)

            // Latin terms may touch Chinese text, but must not match inside an English word.
            let word = #"[\p{Latin}\p{M}\p{N}_]"#
            let startsWithWord = normalized.first?.isASCII == true
            let endsWithWord = normalized.last?.isASCII == true
            let prefix = startsWithWord ? "(?<!\(word))" : ""
            let suffix = endsWithWord ? "(?!\(word))" : ""
            if startsWithWord || endsWithWord {
                let literal = NSRegularExpression.escapedPattern(for: normalized)
                pattern = try? NSRegularExpression(pattern: prefix + literal + suffix)
            } else {
                pattern = nil
            }
        }

        func matches(_ task: String, range: NSRange) -> Bool {
            if let pattern { return pattern.firstMatch(in: task, range: range) != nil }
            return task.contains(normalized)
        }
    }

    public let knowledgeBase: KnowledgeBase
    private let rules: [(scene: SceneCard, keywords: [Keyword])]

    public init(knowledgeBase: KnowledgeBase) {
        self.knowledgeBase = knowledgeBase
        rules = knowledgeBase.scenes.map { scene in
            var seen: Set<String> = []
            let keywords = scene.keywords.compactMap { label -> Keyword? in
                let normalized = Self.normalize(label.trimmingCharacters(in: .whitespacesAndNewlines))
                guard !normalized.isEmpty, seen.insert(normalized).inserted else { return nil }
                return Keyword(label: label, normalized: normalized)
            }
            return (scene, keywords)
        }
    }

    public func classify(_ text: String) -> SceneClassification {
        let rawTask = AgentTarget.taskText(in: text)
        guard !rawTask.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return .empty
        }
        let task = Self.normalize(rawTask)
        let range = NSRange(location: 0, length: task.utf16.count)
        // The knowledge base orders scenes by priority and then ID to resolve tied scores.
        let ranked = rules.enumerated().compactMap { index, rule -> (index: Int, candidate: SceneCandidate)? in
            let matches = rule.keywords.filter { $0.matches(task, range: range) }
            let score = matches.reduce(0) { $0 + $1.weight }
            guard score > 0 else { return nil }
            let candidate = SceneCandidate(scene: rule.scene, score: score, matchedKeywords: matches.map(\.label))
            return (index, candidate)
        }.sorted { lhs, rhs in
            if lhs.candidate.score != rhs.candidate.score {
                return lhs.candidate.score > rhs.candidate.score
            }
            return lhs.index < rhs.index
        }
        let candidates = ranked.map(\.candidate)
        guard let top = candidates.first else { return .empty }
        let suggested = Array(candidates.filter { $0.score * 10 >= top.score * 6 }.prefix(3))
        return SceneClassification(
            scene: top.scene,
            score: top.score,
            matchedKeywords: top.matchedKeywords,
            candidates: candidates,
            suggestedCandidates: suggested
        )
    }

    private static func normalize(_ value: String) -> String {
        value.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive],
                      locale: Locale(identifier: "en_US_POSIX"))
    }
}
