import Foundation

public struct PromptWorkflow: Sendable {
    public enum Step: Equatable, Sendable {
        case input, confirmation, generating, preview, failed(String)
    }

    public var draft = ""
    public private(set) var step: Step = .input
    public private(set) var scene: SceneCard?
    public private(set) var clarifications: [String: String] = [:]
    public private(set) var preview = ""
    public private(set) var summary: String?
    private var generatedText = ""
    private var draftKnowledge: KnowledgeBase?
    private var skippedConfirmation = false

    public init() {}

    public var hasDraft: Bool { !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    public var availableScenes: [SceneCard] { draftKnowledge?.scenes ?? [] }

    public mutating func confirmScene(using knowledge: KnowledgeBase) {
        guard step == .input, hasDraft else { return }
        selectDefaultScene(using: knowledge)
        step = .confirmation
    }

    public mutating func selectScene(_ id: String?) {
        guard step == .confirmation else { return }
        if let id {
            guard let selected = draftKnowledge?.scene(id: id) else { return }
            scene = selected
        } else {
            scene = nil
        }
    }

    public mutating func setClarification(_ value: String, for key: String) {
        guard step == .confirmation, scene?.clarifyingFields.contains(where: { $0.key == key }) == true else { return }
        clarifications[key] = value
    }

    public mutating func startRewrite(
        using knowledge: KnowledgeBase, target: AgentTarget, modelLabel: String?, mode: RewriteMode
    ) -> MetaPrompt? {
        guard hasDraft else { return nil }
        let skipsConfirmation = step == .input
        switch step {
        case .input: selectDefaultScene(using: knowledge)
        case .confirmation, .failed: break
        default: return nil
        }

        guard let draftKnowledge else { return nil }
        let request = MetaPromptRequest(
            originalTask: draft, target: target, modelLabel: modelLabel, mode: mode, sceneID: scene?.id,
            clarifications: skipsConfirmation || skippedConfirmation ? [:] : clarifications
        )
        skippedConfirmation = skipsConfirmation || skippedConfirmation
        step = .generating
        clearPreview()
        return MetaPromptBuilder(knowledgeBase: draftKnowledge).build(request, classifySceneIfNeeded: false)
    }

    public mutating func receive(_ event: RewriteStreamEvent) {
        guard step == .generating else { return }
        switch event {
        case .retrying:
            clearPreview()
        case .delta(let text):
            generatedText += text
            let output = RewriteOutputParser.parse(generatedText, acceptInlineSeparator: true)
            preview = output.prompt
            summary = output.summary
        case .completed(let output):
            let body = RewriteOutputParser.parse(output.prompt, acceptInlineSeparator: true)
            preview = body.prompt
            summary = body.summary ?? output.summary
            generatedText = ""
            if preview.isEmpty {
                fail(RewriteEngineError.emptyResponse.localizedDescription)
            } else {
                step = .preview
            }
        }
    }

    public mutating func fail(_ message: String) {
        guard step == .generating else { return }
        clearPreview()
        step = .failed(message)
    }

    public mutating func backToInput() {
        step = .input
        scene = nil
        draftKnowledge = nil
        skippedConfirmation = false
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

    public var unfilledCount: Int {
        copyablePrompt.map { PlaceholderParser.placeholders(in: $0).count } ?? 0
    }

    private mutating func selectDefaultScene(using knowledge: KnowledgeBase) {
        draftKnowledge = knowledge
        scene = SceneClassifier(knowledgeBase: knowledge).classify(draft).scene
    }

    private mutating func clearPreview() {
        generatedText = ""
        preview = ""
        summary = nil
    }
}
