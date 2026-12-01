import Foundation

public struct SceneClassification: Sendable, Equatable {
    public let scene: SceneCard?
    public let score: Int
    public let matchedKeywords: [String]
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
        let task = Self.normalize(AgentTarget.taskText(in: text))
        let range = NSRange(location: 0, length: task.utf16.count)
        var best = SceneClassification(scene: nil, score: 0, matchedKeywords: [])
        // The knowledge base orders scenes by priority and then ID to resolve tied scores.
        for (scene, keywords) in rules {
            let matches = keywords.filter { $0.matches(task, range: range) }
            let score = matches.reduce(0) { $0 + $1.weight }
            if score > best.score {
                best = SceneClassification(scene: scene, score: score, matchedKeywords: matches.map(\.label))
            }
        }
        return best
    }

    private static func normalize(_ value: String) -> String {
        value.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive],
                      locale: Locale(identifier: "en_US_POSIX"))
    }
}
