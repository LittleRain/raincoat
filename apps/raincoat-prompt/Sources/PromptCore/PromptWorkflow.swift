import Foundation

public struct PromptWorkflow: Sendable {
    public enum Step: Equatable, Sendable {
        case input, generating, preview, failed(String)
    }

    public enum SceneSelection: Equatable, Sendable {
        case automatic
        case manual(String)
        case none
    }

    public var draft = ""
    public private(set) var step: Step = .input
    public private(set) var sceneSelection: SceneSelection = .automatic
    public private(set) var classification: SceneClassification = .empty
    public private(set) var preview = ""
    public private(set) var summary: String?
    public private(set) var isRetrying = false
    public private(set) var isShowingStaleRetryPreview = false
    private var generatedText = ""
    private var draftKnowledge: KnowledgeBase?
    private var cachedClassifier: SceneClassifier?

    public init() {}

    public var hasDraft: Bool { !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    public var availableScenes: [SceneCard] { draftKnowledge?.scenes ?? [] }

    public var scene: SceneCard? {
        switch sceneSelection {
        case .automatic: hasDraft ? classification.scene : nil
        case .manual(let id): draftKnowledge?.scene(id: id)
        case .none: nil
        }
    }

    public var visibleSceneCandidates: [SceneCard] {
        guard hasDraft else { return [] }
        switch sceneSelection {
        case .automatic:
            return classification.suggestedCandidates.map(\.scene)
        case .manual(let id):
            return draftKnowledge?.scene(id: id).map { [$0] } ?? []
        case .none:
            return []
        }
    }

    public mutating func syncKnowledge(_ knowledge: KnowledgeBase) {
        let previousScenes = draftKnowledge?.scenes
        draftKnowledge = knowledge
        if cachedClassifier == nil || previousScenes != knowledge.scenes {
            cachedClassifier = SceneClassifier(knowledgeBase: knowledge)
        }
        if case .manual(let id) = sceneSelection, knowledge.scene(id: id) == nil {
            sceneSelection = .automatic
        }
        if hasDraft, let cachedClassifier {
            classification = cachedClassifier.classify(draft)
        } else {
            classification = .empty
        }
    }

    public mutating func updateDraft(_ text: String, using knowledge: KnowledgeBase?) {
        draft = text
        guard hasDraft else {
            classification = .empty
            sceneSelection = .automatic
            return
        }
        if let knowledge {
            syncKnowledge(knowledge)
        } else if let cachedClassifier {
            classification = cachedClassifier.classify(draft)
        }
    }

    public mutating func selectScene(_ id: String?, using knowledge: KnowledgeBase? = nil) {
        guard step != .generating else { return }
        if let knowledge {
            syncKnowledge(knowledge)
        }
        if let id {
            guard draftKnowledge?.scene(id: id) != nil else { return }
            sceneSelection = .manual(id)
        } else {
            sceneSelection = .none
        }
    }

    public mutating func restoreAutomaticScene(using knowledge: KnowledgeBase? = nil) {
        guard step != .generating else { return }
        if let knowledge {
            syncKnowledge(knowledge)
        }
        sceneSelection = .automatic
        if hasDraft, let cachedClassifier {
            classification = cachedClassifier.classify(draft)
        } else {
            classification = .empty
        }
    }

    public mutating func startRewrite(
        using knowledge: KnowledgeBase, target: AgentTarget, modelLabel: String?, mode: RewriteMode
    ) -> MetaPrompt? {
        guard hasDraft else { return nil }
        switch step {
        case .input, .preview, .failed: break
        case .generating: return nil
        }

        syncKnowledge(knowledge)
        let request = MetaPromptRequest(
            originalTask: draft, target: target, modelLabel: modelLabel, mode: mode, sceneID: scene?.id
        )
        step = .generating
        isRetrying = false
        isShowingStaleRetryPreview = false
        clearPreview()
        return MetaPromptBuilder(knowledgeBase: knowledge).build(request, classifySceneIfNeeded: false)
    }

    public mutating func receive(_ event: RewriteStreamEvent) {
        guard step == .generating else { return }
        switch event {
        case .retrying:
            isRetrying = true
            isShowingStaleRetryPreview = !preview.isEmpty || summary != nil
            generatedText = ""
        case .delta(let text):
            generatedText += text
            let output = RewriteOutputParser.parse(generatedText, acceptInlineSeparator: true)
            if isShowingStaleRetryPreview {
                guard !output.prompt.isEmpty || output.summary != nil else { return }
                isShowingStaleRetryPreview = false
            }
            preview = output.prompt
            summary = output.summary
        case .completed(let output):
            let body = RewriteOutputParser.parse(output.prompt, acceptInlineSeparator: true)
            preview = body.prompt
            summary = body.summary ?? output.summary
            generatedText = ""
            isRetrying = false
            isShowingStaleRetryPreview = false
            if preview.isEmpty {
                fail(RewriteEngineError.emptyResponse.localizedDescription)
            } else {
                step = .preview
            }
        }
    }

    public mutating func fail(_ message: String) {
        guard step == .generating else { return }
        isRetrying = false
        isShowingStaleRetryPreview = false
        clearPreview()
        step = .failed(message)
    }

    public mutating func backToInput() {
        step = .input
        isRetrying = false
        isShowingStaleRetryPreview = false
        clearPreview()
    }

    public mutating func reset() {
        draft = ""
        step = .input
        sceneSelection = .automatic
        classification = .empty
        isRetrying = false
        isShowingStaleRetryPreview = false
        clearPreview()
    }

    public mutating func editPreview(_ text: String) {
        guard step == .preview else { return }
        preview = text
    }

    public var copyablePrompt: String? {
        guard step == .preview else { return nil }
        let clean = preview.components(separatedBy: RewriteOutputParser.separator)[0]
        return clean.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : clean
    }

    public var placeholders: [PlaceholderSpan] {
        copyablePrompt.map { PlaceholderParser.placeholders(in: $0) } ?? []
    }

    public var unfilledCount: Int {
        placeholders.count
    }

    private mutating func clearPreview() {
        generatedText = ""
        preview = ""
        summary = nil
    }
}
