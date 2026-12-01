import AppKit
import PromptCore

@MainActor
final class EngineSettingsWindow: NSWindowController, NSTextFieldDelegate, NSWindowDelegate {
    private static let engineIDs = RewriteEngineID.allCases
    private static let cliIDs = engineIDs.filter { $0 != .openAICompatible }
    private static let presetNames = ["火山方舟 / 豆包", "DeepSeek", "Kimi", "OpenAI", "自定义"]

    private let defaults: UserDefaults
    private let secrets: any SecretStore
    private var preferences = EnginePreferences()
    private var cliModels: [String: String] = [:]
    private var modelEngine: RewriteEngineID = .claudeCLI
    private var pendingRemoval: String?
    private var statusAccount: String?
    private let enginePicker = NSPopUpButton()
    private let cliPicker = NSPopUpButton()
    private let cliModel = NSTextField(string: "")
    private let cliStatuses = NSStackView()
    private let presetPicker = NSPopUpButton()
    private let baseURL = NSTextField(string: "")
    private let fastModel = NSTextField(string: "")
    private let deepModel = NSTextField(string: "")
    private let apiKey = NSSecureTextField(string: "")
    private let keyStatus = NSTextField(labelWithString: "")
    private let feedback = NSTextField(wrappingLabelWithString: "")
    private let clearKey = NSButton(title: "清除已保存 Key", target: nil, action: nil)
    var didSave: (() -> Void)?

    init(defaults: UserDefaults = .standard, secrets: any SecretStore = KeychainSecretStore()) {
        self.defaults = defaults
        self.secrets = secrets
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 618, height: 512),
            styleMask: [.titled, .closable], backing: .buffered, defer: true
        )
        window.title = "引擎与 API 设置"
        window.level = .floating
        window.isReleasedWhenClosed = false
        window.autorecalculatesKeyViewLoop = true
        super.init(window: window)
        window.delegate = self
        configureContent()
    }

    required init?(coder: NSCoder) { nil }

    func present() {
        guard let window else { return }
        if !window.isVisible {
            populate()
            window.center()
        }
        NSApp.activate()
        window.makeKeyAndOrderFront(nil)
    }

    private var preset: OpenAICompatiblePreset {
        OpenAICompatiblePreset.allCases[presetPicker.indexOfSelectedItem]
    }

    private var preferredEngine: RewriteEngineID? {
        let index = enginePicker.indexOfSelectedItem - 1
        return Self.engineIDs.indices.contains(index) ? Self.engineIDs[index] : nil
    }

    private var apiConfig: OpenAICompatibleConfig {
        OpenAICompatibleConfig(
            preset: preset, baseURL: trimmed(baseURL), fastModel: trimmed(fastModel), deepModel: trimmed(deepModel),
            timeoutSeconds: preferences.openAICompatible?.timeoutSeconds ?? 180
        )
    }

    private func configureContent() {
        guard let window else { return }
        enginePicker.addItems(withTitles: ["自动推荐"] + Self.engineIDs.map(\.displayName))
        cliPicker.addItems(withTitles: Self.cliIDs.map(\.displayName))
        presetPicker.addItems(withTitles: Self.presetNames)
        presetPicker.selectItem(at: Self.presetNames.count - 1)
        configure(enginePicker, #selector(preferredEngineChanged))
        configure(cliPicker, #selector(cliChanged))
        configure(presetPicker, #selector(presetChanged))
        configure(clearKey, #selector(clearSavedKey))
        baseURL.delegate = self
        baseURL.placeholderString = "https://example.com/v1"
        cliModel.placeholderString = "留空使用 CLI 默认模型"
        apiKey.placeholderString = "输入后保存到 Keychain"
        for field in [cliModel, baseURL, fastModel, deepModel, apiKey] {
            field.usesSingleLineMode = true
            field.isAutomaticTextCompletionEnabled = false
            field.setContentHuggingPriority(.defaultLow, for: .horizontal)
            field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        }

        cliStatuses.orientation = .vertical
        cliStatuses.alignment = .leading
        cliStatuses.spacing = 4
        let probe = NSButton(title: "重新探测", target: self, action: #selector(probeAgain))
        let engineRow = NSStackView(views: [enginePicker, NSView(), probe])
        engineRow.spacing = 8
        let modelRow = NSStackView(views: [cliPicker, cliModel])
        modelRow.spacing = 8
        let keyRow = NSStackView(views: [apiKey, clearKey])
        keyRow.spacing = 8
        keyStatus.textColor = .secondaryLabelColor
        keyStatus.font = .systemFont(ofSize: 11)

        let apiHeading = NSTextField(labelWithString: "OpenAI-compatible API")
        apiHeading.font = .systemFont(ofSize: 14, weight: .semibold)
        let grid = NSGridView(views: [
            [label("首选改写大脑", for: enginePicker), engineRow],
            [NSTextField(labelWithString: "本机 CLI"), cliStatuses],
            [label("CLI 模型覆盖", for: cliModel), modelRow],
            [NSGridCell.emptyContentView, apiHeading],
            [label("预设", for: presetPicker), presetPicker],
            [label("Base URL", for: baseURL), baseURL],
            [label("快速档模型", for: fastModel), fastModel],
            [label("深度档模型", for: deepModel), deepModel],
            [label("API Key", for: apiKey), keyRow],
            [NSGridCell.emptyContentView, keyStatus]
        ])
        grid.rowSpacing = 9
        grid.columnSpacing = 12
        grid.column(at: 0).xPlacement = .trailing
        grid.column(at: 1).xPlacement = .fill
        grid.cell(atColumnIndex: 1, rowIndex: 4).xPlacement = .leading

        feedback.maximumNumberOfLines = 2
        feedback.font = .systemFont(ofSize: 12)
        feedback.textColor = .systemRed
        let save = NSButton(title: "保存", target: self, action: #selector(saveSettings))
        save.keyEquivalent = "\r"
        let cancel = NSButton(title: "取消", target: self, action: #selector(cancelSettings))
        cancel.keyEquivalent = "\u{1b}"
        let footer = NSStackView(views: [NSView(), cancel, save])
        footer.spacing = 8

        let body = NSStackView(views: [grid, feedback, footer])
        body.orientation = .vertical
        body.alignment = .leading
        body.spacing = 12
        body.translatesAutoresizingMaskIntoConstraints = false
        let content = NSView()
        window.contentView = content
        content.addSubview(body)
        NSLayoutConstraint.activate([
            body.topAnchor.constraint(equalTo: content.topAnchor, constant: 22),
            body.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 22),
            body.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -22),
            body.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -18),
            grid.widthAnchor.constraint(equalTo: body.widthAnchor),
            feedback.widthAnchor.constraint(equalTo: body.widthAnchor),
            footer.widthAnchor.constraint(equalTo: body.widthAnchor)
        ])
        feedback.isHidden = true
    }

    private func label(_ title: String, for view: NSView) -> NSTextField {
        view.setAccessibilityLabel(title)
        return NSTextField(labelWithString: title)
    }

    private func configure(_ control: NSControl, _ action: Selector) {
        control.target = self
        control.action = action
    }

    private func populate() {
        preferences = .load(from: defaults)
        cliModels = preferences.cliModels
        enginePicker.selectItem(at: preferences.preferredEngine.flatMap { Self.engineIDs.firstIndex(of: $0) }.map { $0 + 1 } ?? 0)
        let config = preferences.openAICompatible
        presetPicker.selectItem(at: OpenAICompatiblePreset.allCases.firstIndex(of: config?.preset ?? .custom) ?? 0)
        baseURL.stringValue = config?.baseURL ?? ""
        fastModel.stringValue = config?.fastModel ?? ""
        deepModel.stringValue = config?.deepModel ?? ""
        apiKey.stringValue = ""
        pendingRemoval = nil
        feedback.isHidden = true
        let registry = probeCLI()
        let suggested = preferences.preferredEngine ?? registry.recommendedEngineID ?? .claudeCLI
        showCLIModel(for: Self.cliIDs.contains(suggested) ? suggested : .claudeCLI)
        refreshKeyStatus()
    }

    @discardableResult
    private func probeCLI() -> EngineRegistry {
        let registry = EngineRegistry(preferences: preferences, secretStore: secrets)
        for view in cliStatuses.arrangedSubviews { view.removeFromSuperview() }
        for engine in registry.descriptors where engine.id != .openAICompatible {
            let status = engine.executablePath.map { "已找到  \($0)" } ?? "未找到"
            let label = NSTextField(labelWithString: "\(engine.displayName)  ·  \(status)")
            label.font = .systemFont(ofSize: 11)
            label.textColor = .secondaryLabelColor
            label.lineBreakMode = .byTruncatingMiddle
            label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            label.toolTip = engine.executablePath
            cliStatuses.addArrangedSubview(label)
            label.widthAnchor.constraint(equalTo: cliStatuses.widthAnchor).isActive = true
        }
        return registry
    }

    @objc private func probeAgain() {
        probeCLI()
        didSave?()
    }

    private func showCLIModel(for id: RewriteEngineID) {
        modelEngine = id
        cliPicker.selectItem(at: Self.cliIDs.firstIndex(of: id) ?? 0)
        cliModel.stringValue = cliModels[id.rawValue] ?? ""
    }

    private func readCLIModel() {
        let value = trimmed(cliModel)
        cliModels[modelEngine.rawValue] = value.isEmpty ? nil : value
    }

    @objc private func cliChanged() {
        readCLIModel()
        showCLIModel(for: Self.cliIDs[cliPicker.indexOfSelectedItem])
    }

    @objc private func preferredEngineChanged() {
        guard let preferredEngine, Self.cliIDs.contains(preferredEngine) else { return }
        readCLIModel()
        showCLIModel(for: preferredEngine)
    }

    @objc private func presetChanged() {
        if let url = preset.defaultBaseURL { baseURL.stringValue = url }
        apiKey.stringValue = ""
        refreshKeyStatus()
    }

    func controlTextDidEndEditing(_ note: Notification) {
        if statusAccount != (try? apiConfig.secretAccount()) { refreshKeyStatus() }
    }

    private func refreshKeyStatus() {
        let account = try? apiConfig.secretAccount()
        statusAccount = account
        clearKey.isEnabled = false
        guard let account else {
            keyStatus.stringValue = "未配置"
            return
        }
        do {
            let saved = try secrets.secret(for: account) != nil
            let clearing = pendingRemoval == account
            keyStatus.stringValue = clearing ? "保存后清除" : saved ? "已保存" : "未配置"
            clearKey.isEnabled = saved && !clearing
        } catch {
            keyStatus.stringValue = error.localizedDescription
        }
    }

    @objc private func clearSavedKey() {
        guard let account = try? apiConfig.secretAccount() else { return }
        pendingRemoval = account
        apiKey.stringValue = ""
        refreshKeyStatus()
    }

    @objc private func cancelSettings() { close() }

    func windowWillClose(_ notification: Notification) {
        window?.makeFirstResponder(nil)
        apiKey.stringValue = ""
    }

    @objc private func saveSettings() {
        window?.makeFirstResponder(nil)
        readCLIModel()
        let config = apiConfig
        let key = trimmed(apiKey)
        let configEntered = [config.baseURL, config.fastModel, config.deepModel, key].contains { !$0.isEmpty }
        do {
            var replacement = EnginePreferences(preferredEngine: preferredEngine, cliModels: cliModels)
            if configEntered || preferredEngine == .openAICompatible {
                let account = try config.secretAccount()
                try config.validateModelsAndTimeout()
                if !key.isEmpty {
                    guard OpenAICompatibleEngine.isValidAPIKey(key) else {
                        throw RewriteEngineError.invalidConfiguration("API Key 格式无效。")
                    }
                    try secrets.setSecret(key, for: account)
                } else if pendingRemoval == account {
                    try secrets.removeSecret(for: account)
                }
                replacement.openAICompatible = config
            }
            try replacement.save(to: defaults)
            apiKey.stringValue = ""
            didSave?()
            close()
        } catch {
            feedback.stringValue = error.localizedDescription
            feedback.isHidden = false
        }
    }

    private func trimmed(_ field: NSTextField) -> String {
        (field.currentEditor()?.string ?? field.stringValue).trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
