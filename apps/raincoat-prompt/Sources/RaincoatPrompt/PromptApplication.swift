import AppKit
import Carbon.HIToolbox
import CoreGraphics
import PromptCore

@MainActor
final class PromptApplication: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let panel = PromptPanelController(knowledgeBase: try? KnowledgeBase.loadFromEnvironment())
    private let updater = KnowledgeUpdater()
    private lazy var engineSettings = EngineSettingsWindow()
    private var knowledgeUpdate: Task<Void, Never>?
    private let defaults = UserDefaults.standard
    private var statusItem: NSStatusItem?
    private var captureMenuItem: NSMenuItem?
    private var accessibilityMenuItem: NSMenuItem?
    private var shortcutRegistration = ShortcutRegistration<EventHotKeyRef>()
    private var nextHotKeyID: UInt32 = 1
    private var eventHandler: EventHandlerRef?
    private var confirmation: Task<Void, Never>?
    private var settingShortcut = false

    private var savedShortcut: LaunchShortcut? {
        LaunchShortcut.load(defaults.data(forKey: "launchShortcut"), legacyIndex: defaults.integer(forKey: "shortcutIndex"))
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        statusItem = item
        item.button?.image = NSImage(systemSymbolName: "text.quote", accessibilityDescription: "Raincoat Prompt")
        item.button?.toolTip = "Raincoat Prompt"
        panel.didCopy = { [weak self] unfilled in self?.showCopied(unfilled: unfilled) }
        panel.configureEngine = { [weak self] in self?.showEngineSettings() }
        panel.configureShortcut = { [weak self] in self?.showShortcutSettings() }
        panel.configureRecognition = { [weak self] in self?.showRecognitionPermissionsDialog() }

        var event = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        _ = InstallEventHandler(
            GetApplicationEventTarget(),
            { _, _, context in
                guard let context else { return OSStatus(eventNotHandledErr) }
                let app = Unmanaged<PromptApplication>.fromOpaque(context).takeUnretainedValue()
                MainActor.assumeIsolated {
                    if app.shortcutRegistration.token != nil && !app.settingShortcut { app.showPanel() }
                }
                return noErr
            },
            1, &event, Unmanaged.passUnretained(self).toOpaque(), &eventHandler
        )
        applyShortcut(savedShortcut)
        refreshMenu()
        showPanel()
        if let knowledge = panel.knowledgeBase {
            knowledgeUpdate = Task(priority: .utility) { [weak self] in
                guard let updater = self?.updater,
                      let updated = await updater.checkForUpdate(current: knowledge),
                      !Task.isCancelled else { return }
                let active = await Self.activeKnowledge(after: updated)
                guard !Task.isCancelled, let self else { return }
                panel.updateKnowledge(active)
            }
        }
    }

    private nonisolated static func activeKnowledge(after update: KnowledgeBase) async -> KnowledgeBase {
        (try? KnowledgeBase.loadFromEnvironment(fallback: { update })) ?? update
    }

    func applicationWillTerminate(_ notification: Notification) {
        knowledgeUpdate?.cancel()
        if let hotKey = shortcutRegistration.token { UnregisterEventHotKey(hotKey) }
        if let eventHandler { RemoveEventHandler(eventHandler) }
    }

    @objc private func showPanel() { panel.show() }

    @objc private func showEngineSettings() {
        engineSettings.didSave = { [weak self] in self?.panel.refreshEngine() }
        engineSettings.present()
    }

    @objc private func showShortcutSettings() {
        guard !settingShortcut else { return }
        settingShortcut = true
        defer { settingShortcut = false }
        guard case .set(let selected) = ShortcutSettings.select(current: savedShortcut) else { return }
        if applyShortcut(selected) {
            defaults.set(LaunchShortcut.encodePreference(selected), forKey: "launchShortcut")
            refreshMenu()
        } else {
            let alert = NSAlert()
            alert.messageText = "无法启用 \(selected?.label ?? "快捷键")"
            alert.informativeText = shortcutRegistration.shortcut.map { "继续使用 \($0.label)。请试试其他组合。" }
                ?? "仍可从菜单栏打开，请试试其他组合。"
            alert.addButton(withTitle: "好")
            alert.runModal()
        }
    }

    @objc private func toggleCapture(_ sender: NSMenuItem) {
        let enabled = !defaults.bool(forKey: "screenRecognition")
        defaults.set(enabled, forKey: "screenRecognition")
        if enabled && !RecognitionPermissions.screenRecordingGranted {
            RecognitionPermissions.requestScreenRecording()
            presentScreenRecordingAlert()
        }
        updatePermissionMenuItems()
        panel.refreshRecognition()
    }

    @objc private func requestAccessibilityPermission() {
        let granted = RecognitionPermissions.requestAccessibility()
        if !granted {
            RecognitionPermissions.openAccessibilitySettings()
        }
        updatePermissionMenuItems()
        panel.refreshRecognition()
    }

    private func presentScreenRecordingAlert() {
        let alert = NSAlert()
        alert.messageText = "需要「屏幕录制」权限"
        alert.informativeText = "开启后可在系统未提供控件信息时通过本地 OCR 识别当前模型。请在「系统设置 → 隐私与安全性 → 屏幕与系统录音」中允许 Raincoat Prompt，授权后需重启应用生效。"
        alert.addButton(withTitle: "打开系统设置")
        alert.addButton(withTitle: "稍后")
        NSApp.activate()
        if alert.runModal() == .alertFirstButtonReturn {
            RecognitionPermissions.openScreenRecordingSettings()
        }
    }

    private func showRecognitionPermissionsDialog() {
        let axGranted = RecognitionPermissions.accessibilityGranted
        let screenGranted = RecognitionPermissions.screenRecordingGranted
        let captureEnabled = defaults.bool(forKey: "screenRecognition")

        let alert = NSAlert()
        alert.messageText = "自动识别与系统权限"
        alert.informativeText = """
        • 辅助功能（识别浏览器/多窗口标题与控件）：\(axGranted ? "已授权" : "未授权")
        • 屏幕录制（OCR 识别窗口模型标签）：\(screenGranted ? "已授权" : "未授权")
        • 截图识别目标模型开关：\(captureEnabled ? "已开启" : "未开启")

        注：若重新授权「屏幕录制」，macOS 需重启 Raincoat Prompt 后生效。
        """
        alert.addButton(withTitle: captureEnabled ? "关闭截图识别" : "开启截图识别并授权")
        alert.addButton(withTitle: "打开辅助功能设置")
        alert.addButton(withTitle: "打开录屏设置")
        alert.addButton(withTitle: "完成").keyEquivalent = "\u{1b}"
        NSApp.activate()
        switch alert.runModal() {
        case .alertFirstButtonReturn:
            let nextEnabled = !captureEnabled
            defaults.set(nextEnabled, forKey: "screenRecognition")
            if nextEnabled && !RecognitionPermissions.screenRecordingGranted {
                RecognitionPermissions.requestScreenRecording()
                RecognitionPermissions.openScreenRecordingSettings()
            }
        case .alertSecondButtonReturn:
            if !RecognitionPermissions.requestAccessibility() {
                RecognitionPermissions.openAccessibilitySettings()
            }
        case .alertThirdButtonReturn:
            if !RecognitionPermissions.requestScreenRecording() {
                RecognitionPermissions.openScreenRecordingSettings()
            }
        default:
            break
        }
        updatePermissionMenuItems()
        panel.refreshRecognition()
    }

    @discardableResult
    private func applyShortcut(_ shortcut: LaunchShortcut?) -> Bool {
        let handlerAvailable = eventHandler != nil
        let id = nextHotKeyID
        nextHotKeyID &+= 1
        return shortcutRegistration.update(shortcut, register: { candidate in
            guard handlerAvailable else { return nil }
            var modifiers: UInt32 = 0
            if candidate.modifiers.contains(.control) { modifiers |= UInt32(controlKey) }
            if candidate.modifiers.contains(.option) { modifiers |= UInt32(optionKey) }
            if candidate.modifiers.contains(.shift) { modifiers |= UInt32(shiftKey) }
            if candidate.modifiers.contains(.command) { modifiers |= UInt32(cmdKey) }
            var registered: EventHotKeyRef?
            let status = RegisterEventHotKey(
                UInt32(candidate.keyCode), modifiers, EventHotKeyID(signature: 0x524E4350, id: id),
                GetApplicationEventTarget(), UInt32(kEventHotKeyExclusive), &registered
            )
            return status == noErr ? registered : nil
        }, unregister: { _ = UnregisterEventHotKey($0) })
    }

    private func refreshMenu() {
        let shortcutLabel = shortcutRegistration.shortcut?.label
        panel.shortcutLabel = shortcutLabel
        let menu = NSMenu()
        menu.delegate = self
        let openTitle = shortcutLabel.map { "打开 Raincoat Prompt  \($0)" } ?? "打开 Raincoat Prompt"
        menu.addItem(makeItem(openTitle, #selector(showPanel)))
        menu.addItem(makeItem("引擎与 API 设置…", #selector(showEngineSettings)))
        menu.addItem(makeItem("设置唤起快捷键…", #selector(showShortcutSettings)))

        let capture = makeItem("自动识别目标模型（截图 OCR）", #selector(toggleCapture(_:)))
        captureMenuItem = capture
        menu.addItem(capture)

        let accessibility = makeItem("", #selector(requestAccessibilityPermission))
        accessibilityMenuItem = accessibility
        menu.addItem(accessibility)

        updatePermissionMenuItems()
        menu.addItem(.separator())
        let quit = NSMenuItem(title: "退出 Raincoat Prompt", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        quit.target = NSApp
        menu.addItem(quit)
        statusItem?.menu = menu
    }

    func menuWillOpen(_ menu: NSMenu) {
        updatePermissionMenuItems()
    }

    private func updatePermissionMenuItems() {
        let captureEnabled = defaults.bool(forKey: "screenRecognition")
        let screenGranted = RecognitionPermissions.screenRecordingGranted
        captureMenuItem?.title = (captureEnabled && !screenGranted)
            ? "自动识别目标模型（截图 OCR · 待授权）"
            : "自动识别目标模型（截图 OCR）"
        captureMenuItem?.state = captureEnabled ? .on : .off

        let axGranted = RecognitionPermissions.accessibilityGranted
        accessibilityMenuItem?.title = axGranted
            ? "辅助功能权限（已授权）"
            : "辅助功能权限（未授权，点击设置…）"
        accessibilityMenuItem?.state = axGranted ? .on : .off
    }

    private func makeItem(_ title: String, _ action: Selector) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
        item.target = self
        return item
    }

    private func showCopied(unfilled: Int) {
        confirmation?.cancel()
        let message = unfilled == 0 ? "Prompt 已复制" : "已复制（含 \(unfilled) 处待补充）"
        statusItem?.button?.image = NSImage(systemSymbolName: "checkmark", accessibilityDescription: message)
        statusItem?.button?.toolTip = message
        confirmation = Task { [weak self] in
            try? await Task.sleep(for: .seconds(1.5))
            guard !Task.isCancelled, let self else { return }
            statusItem?.button?.image = NSImage(systemSymbolName: "text.quote", accessibilityDescription: "Raincoat Prompt")
            statusItem?.button?.toolTip = "Raincoat Prompt"
        }
    }
}
