import AppKit
import Carbon.HIToolbox
import PromptCore

@MainActor
private final class EditorPanel: NSPanel {
    var submit: ((Bool) -> Void)?
    var escape: (() -> Void)?
    var dismiss: (() -> Void)?

    override var canBecomeKey: Bool { true }

    override func sendEvent(_ event: NSEvent) {
        if event.type == .keyDown, (firstResponder as? NSTextView)?.hasMarkedText() != true {
            let modifiers = event.modifierFlags.intersection([.command, .option, .control, .shift])
            switch (Int(event.keyCode), modifiers) {
            case (kVK_Return, .command), (kVK_ANSI_KeypadEnter, .command):
                submit?(false)
                return
            case (kVK_Return, [.command, .shift]), (kVK_ANSI_KeypadEnter, [.command, .shift]):
                submit?(true)
                return
            case (kVK_Tab, []), (kVK_Tab, .shift):
                if let editor = firstResponder as? PromptEditor,
                   editor.jumpToPlaceholder(backward: modifiers == .shift) { return }
            case (kVK_Escape, []):
                escape?()
                return
            default:
                if modifiers == .command, event.charactersIgnoringModifiers?.lowercased() == "w" {
                    dismiss?()
                    return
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
    private let panel = EditorPanel(
        contentRect: NSRect(x: 0, y: 0, width: 678, height: 425),
        styleMask: [.titled, .closable], backing: .buffered, defer: true
    )
    private let heading = NSTextField(labelWithString: "Raincoat Prompt")
    private let hint = NSTextField(labelWithString: "")
    private let feedback = NSTextField(wrappingLabelWithString: "")
    private let placeholder = NSTextField(labelWithString: "例如，分析最近两周的退货率，找出主要变化。")
    private let editor = PromptEditor()
    private let previewEditor = PromptEditor()
    private let draftArea = NSView()
    private let previewArea = NSView()
    private let scenesBar = NSStackView()
    private let fieldsLabel = NSTextField(labelWithString: "补充信息（可选）")
    private let noSceneHint = NSTextField(wrappingLabelWithString: "可直接按 ⌘↵ 做最小必要增量优化，也可点选上方场景补充上下文。")
    private let fieldStack = NSStackView()
    private let confirmationArea = NSStackView()
    private var fields: [(String, NSTextField)] = []
    private let summaryButton = NSButton(checkboxWithTitle: "加深思路摘要", target: nil, action: nil)
    private let summaryLabel = NSTextField(wrappingLabelWithString: "")
    private let targetPicker = NSPopUpButton()
    private let modelPicker = NSPopUpButton()
    private let modePicker = NSSegmentedControl(labels: ["快速", "深度"], trackingMode: .selectOne, target: nil, action: nil)
    private let engineButton = NSButton(title: "", target: nil, action: nil)
    private let submitButton = NSButton(title: "", target: nil, action: nil)
    private let backButton = NSButton(title: "返回修改", target: nil, action: nil)
    private let directButton = NSButton(title: "直接优化", target: nil, action: nil)
    private let shortcutSettingsButton = NSButton(title: "唤起设置…", target: nil, action: nil)

    private let defaults = UserDefaults.standard
    private(set) var knowledgeBase: KnowledgeBase?
    private var modelAliases: [String] = []
    private var workflow = PromptWorkflow()
    private var preferences = EnginePreferences()
    private var registry: EngineRegistry?
    private var sourceApp: NSRunningApplication?
    private var windowTarget: AgentTarget?
    private var detectedModel: String?
    private var targetOverride: AgentTarget?
    private var modelOverride: String?
    private var captureTask: Task<Void, Never>?
    private var rewriteTask: Task<Void, Never>?
    private var isRetrying = false

    var shortcutLabel: String?
    var didCopy: ((Int) -> Void)?
    var configureShortcut: (() -> Void)?
    var configureEngine: (() -> Void)?

    private var recentTarget: AgentTarget? {
        let date = defaults.double(forKey: "recentTargetTime")
        guard Date.now.timeIntervalSince1970 - date < 30 * 24 * 3600 else { return nil }
        return defaults.string(forKey: "recentTarget").flatMap(AgentTarget.init(rawValue:))
    }

    private var target: AgentTarget { targetOverride ?? automaticTarget }
    private var automaticTarget: AgentTarget {
        AgentTarget.explicit(in: workflow.draft) ?? windowTarget ?? recentTarget ?? .general
    }
    private var model: String? { modelOverride ?? automaticModel }
    private var automaticModel: String? { target == windowTarget ? detectedModel : nil }
    private var mode: RewriteMode { modePicker.selectedSegment == 1 ? .deep : .fast }
    private var selectedEngine: RewriteEngineID? { preferences.preferredEngine ?? registry?.recommendedEngineID }

    init(knowledgeBase: KnowledgeBase?) {
        self.knowledgeBase = knowledgeBase
        super.init()
        configurePanel()
        updateModelPicker()
        refreshEngine()
    }

    func updateKnowledge(_ knowledge: KnowledgeBase) {
        knowledgeBase = knowledge
        // A confirmed scene uses its own snapshot through completion and retry.
        if workflow.step == .input { updateModelPicker() }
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
        if activeApp?.processIdentifier != ProcessInfo.processInfo.processIdentifier {
            sourceApp = activeApp
        }
        if workflow.step == .input {
            let observation = WindowObservation.observe(sourceApp)
            windowTarget = observation.target
            detectedModel = nil
            recognizeModel(observation)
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

    private func recognizeModel(_ observation: WindowObservation) {
        captureTask?.cancel()
        guard windowTarget != nil, let windowID = observation.windowID, defaults.bool(forKey: "screenRecognition") else { return }
        let aliases = modelAliases
        captureTask = Task { [weak self] in
            let recognition = Task.detached(priority: .utility) {
                try? await WindowModelRecognition.detect(windowID: windowID, knownAliases: aliases)
            }
            let label = await withTaskCancellationHandler {
                await recognition.value
            } onCancel: {
                recognition.cancel()
            }
            guard !Task.isCancelled, let self, panel.isVisible, workflow.step == .input else { return }
            detectedModel = label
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
        panel.level = .floating
        panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        panel.isReleasedWhenClosed = false
        panel.hidesOnDeactivate = true
        panel.isMovableByWindowBackground = true
        panel.autorecalculatesKeyViewLoop = true
        panel.submit = { [weak self] direct in
            if direct { self?.directRewrite() } else { self?.submit() }
        }
        panel.escape = { [weak self] in
            guard let self else { return }
            if workflow.step == .confirmation { backToInput() } else { hide() }
        }
        panel.dismiss = { [weak self] in self?.hide() }

        heading.font = .systemFont(ofSize: 23, weight: .semibold)
        hint.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
        hint.textColor = .secondaryLabelColor
        feedback.font = .systemFont(ofSize: 12)
        feedback.maximumNumberOfLines = 2
        placeholder.font = .systemFont(ofSize: 16)
        placeholder.textColor = .placeholderTextColor

        targetPicker.addItems(withTitles: ["自动"] + AgentTarget.allCases.map(\.title))
        modelPicker.menu?.autoenablesItems = false
        configurePicker(targetPicker, "目标 Agent", #selector(targetChanged))
        configurePicker(modelPicker, "目标模型", #selector(modelChanged))
        modePicker.setAccessibilityLabel("改写档位")
        modePicker.selectedSegment = 0
        modePicker.controlSize = .small
        engineButton.bezelStyle = .inline
        engineButton.toolTip = "引擎与 API 设置…"
        connect(engineButton, #selector(showEngineSettings))

        let toolbar = NSStackView(views: [targetPicker, modelPicker, modePicker, NSView(), engineButton])
        toolbar.spacing = 7
        toolbar.alignment = .centerY
        let header = NSStackView(views: [heading, NSView(), hint])
        header.alignment = .firstBaseline

        configureEditor(editor, in: draftArea, label: "任务原文")
        configureEditor(previewEditor, in: previewArea, label: "Prompt 正文")
        previewEditor.highlightsPlaceholders = true
        placeholder.translatesAutoresizingMaskIntoConstraints = false
        draftArea.addSubview(placeholder)

        scenesBar.orientation = .vertical
        scenesBar.alignment = .leading
        scenesBar.spacing = 5
        let scenesLabel = NSTextField(labelWithString: "场景")
        scenesLabel.font = .systemFont(ofSize: 13, weight: .semibold)
        fieldsLabel.font = .systemFont(ofSize: 13, weight: .semibold)
        noSceneHint.font = .systemFont(ofSize: 12)
        noSceneHint.textColor = .secondaryLabelColor
        fieldStack.orientation = .vertical
        fieldStack.alignment = .leading
        fieldStack.spacing = 7
        confirmationArea.orientation = .vertical
        confirmationArea.alignment = .leading
        confirmationArea.spacing = 9
        for view in [scenesLabel, scenesBar, noSceneHint, fieldsLabel, fieldStack, NSView()] {
            confirmationArea.addArrangedSubview(view)
        }

        summaryButton.toolTip = "展开或收起加深思路摘要"
        connect(summaryButton, #selector(toggleSummary))
        summaryLabel.maximumNumberOfLines = 2
        summaryLabel.font = .systemFont(ofSize: 12)
        summaryLabel.textColor = .secondaryLabelColor

        submitButton.bezelStyle = .rounded
        submitButton.toolTip = "⌘↵"
        submitButton.contentTintColor = .controlAccentColor
        connect(submitButton, #selector(submit))
        connect(backButton, #selector(backToInput))
        connect(directButton, #selector(directRewrite))
        directButton.toolTip = "⌘⇧↵"
        connect(shortcutSettingsButton, #selector(showShortcutSettings))
        let footer = NSStackView(views: [shortcutSettingsButton, NSView(), backButton, directButton, submitButton])
        footer.alignment = .centerY
        footer.spacing = 8

        let body = NSStackView(views: [
            header, toolbar, draftArea, confirmationArea, previewArea, summaryButton, summaryLabel, feedback, footer
        ])
        body.orientation = .vertical
        body.alignment = .leading
        body.spacing = 11
        body.translatesAutoresizingMaskIntoConstraints = false
        let container = NSView()
        panel.contentView = container
        container.addSubview(body)
        NSLayoutConstraint.activate([
            body.topAnchor.constraint(equalTo: container.topAnchor, constant: 22),
            body.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -18),
            body.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 22),
            body.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -22),
            placeholder.topAnchor.constraint(equalTo: draftArea.topAnchor, constant: 16),
            placeholder.leadingAnchor.constraint(equalTo: draftArea.leadingAnchor, constant: 20),
            placeholder.trailingAnchor.constraint(lessThanOrEqualTo: draftArea.trailingAnchor, constant: -20)
        ])
        for view in [header, toolbar, draftArea, confirmationArea, previewArea, summaryLabel, feedback, footer] {
            // Hidden arranged views detach from their stack.
            let width = view.widthAnchor.constraint(equalTo: body.widthAnchor)
            width.priority = .defaultHigh
            width.isActive = true
        }
        fieldStack.widthAnchor.constraint(equalTo: confirmationArea.widthAnchor).isActive = true
        noSceneHint.widthAnchor.constraint(lessThanOrEqualTo: confirmationArea.widthAnchor).isActive = true
        draftArea.heightAnchor.constraint(greaterThanOrEqualToConstant: 165).isActive = true
        previewArea.heightAnchor.constraint(greaterThanOrEqualToConstant: 135).isActive = true
    }

    private func configureEditor(_ editor: PromptEditor, in area: NSView, label: String) {
        let scroll = NSScrollView()
        scroll.borderType = .bezelBorder
        scroll.hasVerticalScroller = true
        scroll.translatesAutoresizingMaskIntoConstraints = false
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
    }

    private func refresh() {
        let input = workflow.step == .input
        let confirming = workflow.step == .confirmation
        let generating = workflow.step == .generating
        let previewing = workflow.step == .preview
        let error: String?
        if case .failed(let detail) = workflow.step { error = detail } else { error = nil }

        draftArea.isHidden = !input
        confirmationArea.isHidden = !confirming
        previewArea.isHidden = input || confirming || error != nil
        placeholder.isHidden = !editor.string.isEmpty
        shortcutSettingsButton.isHidden = !input
        directButton.isHidden = !input
        directButton.isEnabled = workflow.hasDraft && knowledgeBase != nil
        backButton.isHidden = input
        backButton.title = generating ? "停止 / 返回修改" : "返回修改"
        submitButton.isHidden = generating
        submitButton.isEnabled = previewing ? workflow.copyablePrompt != nil : directButton.isEnabled
        submitButton.title = input ? "下一步：确认场景" : previewing ? "复制并关闭" : error != nil ? "重试" : "优化 Prompt"
        heading.stringValue = input ? "Raincoat Prompt" : confirming ? "确认场景" : "Prompt 预览"
        hint.stringValue = input ? "⌘↵ 下一步   ⌘⇧↵ 直接优化" : generating ? "" : previewing ? "⌘↵ 复制" : "⌘↵ \(submitButton.title)"
        if input, let shortcutLabel {
            shortcutSettingsButton.toolTip = "\(shortcutLabel) 唤起"
        }
        let progress = isRetrying ? "正在精简优化…" : "正在改写…"
        feedback.stringValue = error ?? (generating ? progress : "")
        feedback.textColor = error == nil ? .secondaryLabelColor : .systemRed
        feedback.isHidden = feedback.stringValue.isEmpty

        targetPicker.item(at: 0)?.title = "自动 · \(automaticTarget.title)"
        modelPicker.item(at: 0)?.title = automaticModel.map { "自动 · \($0)" } ?? "模型 · 自动"
        let priorModel = defaults.string(forKey: "model-\(target.rawValue)")
        modelPicker.item(at: 1)?.title = priorModel.map { "上次 · \($0)" } ?? "无上次模型"
        modelPicker.item(at: 1)?.isEnabled = priorModel != nil
        modelPicker.selectItem(at: modelOverride.map { selected in
            modelAliases.firstIndex(of: selected).map { $0 + 2 } ?? 1
        } ?? 0)
        targetPicker.isEnabled = input || confirming || error != nil
        modelPicker.isEnabled = targetPicker.isEnabled
        modePicker.isEnabled = targetPicker.isEnabled

        let available = registry?.descriptors.first { $0.id == selectedEngine }?.isAvailable == true
        if let selectedEngine {
            engineButton.title = available ? selectedEngine.displayName : "\(selectedEngine.displayName) · 待设置"
        } else {
            engineButton.title = "引擎设置…"
        }
        if error != nil { engineButton.title = "引擎设置…" }
        updateSummary()
    }

    private func updateConfirmation() {
        panel.makeFirstResponder(nil)
        for view in scenesBar.arrangedSubviews { view.removeFromSuperview() }
        for view in fieldStack.arrangedSubviews { view.removeFromSuperview() }
        fields.removeAll()
        let buttons = workflow.availableScenes.enumerated().map { index, scene in
            let button = NSButton(title: scene.displayName, target: self, action: #selector(selectScene(_:)))
            button.setButtonType(.pushOnPushOff)
            button.bezelStyle = .rounded
            button.controlSize = .small
            button.tag = index
            button.state = scene.id == workflow.scene?.id ? .on : .off
            return button
        }
        let buttonsPerRow = 5
        for start in stride(from: 0, to: buttons.count, by: buttonsPerRow) {
            let row = NSStackView(views: Array(buttons[start..<min(start + buttonsPerRow, buttons.count)]))
            row.alignment = .centerY
            row.spacing = 5
            scenesBar.addArrangedSubview(row)
        }
        for field in workflow.scene?.clarifyingFields ?? [] {
            let input = NSTextField(string: workflow.clarifications[field.key] ?? "")
            input.placeholderString = field.placeholder
            input.setAccessibilityLabel(field.label)
            let label = NSTextField(labelWithString: field.label)
            label.widthAnchor.constraint(equalToConstant: 130).isActive = true
            label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            let row = NSStackView(views: [label, input])
            row.alignment = .firstBaseline
            row.spacing = 10
            fieldStack.addArrangedSubview(row)
            row.widthAnchor.constraint(equalTo: fieldStack.widthAnchor).isActive = true
            fields.last?.1.nextKeyView = input
            fields.append((field.key, input))
        }
        fields.last?.1.nextKeyView = submitButton
        noSceneHint.isHidden = workflow.scene != nil
        fieldsLabel.isHidden = fields.isEmpty
        fieldStack.isHidden = fields.isEmpty
    }

    private func readClarifications() {
        for (key, input) in fields {
            let value = input.currentEditor()?.string ?? input.stringValue
            workflow.setClarification(value, for: key)
        }
    }

    private func focusCurrentStep() {
        switch workflow.step {
        case .input: panel.makeFirstResponder(editor)
        case .confirmation: panel.makeFirstResponder(fields.first?.1 ?? submitButton)
        case .generating: panel.makeFirstResponder(backButton)
        case .preview: panel.makeFirstResponder(previewEditor)
        case .failed: panel.makeFirstResponder(submitButton)
        }
    }

    private func updateSummary() {
        summaryButton.isHidden = workflow.summary == nil || (workflow.step != .preview && workflow.step != .generating)
        summaryLabel.isHidden = summaryButton.isHidden || summaryButton.state == .off
        summaryLabel.stringValue = workflow.summary ?? ""
    }

    @objc private func toggleSummary() { updateSummary() }

    @objc private func showShortcutSettings() {
        configureShortcut?()
        focusCurrentStep()
    }

    @objc private func showEngineSettings() { configureEngine?() }

    func textDidChange(_ notification: Notification) {
        if (notification.object as? NSTextView) === editor {
            placeholder.isHidden = !editor.string.isEmpty
            guard !editor.hasMarkedText() else { return }
            workflow.draft = editor.string
        } else if (notification.object as? NSTextView) === previewEditor {
            guard !previewEditor.hasMarkedText() else { return }
            workflow.editPreview(previewEditor.string)
            previewEditor.refreshHighlights()
        }
        refresh()
    }

    @objc private func selectScene(_ sender: NSButton) {
        readClarifications()
        let scenes = workflow.availableScenes
        guard scenes.indices.contains(sender.tag) else { return }
        let id = scenes[sender.tag].id
        workflow.selectScene(id == workflow.scene?.id ? nil : id)
        updateConfirmation()
        focusCurrentStep()
    }

    @objc private func targetChanged() {
        let index = targetPicker.indexOfSelectedItem - 1
        targetOverride = AgentTarget.allCases.indices.contains(index) ? AgentTarget.allCases[index] : nil
        modelOverride = nil
        refresh()
    }

    @objc private func modelChanged() {
        switch modelPicker.indexOfSelectedItem {
        case 0: modelOverride = nil
        case 1: modelOverride = defaults.string(forKey: "model-\(target.rawValue)")
        case let index where modelAliases.indices.contains(index - 2): modelOverride = modelAliases[index - 2]
        default: return
        }
        refresh()
    }

    @objc private func backToInput() {
        readClarifications()
        rewriteTask?.cancel()
        rewriteTask = nil
        workflow.backToInput()
        updateModelPicker()
        refresh()
        focusCurrentStep()
    }

    @objc private func directRewrite() {
        guard workflow.step == .input, !editor.hasMarkedText() else { return }
        workflow.draft = editor.string
        startRewrite()
    }

    @objc private func submit() {
        switch workflow.step {
        case .input:
            guard !editor.hasMarkedText(), let knowledgeBase else { return }
            workflow.draft = editor.string
            workflow.confirmScene(using: knowledgeBase)
            guard workflow.step == .confirmation else { return }
            captureTask?.cancel()
            updateConfirmation()
            refresh()
            focusCurrentStep()
        case .confirmation:
            readClarifications()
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
        isRetrying = false
        summaryButton.state = .off
        previewEditor.isEditable = false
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
                        switch event {
                        case .retrying:
                            isRetrying = true
                            previewEditor.string = ""
                            previewEditor.refreshHighlights()
                        case .delta, .completed:
                            if previewEditor.string != workflow.preview {
                                previewEditor.string = workflow.preview
                                previewEditor.refreshHighlights()
                            }
                        }
                        refresh()
                        if case .completed = event {
                            previewEditor.isEditable = true
                            previewEditor.setSelectedRange(NSRange(location: 0, length: 0))
                            previewEditor.scrollRangeToVisible(NSRange(location: 0, length: 0))
                            focusCurrentStep()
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

    private func failRewrite(_ error: Error) {
        // CLI diagnostics can contain arbitrary text. Keep the UI to the exit code.
        if case RewriteEngineError.processFailed(let code, _) = error {
            workflow.fail(RewriteEngineError.processFailed(exitCode: code, stderr: "").localizedDescription)
        } else {
            workflow.fail(error.localizedDescription)
        }
        rewriteTask = nil
        refresh()
        focusCurrentStep()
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
        workflow = PromptWorkflow()
        editor.string = ""
        editor.undoManager?.removeAllActions(withTarget: editor)
        previewEditor.string = ""
        targetOverride = nil
        modelOverride = nil
        targetPicker.selectItem(at: 0)
        updateModelPicker()
        hide()
        didCopy?(unfilled)
    }
}
