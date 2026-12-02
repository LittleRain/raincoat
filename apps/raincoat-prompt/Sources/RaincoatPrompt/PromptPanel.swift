import AppKit
import Carbon.HIToolbox
import PromptCore

@MainActor
private final class EditorPanel: NSPanel {
    var submit: (() -> Void)?
    var rerun: (() -> Void)?
    var newPrompt: (() -> Void)?
    var escape: (() -> Void)?
    var dismiss: (() -> Void)?

    override var canBecomeKey: Bool { true }

    override func sendEvent(_ event: NSEvent) {
        if event.type == .keyDown, (firstResponder as? NSTextView)?.hasMarkedText() != true {
            let modifiers = event.modifierFlags.intersection([.command, .option, .control, .shift])
            switch (Int(event.keyCode), modifiers) {
            case (kVK_Return, .command), (kVK_ANSI_KeypadEnter, .command),
                 (kVK_Return, [.command, .shift]), (kVK_ANSI_KeypadEnter, [.command, .shift]):
                submit?()
                return
            case (kVK_Tab, []), (kVK_Tab, .shift):
                if let editor = firstResponder as? PromptEditor, editor.highlightsPlaceholders {
                    _ = editor.jumpToPlaceholder(backward: modifiers == .shift)
                    return
                }
            case (kVK_Escape, []):
                escape?()
                return
            default:
                if modifiers == .command {
                    switch event.charactersIgnoringModifiers?.lowercased() {
                    case "w":
                        dismiss?()
                        return
                    case "r":
                        rerun?()
                        return
                    case "n":
                        newPrompt?()
                        return
                    default:
                        break
                    }
                }
                if let editor = firstResponder as? PromptEditor, editor.handleEditingShortcut(event) { return }
            }
        }
        super.sendEvent(event)
    }
}

@MainActor
private final class PromptEditor: NSTextView {
    var highlightsPlaceholders = false

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        handleEditingShortcut(event) || super.performKeyEquivalent(with: event)
    }

    func handleEditingShortcut(_ event: NSEvent) -> Bool {
        let modifiers = event.modifierFlags.intersection([.command, .option, .control, .shift])
        if !hasMarkedText() {
            if modifiers == .command {
                // An accessory application has no system Edit menu to route these shortcuts.
                switch event.charactersIgnoringModifiers?.lowercased() {
                case "a": selectAll(nil)
                case "c": copy(nil)
                case "q": NSApp.terminate(nil)
                case "x": cut(nil)
                case "v": paste(nil)
                case "z": undoManager?.undo()
                default: return false
                }
                return true
            }
            if modifiers == [.command, .shift], event.charactersIgnoringModifiers?.lowercased() == "z" {
                undoManager?.redo()
                return true
            }
        }
        return false
    }

    func jumpToPlaceholder(backward: Bool) -> Bool {
        guard highlightsPlaceholders, isEditable, !hasMarkedText() else { return false }
        let selection = selectedRange()
        let next = backward
            ? PlaceholderParser.previousPlaceholder(before: selection.location, in: string)
            : PlaceholderParser.nextPlaceholder(after: NSMaxRange(selection), in: string)
        guard let next else { return false }
        setSelectedRange(next.utf16Range)
        scrollRangeToVisible(next.utf16Range)
        return true
    }

    override func unmarkText() {
        super.unmarkText()
        refreshHighlights()
    }

    func clearHighlights() {
        guard let layoutManager, let textStorage else { return }
        let range = NSRange(location: 0, length: textStorage.length)
        layoutManager.removeTemporaryAttribute(.backgroundColor, forCharacterRange: range)
        layoutManager.removeTemporaryAttribute(.foregroundColor, forCharacterRange: range)
    }

    func refreshHighlights() {
        guard highlightsPlaceholders, !hasMarkedText(), let layoutManager, let textStorage else { return }
        // Temporary glyph attributes stay out of both the document and the undo stack.
        let range = NSRange(location: 0, length: textStorage.length)
        layoutManager.removeTemporaryAttribute(.backgroundColor, forCharacterRange: range)
        layoutManager.removeTemporaryAttribute(.foregroundColor, forCharacterRange: range)
        for span in PlaceholderParser.placeholders(in: string) {
            layoutManager.addTemporaryAttributes([
                .backgroundColor: NSColor.systemYellow.withAlphaComponent(0.32),
                .foregroundColor: NSColor.labelColor
            ], forCharacterRange: span.utf16Range)
        }
    }
}

@MainActor
final class PromptPanelController: NSObject, NSTextViewDelegate, NSWindowDelegate {
    private struct SceneStripState: Equatable {
        let hasDraft: Bool
        let selection: PromptWorkflow.SceneSelection
        let activeSceneID: String?
        let candidateIDs: [String]
        let autoMatchedID: String?
        let isEnabled: Bool
    }

    private let panel = EditorPanel(
        contentRect: NSRect(x: 0, y: 0, width: 640, height: 340),
        styleMask: [.titled, .closable, .resizable],
        backing: .buffered,
        defer: true
    )
    private let targetPicker = NSPopUpButton()
    private let modelPicker = NSPopUpButton()
    private let modePicker = NSSegmentedControl(labels: ["快速", "深度"], trackingMode: .selectOne, target: nil, action: nil)
    private let engineButton = NSButton(title: "", target: nil, action: nil)
    private let sceneStrip = NSStackView()
    private let originalDraftButton = NSButton(title: "", target: nil, action: nil)
    private let placeholder = NSTextField(wrappingLabelWithString: "输入你想做的事…（自动识别场景，按 ⌘↵ 直接优化）")
    private let editor = PromptEditor()
    private let previewEditor = PromptEditor()
    private let draftArea = NSView()
    private let previewArea = NSView()
    private let failedSpacer = NSView()
    private let placeholderBar = NSStackView()
    private let placeholderLabel = NSTextField(labelWithString: "")
    private let jumpPlaceholderButton = NSButton(title: "跳到下一处  Tab", target: nil, action: nil)
    private let summaryLabel = NSTextField(wrappingLabelWithString: "")
    private let feedback = NSTextField(wrappingLabelWithString: "")
    private let footerHint = NSTextField(labelWithString: "")
    private let backButton = NSButton(title: "返回修改", target: nil, action: nil)
    private let rerunButton = NSButton(title: "重新生成", target: nil, action: nil)
    private let submitButton = NSButton(title: "", target: nil, action: nil)

    private let defaults = UserDefaults.standard
    private(set) var knowledgeBase: KnowledgeBase?
    private var modelAliases: [String] = []
    private var workflow = PromptWorkflow()
    private var preferences = EnginePreferences()
    private var registry: EngineRegistry?
    private var sourceApp: NSRunningApplication?
    private var lastObservation: WindowObservation?
    private var windowTarget: AgentTarget?
    private var inferredWindowTarget: AgentTarget?
    private var detectedModel: String?
    private var modelRecognitionStatus: WindowModelRecognition.ModelRecognitionResult.Status = .noMatch
    private var targetOverride: AgentTarget?
    private var modelOverride: String?
    private var captureTask: Task<Void, Never>?
    private var rewriteTask: Task<Void, Never>?
    private var previewHadPlaceholders = false
    private var lastSceneStripState: SceneStripState?

    var shortcutLabel: String?
    var didCopy: ((Int) -> Void)?
    var configureShortcut: (() -> Void)?
    var configureEngine: (() -> Void)?
    var configureRecognition: (() -> Void)?

    private var recentTarget: AgentTarget? {
        let date = defaults.double(forKey: "recentTargetTime")
        guard Date.now.timeIntervalSince1970 - date < 30 * 24 * 3600 else { return nil }
        return defaults.string(forKey: "recentTarget").flatMap(AgentTarget.init(rawValue:))
    }

    private var effectiveWindowTarget: AgentTarget? { windowTarget ?? inferredWindowTarget }
    private var target: AgentTarget { targetOverride ?? automaticTarget }
    private var automaticTarget: AgentTarget {
        AgentTarget.explicit(in: workflow.draft) ?? effectiveWindowTarget ?? recentTarget ?? .general
    }
    private var automaticTargetTitle: String {
        if AgentTarget.explicit(in: workflow.draft) != nil { return "指定 · \(automaticTarget.title)" }
        if effectiveWindowTarget != nil { return "自动 · \(automaticTarget.title)" }
        if recentTarget != nil { return "上次 · \(automaticTarget.title)" }
        return "默认 · \(automaticTarget.title)"
    }
    private var model: String? { modelOverride ?? automaticModel }
    private var automaticModel: String? {
        guard let detectedModel else { return nil }
        if let targetOverride, targetOverride != effectiveWindowTarget { return nil }
        if let explicit = AgentTarget.explicit(in: workflow.draft), explicit != effectiveWindowTarget { return nil }
        return detectedModel
    }
    private var mode: RewriteMode { modePicker.selectedSegment == 1 ? .deep : .fast }
    private var selectedEngine: RewriteEngineID? { preferences.preferredEngine ?? registry?.recommendedEngineID }

    init(knowledgeBase: KnowledgeBase?) {
        self.knowledgeBase = knowledgeBase
        super.init()
        if let knowledgeBase {
            workflow.syncKnowledge(knowledgeBase)
        }
        configurePanel()
        updateModelPicker()
        refreshEngine()
    }

    func updateKnowledge(_ knowledge: KnowledgeBase) {
        knowledgeBase = knowledge
        // Keep the active generation snapshot stable until it finishes or returns to input.
        if workflow.step != .generating {
            workflow.syncKnowledge(knowledge)
            updateModelPicker()
        }
        refresh()
    }

    func refreshEngine() {
        preferences = .load(from: defaults)
        registry = EngineRegistry(preferences: preferences)
        refresh()
    }

    func show() {
        if panel.isVisible && panel.isKeyWindow {
            hide()
            return
        }

        let activeApp = NSWorkspace.shared.frontmostApplication
        let isExternalApp = activeApp != nil && activeApp?.processIdentifier != ProcessInfo.processInfo.processIdentifier
        let switchedApp = isExternalApp && activeApp?.processIdentifier != sourceApp?.processIdentifier
        if isExternalApp {
            sourceApp = activeApp
        }
        if switchedApp {
            if case .failed = workflow.step {
                resetToFreshInput(reobserve: false)
            } else if workflow.step == .preview {
                resetToFreshInput(reobserve: false)
            } else if workflow.step == .input {
                targetOverride = nil
                modelOverride = nil
            }
        }
        if workflow.step == .input {
            observeActiveWindow()
        }

        refresh()
        if let screen = NSScreen.screens.first(where: { $0.frame.contains(NSEvent.mouseLocation) }) ?? NSScreen.main {
            let frame = screen.visibleFrame
            panel.setFrameOrigin(NSPoint(x: frame.midX - panel.frame.width / 2, y: frame.midY - panel.frame.height / 2 + 36))
        } else {
            panel.center()
        }
        NSApp.activate()
        panel.makeKeyAndOrderFront(nil)
        focusCurrentStep()
    }

    func refreshRecognition() {
        guard workflow.step == .input else { return }
        observeActiveWindow()
        refresh()
    }

    private func observeActiveWindow() {
        let observation = WindowObservation.observe(sourceApp)
        lastObservation = observation
        windowTarget = observation.target
        inferredWindowTarget = nil
        detectedModel = nil
        recognizeModel(observation)
    }

    private func recognizeModel(_ observation: WindowObservation) {
        captureTask?.cancel()
        let allowScreenOCR = defaults.bool(forKey: "screenRecognition")
        let axGranted = RecognitionPermissions.accessibilityGranted
        guard (observation.windowID != nil || observation.pid != nil), (axGranted || allowScreenOCR) else {
            modelRecognitionStatus = allowScreenOCR ? .screenRecordingDenied : .screenRecordingDisabled
            return
        }
        let aliases = modelAliases
        let preferredAliases = observation.target.flatMap { knowledgeBase?.preferredModelAliases(for: $0) } ?? []
        captureTask = Task { [weak self] in
            let recognition = Task.detached(priority: .utility) {
                await WindowModelRecognition.detect(
                    observation: observation,
                    knownAliases: aliases,
                    preferredAliases: preferredAliases,
                    allowScreenOCR: allowScreenOCR
                )
            }
            let result = await withTaskCancellationHandler {
                await recognition.value
            } onCancel: {
                recognition.cancel()
            }
            guard !Task.isCancelled, let self, panel.isVisible, workflow.step == .input else { return }
            detectedModel = result.modelLabel
            modelRecognitionStatus = result.status
            if windowTarget == nil, let label = result.modelLabel {
                inferredWindowTarget = knowledgeBase?.agentTarget(forModelLabel: label)
            }
            refresh()
        }
    }

    private func hide() {
        captureTask?.cancel()
        if workflow.step == .generating { backToInput() }
        panel.orderOut(nil)
        if let sourceApp, !sourceApp.isTerminated { sourceApp.activate() }
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        hide()
        return false
    }

    private func configurePanel() {
        panel.delegate = self
        panel.title = "Raincoat Prompt"
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.minSize = NSSize(width: 520, height: 280)
        panel.maxSize = NSSize(width: 1000, height: 760)
        panel.level = .floating
        panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        panel.isReleasedWhenClosed = false
        panel.hidesOnDeactivate = true
        panel.isMovableByWindowBackground = true
        panel.autorecalculatesKeyViewLoop = true
        panel.submit = { [weak self] in self?.submit() }
        panel.rerun = { [weak self] in self?.rerunRewrite() }
        panel.newPrompt = { [weak self] in self?.startNewPrompt() }
        panel.escape = { [weak self] in
            guard let self else { return }
            if workflow.step == .input { hide() } else { backToInput() }
        }
        panel.dismiss = { [weak self] in self?.hide() }

        targetPicker.addItems(withTitles: ["自动"] + AgentTarget.allCases.map(\.title))
        modelPicker.menu?.autoenablesItems = false
        configurePicker(targetPicker, "目标 Agent", #selector(targetChanged))
        configurePicker(modelPicker, "目标模型", #selector(modelChanged))
        modePicker.setAccessibilityLabel("改写档位")
        modePicker.selectedSegment = 0
        modePicker.controlSize = .small
        modePicker.target = self
        modePicker.action = #selector(modeChanged)
        engineButton.bezelStyle = .inline
        engineButton.toolTip = "引擎与 API 设置…"
        connect(engineButton, #selector(showEngineSettings))

        let toolbar = NSStackView(views: [targetPicker, modelPicker, modePicker, makeSpacer(), engineButton])
        toolbar.spacing = 7
        toolbar.alignment = .centerY
        toolbar.setContentHuggingPriority(.required, for: .vertical)

        sceneStrip.orientation = .horizontal
        sceneStrip.alignment = .centerY
        sceneStrip.spacing = 6
        sceneStrip.setContentHuggingPriority(.required, for: .vertical)

        originalDraftButton.bezelStyle = .inline
        originalDraftButton.isBordered = false
        originalDraftButton.alignment = .left
        originalDraftButton.lineBreakMode = .byTruncatingTail
        originalDraftButton.font = .systemFont(ofSize: 12)
        originalDraftButton.contentTintColor = .secondaryLabelColor
        originalDraftButton.toolTip = "点击返回修改原话"
        originalDraftButton.setContentHuggingPriority(.required, for: .vertical)
        originalDraftButton.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        connect(originalDraftButton, #selector(backToInput))

        configureEditor(editor, in: draftArea, label: "任务原文")
        configureEditor(previewEditor, in: previewArea, label: "Prompt 正文")
        previewEditor.highlightsPlaceholders = true

        placeholder.font = .systemFont(ofSize: 16)
        placeholder.textColor = .placeholderTextColor
        placeholder.maximumNumberOfLines = 2
        placeholder.translatesAutoresizingMaskIntoConstraints = false
        draftArea.addSubview(placeholder)

        draftArea.setContentHuggingPriority(.defaultLow, for: .vertical)
        previewArea.setContentHuggingPriority(.defaultLow, for: .vertical)
        failedSpacer.setContentHuggingPriority(.init(1), for: .vertical)
        failedSpacer.setContentCompressionResistancePriority(.init(1), for: .vertical)

        placeholderLabel.font = .systemFont(ofSize: 12, weight: .medium)
        placeholderLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        jumpPlaceholderButton.bezelStyle = .inline
        jumpPlaceholderButton.controlSize = .small
        jumpPlaceholderButton.toolTip = "跳转到下一处待补充（Tab）"
        connect(jumpPlaceholderButton, #selector(jumpToNextPlaceholder))
        placeholderBar.orientation = .horizontal
        placeholderBar.alignment = .centerY
        placeholderBar.spacing = 8
        placeholderBar.setContentHuggingPriority(.required, for: .vertical)
        for view in [placeholderLabel, makeSpacer(), jumpPlaceholderButton] {
            placeholderBar.addArrangedSubview(view)
        }

        summaryLabel.maximumNumberOfLines = 2
        summaryLabel.font = .systemFont(ofSize: 12)
        summaryLabel.textColor = .secondaryLabelColor
        summaryLabel.setContentHuggingPriority(.required, for: .vertical)

        feedback.font = .systemFont(ofSize: 12)
        feedback.maximumNumberOfLines = 2
        feedback.setContentHuggingPriority(.required, for: .vertical)

        footerHint.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
        footerHint.textColor = .secondaryLabelColor
        footerHint.lineBreakMode = .byTruncatingTail
        footerHint.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        submitButton.bezelStyle = .rounded
        submitButton.toolTip = "⌘↵"
        submitButton.contentTintColor = .controlAccentColor
        connect(submitButton, #selector(submit))
        connect(backButton, #selector(backToInput))
        rerunButton.bezelStyle = .rounded
        rerunButton.toolTip = "⌘R"
        connect(rerunButton, #selector(rerunRewrite))

        let footer = NSStackView(views: [footerHint, makeSpacer(), backButton, rerunButton, submitButton])
        footer.alignment = .centerY
        footer.spacing = 8
        footer.setContentHuggingPriority(.required, for: .vertical)

        let body = NSStackView(views: [
            toolbar, sceneStrip, originalDraftButton, draftArea, previewArea,
            failedSpacer, placeholderBar, summaryLabel, feedback, footer
        ])
        body.orientation = .vertical
        body.alignment = .leading
        body.spacing = 9
        body.translatesAutoresizingMaskIntoConstraints = false
        let container = NSView()
        panel.contentView = container
        container.addSubview(body)
        NSLayoutConstraint.activate([
            body.topAnchor.constraint(equalTo: container.topAnchor, constant: 18),
            body.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -16),
            body.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 20),
            body.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -20),
            placeholder.topAnchor.constraint(equalTo: draftArea.topAnchor, constant: 14),
            placeholder.leadingAnchor.constraint(equalTo: draftArea.leadingAnchor, constant: 18),
            placeholder.trailingAnchor.constraint(lessThanOrEqualTo: draftArea.trailingAnchor, constant: -18)
        ])
        for view in [
            toolbar, sceneStrip, originalDraftButton, draftArea, previewArea,
            failedSpacer, placeholderBar, summaryLabel, feedback, footer
        ] {
            // Hidden arranged views detach from their stack.
            let width = view.widthAnchor.constraint(equalTo: body.widthAnchor)
            width.priority = .defaultHigh
            width.isActive = true
        }
        draftArea.heightAnchor.constraint(greaterThanOrEqualToConstant: 150).isActive = true
        previewArea.heightAnchor.constraint(greaterThanOrEqualToConstant: 135).isActive = true
    }

    private func makeSpacer() -> NSView {
        let view = NSView()
        view.setContentHuggingPriority(.init(1), for: .horizontal)
        view.setContentCompressionResistancePriority(.init(1), for: .horizontal)
        return view
    }

    private func configureEditor(_ editor: PromptEditor, in area: NSView, label: String) {
        let scroll = NSScrollView()
        scroll.borderType = .bezelBorder
        scroll.hasVerticalScroller = true
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.setContentHuggingPriority(.defaultLow, for: .vertical)
        scroll.documentView = editor
        area.addSubview(scroll)
        NSLayoutConstraint.activate([
            scroll.topAnchor.constraint(equalTo: area.topAnchor),
            scroll.bottomAnchor.constraint(equalTo: area.bottomAnchor),
            scroll.leadingAnchor.constraint(equalTo: area.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: area.trailingAnchor)
        ])
        editor.backgroundColor = .textBackgroundColor
        editor.textColor = .textColor
        editor.font = .systemFont(ofSize: 16)
        editor.isRichText = false
        editor.importsGraphics = false
        editor.isAutomaticQuoteSubstitutionEnabled = false
        editor.isAutomaticDashSubstitutionEnabled = false
        editor.isAutomaticTextReplacementEnabled = false
        editor.allowsUndo = true
        editor.isHorizontallyResizable = false
        editor.isVerticallyResizable = true
        editor.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        editor.autoresizingMask = [.width]
        editor.textContainer?.widthTracksTextView = true
        editor.textContainerInset = NSSize(width: 14, height: 13)
        editor.delegate = self
        editor.setAccessibilityLabel(label)
    }

    private func configurePicker(_ picker: NSPopUpButton, _ label: String, _ action: Selector) {
        picker.controlSize = .small
        picker.setAccessibilityLabel(label)
        picker.toolTip = label
        picker.target = self
        picker.action = action
    }

    private func connect(_ button: NSButton, _ action: Selector) {
        button.target = self
        button.action = action
    }

    private func updateModelPicker() {
        modelAliases = knowledgeBase?.allKnownModelAliases ?? []
        modelPicker.removeAllItems()
        modelPicker.addItems(withTitles: ["自动", "上次使用"] + modelAliases)
        modelPicker.menu?.addItem(.separator())
        modelPicker.addItem(withTitle: "检查自动识别与权限…")
    }

    private func refresh() {
        let input = workflow.step == .input
        let generating = workflow.step == .generating
        let previewing = workflow.step == .preview
        let error: String?
        if case .failed(let detail) = workflow.step { error = detail } else { error = nil }

        draftArea.isHidden = !input
        previewArea.isHidden = input || error != nil
        failedSpacer.isHidden = error == nil
        placeholder.isHidden = !editor.string.isEmpty

        let oneLineDraft = workflow.draft
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        originalDraftButton.isHidden = input || oneLineDraft.isEmpty
        originalDraftButton.title = "原话：\(oneLineDraft)"
        originalDraftButton.isEnabled = !generating

        updateSceneStrip(isGenerating: generating)
        updatePlaceholderBar(isPreviewing: previewing)

        summaryLabel.isHidden = workflow.summary == nil || (!previewing && !generating)
        summaryLabel.stringValue = workflow.summary.map { "改写说明：\($0)" } ?? ""

        feedback.stringValue = error ?? ""
        feedback.textColor = .systemRed
        feedback.isHidden = error == nil

        backButton.isHidden = input
        backButton.title = generating ? "停止" : "返回修改"
        rerunButton.isHidden = !previewing
        submitButton.isHidden = generating
        submitButton.isEnabled = previewing ? workflow.copyablePrompt != nil : (workflow.hasDraft && knowledgeBase != nil)
        submitButton.title = previewing ? "复制并关闭" : error != nil ? "重试" : "优化 Prompt"

        footerHint.stringValue = footerHintText(input: input, generating: generating, previewing: previewing, error: error)
        footerHint.isHidden = footerHint.stringValue.isEmpty

        targetPicker.item(at: 0)?.title = automaticTargetTitle
        targetPicker.selectItem(at: targetOverride.flatMap { AgentTarget.allCases.firstIndex(of: $0) }.map { $0 + 1 } ?? 0)
        targetPicker.synchronizeTitleAndSelectedItem()
        targetPicker.toolTip = (lastObservation?.needsAccessibilityPermission == true && effectiveWindowTarget == nil)
            ? "需在菜单栏授权「辅助功能」以识别浏览器/ChatGPT 窗口标题"
            : "目标 Agent"

        modelPicker.item(at: 0)?.title = automaticModel.map { "自动 · \($0)" }
            ?? (modelRecognitionStatus == .screenRecordingDenied ? "模型 · 待录屏授权" : "模型 · 自动")
        let priorModel = defaults.string(forKey: "model-\(target.rawValue)")
        modelPicker.item(at: 1)?.title = priorModel.map { "上次 · \($0)" } ?? "无上次模型"
        modelPicker.item(at: 1)?.isEnabled = priorModel != nil
        modelPicker.selectItem(at: modelOverride.map { selected in
            modelAliases.firstIndex(of: selected).map { $0 + 2 } ?? 1
        } ?? 0)
        modelPicker.synchronizeTitleAndSelectedItem()

        let controlsEnabled = !generating
        targetPicker.isEnabled = controlsEnabled
        modelPicker.isEnabled = controlsEnabled
        modePicker.isEnabled = controlsEnabled

        let available = registry?.descriptors.first { $0.id == selectedEngine }?.isAvailable == true
        if let selectedEngine {
            engineButton.title = available ? selectedEngine.displayName : "\(selectedEngine.displayName) · 待设置"
        } else {
            engineButton.title = "引擎设置…"
        }
        if error != nil { engineButton.title = "引擎设置…" }
    }

    private func footerHintText(input: Bool, generating: Bool, previewing: Bool, error: String?) -> String {
        if input {
            if !workflow.hasDraft, let shortcutLabel {
                return "⌘↵ 优化 Prompt   ·   \(shortcutLabel) 唤起"
            }
            return "⌘↵ 优化 Prompt"
        }
        if generating {
            return workflow.isRetrying ? "正在精简优化…" : "正在改写…"
        }
        if previewing {
            return workflow.unfilledCount > 0 ? "Tab 跳填 · ⌘R 重跑 · ⌘↵ 复制" : "⌘R 重跑 · ⌘↵ 复制"
        }
        return error == nil ? "" : "⌘↵ 重试"
    }

    private func updatePlaceholderBar(isPreviewing: Bool) {
        let unfilled = workflow.unfilledCount
        let shouldShow = isPreviewing && (unfilled > 0 || previewHadPlaceholders)
        placeholderBar.isHidden = !shouldShow
        guard shouldShow else { return }
        if unfilled > 0 {
            placeholderLabel.stringValue = "还有 \(unfilled) 处待补充"
            placeholderLabel.textColor = .systemOrange
            jumpPlaceholderButton.isHidden = false
        } else {
            placeholderLabel.stringValue = "✓ 待补充项已全部填完"
            placeholderLabel.textColor = .systemGreen
            jumpPlaceholderButton.isHidden = true
        }
    }

    private func updateSceneStrip(isGenerating: Bool) {
        let candidates = workflow.visibleSceneCandidates
        let shouldHide = isGenerating && workflow.scene == nil
        sceneStrip.isHidden = shouldHide
        guard !shouldHide else { return }

        let state = SceneStripState(
            hasDraft: workflow.hasDraft,
            selection: workflow.sceneSelection,
            activeSceneID: workflow.scene?.id,
            candidateIDs: candidates.map(\.id),
            autoMatchedID: workflow.classification.scene?.id,
            isEnabled: !isGenerating
        )
        guard state != lastSceneStripState else { return }
        lastSceneStripState = state

        for view in sceneStrip.arrangedSubviews {
            sceneStrip.removeArrangedSubview(view)
            view.removeFromSuperview()
        }

        let enabled = state.isEnabled
        if let active = candidates.first {
            let activeButton = NSButton(title: "✦ \(active.displayName)", target: self, action: #selector(showSceneMenu(_:)))
            activeButton.setButtonType(.pushOnPushOff)
            activeButton.bezelStyle = .rounded
            activeButton.controlSize = .small
            activeButton.state = .on
            activeButton.contentTintColor = .controlAccentColor
            activeButton.toolTip = "当前识别场景，点击切换"
            activeButton.isEnabled = enabled
            sceneStrip.addArrangedSubview(activeButton)

            let clearButton: NSButton
            if let icon = NSImage(systemSymbolName: "xmark", accessibilityDescription: "不使用场景")?
                .withSymbolConfiguration(.init(pointSize: 10, weight: .medium)) {
                clearButton = NSButton(image: icon, target: self, action: #selector(clearScene))
            } else {
                clearButton = NSButton(title: "×", target: self, action: #selector(clearScene))
            }
            clearButton.bezelStyle = .inline
            clearButton.isBordered = false
            clearButton.controlSize = .small
            clearButton.contentTintColor = .secondaryLabelColor
            clearButton.toolTip = "不使用场景（按通用优化）"
            clearButton.isEnabled = enabled
            sceneStrip.addArrangedSubview(clearButton)

            for candidate in candidates.dropFirst() {
                let button = NSButton(title: candidate.displayName, target: self, action: #selector(selectCandidateScene(_:)))
                button.bezelStyle = .recessed
                button.controlSize = .small
                button.tag = workflow.availableScenes.firstIndex(where: { $0.id == candidate.id }) ?? -1
                button.toolTip = "切换为「\(candidate.displayName)」场景"
                button.isEnabled = enabled
                sceneStrip.addArrangedSubview(button)
            }

            let switchButton = NSButton(title: "切换 ▾", target: self, action: #selector(showSceneMenu(_:)))
            switchButton.bezelStyle = .inline
            switchButton.controlSize = .small
            switchButton.contentTintColor = .secondaryLabelColor
            switchButton.toolTip = "选择其他场景"
            switchButton.isEnabled = enabled
            sceneStrip.addArrangedSubview(switchButton)
        } else {
            let title = (workflow.sceneSelection == .none && workflow.hasDraft) ? "通用优化 · + 场景" : "+ 场景"
            let addButton = NSButton(title: title, target: self, action: #selector(showSceneMenu(_:)))
            addButton.bezelStyle = .inline
            addButton.controlSize = .small
            addButton.contentTintColor = .secondaryLabelColor
            addButton.toolTip = "手动选择场景"
            addButton.isEnabled = enabled
            sceneStrip.addArrangedSubview(addButton)
        }

        sceneStrip.addArrangedSubview(makeSpacer())
    }

    private func focusCurrentStep() {
        switch workflow.step {
        case .input: panel.makeFirstResponder(editor)
        case .generating: panel.makeFirstResponder(backButton)
        case .preview: panel.makeFirstResponder(previewEditor)
        case .failed: panel.makeFirstResponder(submitButton)
        }
    }

    @objc private func showEngineSettings() { configureEngine?() }

    @objc private func jumpToNextPlaceholder() {
        guard workflow.step == .preview else { return }
        panel.makeFirstResponder(previewEditor)
        _ = previewEditor.jumpToPlaceholder(backward: false)
    }

    @objc private func showSceneMenu(_ sender: NSButton) {
        if sender.title.hasPrefix("✦") {
            sender.state = .on
        }
        guard workflow.step != .generating else { return }

        let menu = NSMenu()
        let autoTitle = workflow.classification.scene.map { "自动识别（\($0.displayName)）" } ?? "自动识别"
        let autoItem = NSMenuItem(title: autoTitle, action: #selector(restoreAutoScene), keyEquivalent: "")
        autoItem.target = self
        autoItem.state = workflow.sceneSelection == .automatic ? .on : .off
        menu.addItem(autoItem)

        let noneItem = NSMenuItem(title: "不使用场景（通用优化）", action: #selector(clearScene), keyEquivalent: "")
        noneItem.target = self
        noneItem.state = workflow.sceneSelection == .none ? .on : .off
        menu.addItem(noneItem)

        menu.addItem(.separator())

        let activeID = workflow.scene?.id
        for (index, scene) in workflow.availableScenes.enumerated() {
            let item = NSMenuItem(title: scene.displayName, action: #selector(pickSceneFromMenu(_:)), keyEquivalent: "")
            item.target = self
            item.tag = index
            item.state = activeID == scene.id ? .on : .off
            menu.addItem(item)
        }

        menu.popUp(positioning: nil, at: NSPoint(x: 0, y: sender.bounds.height + 4), in: sender)
    }

    @objc private func selectCandidateScene(_ sender: NSButton) {
        let scenes = workflow.availableScenes
        guard scenes.indices.contains(sender.tag) else { return }
        applySceneChange(scenes[sender.tag].id)
    }

    @objc private func pickSceneFromMenu(_ sender: NSMenuItem) {
        let scenes = workflow.availableScenes
        guard scenes.indices.contains(sender.tag) else { return }
        applySceneChange(scenes[sender.tag].id)
    }

    @objc private func clearScene() {
        applySceneChange(nil)
    }

    @objc private func restoreAutoScene() {
        guard workflow.step != .generating else { return }
        workflow.restoreAutomaticScene(using: knowledgeBase)
        if workflow.step == .preview {
            startRewrite()
        } else {
            refresh()
            if workflow.step == .input { focusCurrentStep() }
        }
    }

    private func applySceneChange(_ id: String?) {
        guard workflow.step != .generating else { return }
        workflow.selectScene(id, using: knowledgeBase)
        if workflow.step == .preview {
            startRewrite()
        } else {
            refresh()
            if workflow.step == .input { focusCurrentStep() }
        }
    }

    func textDidChange(_ notification: Notification) {
        if (notification.object as? NSTextView) === editor {
            placeholder.isHidden = !editor.string.isEmpty
            guard !editor.hasMarkedText() else { return }
            workflow.updateDraft(editor.string, using: knowledgeBase)
        } else if (notification.object as? NSTextView) === previewEditor {
            guard !previewEditor.hasMarkedText() else { return }
            workflow.editPreview(previewEditor.string)
            previewEditor.refreshHighlights()
        }
        refresh()
    }

    @objc private func targetChanged() {
        let index = targetPicker.indexOfSelectedItem - 1
        targetOverride = AgentTarget.allCases.indices.contains(index) ? AgentTarget.allCases[index] : nil
        modelOverride = nil
        if workflow.step == .preview {
            startRewrite()
        } else {
            refresh()
        }
    }

    @objc private func modelChanged() {
        let recognitionIndex = 3 + modelAliases.count
        switch modelPicker.indexOfSelectedItem {
        case 0: modelOverride = nil
        case 1: modelOverride = defaults.string(forKey: "model-\(target.rawValue)")
        case let index where modelAliases.indices.contains(index - 2): modelOverride = modelAliases[index - 2]
        case recognitionIndex:
            refresh()
            configureRecognition?()
            return
        default: return
        }
        if workflow.step == .preview {
            startRewrite()
        } else {
            refresh()
        }
    }

    @objc private func modeChanged() {
        if workflow.step == .preview {
            startRewrite()
        } else {
            refresh()
        }
    }

    @objc private func backToInput() {
        rewriteTask?.cancel()
        rewriteTask = nil
        workflow.backToInput()
        previewHadPlaceholders = false
        previewEditor.isEditable = false
        previewEditor.textColor = .textColor
        previewEditor.clearHighlights()
        updateModelPicker()
        if editor.string != workflow.draft {
            editor.string = workflow.draft
        }
        refresh()
        focusCurrentStep()
    }

    @objc private func startNewPrompt() {
        resetToFreshInput(reobserve: true)
        refresh()
        focusCurrentStep()
    }

    @objc private func rerunRewrite() {
        switch workflow.step {
        case .preview, .failed:
            startRewrite()
        case .input, .generating:
            break
        }
    }

    @objc private func submit() {
        switch workflow.step {
        case .input:
            guard !editor.hasMarkedText() else { return }
            workflow.updateDraft(editor.string, using: knowledgeBase)
            startRewrite()
        case .failed:
            startRewrite()
        case .preview:
            copyAndClose()
        case .generating:
            break
        }
    }

    private func startRewrite() {
        guard let knowledgeBase, let prompt = workflow.startRewrite(
            using: knowledgeBase, target: target, modelLabel: model, mode: mode
        ) else { return }
        captureTask?.cancel()
        previewHadPlaceholders = false
        previewEditor.isEditable = false
        previewEditor.textColor = .textColor
        previewEditor.clearHighlights()
        previewEditor.string = ""
        previewEditor.breakUndoCoalescing()
        previewEditor.undoManager?.removeAllActions(withTarget: previewEditor)

        do {
            guard let registry, let selectedEngine else {
                throw RewriteEngineError.invalidConfiguration("未发现本机 CLI 或已配置的兼容 API。")
            }
            let engine = try registry.makeEngine(selectedEngine)
            refresh()
            focusCurrentStep()
            rewriteTask = Task { [weak self] in
                do {
                    for try await event in engine.streamRewrite(prompt) {
                        guard !Task.isCancelled, let self else { return }
                        workflow.receive(event)
                        if case .completed = event {
                            previewHadPlaceholders = workflow.unfilledCount > 0
                            previewEditor.isEditable = true
                        }
                        syncPreviewEditor()
                        refresh()
                        if case .completed = event {
                            previewEditor.setSelectedRange(NSRange(location: 0, length: 0))
                            previewEditor.scrollRangeToVisible(NSRange(location: 0, length: 0))
                            if panel.isVisible && panel.isKeyWindow {
                                focusCurrentStep()
                            }
                        }
                    }
                    guard !Task.isCancelled, let self else { return }
                    if workflow.step == .generating { throw RewriteEngineError.emptyResponse }
                    rewriteTask = nil
                } catch {
                    guard !Task.isCancelled, let self else { return }
                    failRewrite(error)
                }
            }
        } catch {
            failRewrite(error)
        }
    }

    private func syncPreviewEditor() {
        if previewEditor.string != workflow.preview {
            previewEditor.string = workflow.preview
        }
        if workflow.isShowingStaleRetryPreview {
            previewEditor.textColor = .secondaryLabelColor
            previewEditor.clearHighlights()
        } else {
            previewEditor.textColor = .textColor
            previewEditor.refreshHighlights()
        }
    }

    private func failRewrite(_ error: Error) {
        // CLI diagnostics can contain arbitrary text. Keep the UI to the exit code.
        if case RewriteEngineError.processFailed(let code, _) = error {
            workflow.fail(RewriteEngineError.processFailed(exitCode: code, stderr: "").localizedDescription)
        } else {
            workflow.fail(error.localizedDescription)
        }
        rewriteTask = nil
        previewEditor.isEditable = false
        previewEditor.textColor = .textColor
        previewEditor.clearHighlights()
        refresh()
        if panel.isVisible && panel.isKeyWindow {
            focusCurrentStep()
        }
    }

    private func resetToFreshInput(reobserve: Bool) {
        rewriteTask?.cancel()
        rewriteTask = nil
        workflow.reset()
        previewHadPlaceholders = false
        editor.string = ""
        editor.undoManager?.removeAllActions(withTarget: editor)
        previewEditor.string = ""
        previewEditor.isEditable = false
        previewEditor.textColor = .textColor
        previewEditor.clearHighlights()
        targetOverride = nil
        modelOverride = nil
        windowTarget = nil
        inferredWindowTarget = nil
        detectedModel = nil
        lastObservation = nil
        targetPicker.selectItem(at: 0)
        updateModelPicker()
        if reobserve {
            observeActiveWindow()
        }
    }

    private func copyAndClose() {
        guard !previewEditor.hasMarkedText() else { return }
        workflow.editPreview(previewEditor.string)
        guard let prompt = workflow.copyablePrompt else { return }
        let clipboard = NSPasteboard.general
        clipboard.clearContents()
        guard clipboard.setString(prompt, forType: .string) else {
            feedback.stringValue = "剪贴板写入失败，请重试"
            feedback.isHidden = false
            return
        }
        let unfilled = workflow.unfilledCount
        defaults.set(target.rawValue, forKey: "recentTarget")
        defaults.set(Date.now.timeIntervalSince1970, forKey: "recentTargetTime")
        if let model { defaults.set(model, forKey: "model-\(target.rawValue)") }
        resetToFreshInput(reobserve: false)
        hide()
        didCopy?(unfilled)
    }
}
