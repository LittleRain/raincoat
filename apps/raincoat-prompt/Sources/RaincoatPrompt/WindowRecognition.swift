import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import PromptCore
import ScreenCaptureKit
import Vision

enum RecognitionPermissions {
    static var accessibilityGranted: Bool { AXIsProcessTrusted() }
    static var screenRecordingGranted: Bool { CGPreflightScreenCaptureAccess() }

    @discardableResult
    static func requestAccessibility() -> Bool {
        let options = ["AXTrustedCheckOptionPrompt": true] as CFDictionary
        return AXIsProcessTrustedWithOptions(options)
    }

    @discardableResult
    static func requestScreenRecording() -> Bool {
        CGRequestScreenCaptureAccess()
    }

    @MainActor
    static func openAccessibilitySettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
            NSWorkspace.shared.open(url)
        }
    }

    @MainActor
    static func openScreenRecordingSettings() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") {
            NSWorkspace.shared.open(url)
        }
    }
}

struct WindowObservation: Sendable {
    let appName: String?
    let bundleID: String?
    let pid: pid_t?
    let target: AgentTarget?
    let windowID: CGWindowID?
    let windowTitle: String?
    let browserURL: String?
    let needsAccessibilityPermission: Bool

    static func observe(_ app: NSRunningApplication?) -> WindowObservation {
        guard let app else {
            return WindowObservation(
                appName: nil, bundleID: nil, pid: nil, target: nil, windowID: nil,
                windowTitle: nil, browserURL: nil, needsAccessibilityPermission: false
            )
        }
        let pid = app.processIdentifier
        let bundleID = app.bundleIdentifier
        let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
            as? [[String: Any]] ?? []
        let window = windows.first {
            guard $0[kCGWindowOwnerPID as String] as? Int32 == pid,
                  $0[kCGWindowLayer as String] as? Int == 0,
                  let bounds = $0[kCGWindowBounds as String] as? [String: Any],
                  let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary)
            else { return false }
            return frame.width > 240 && frame.height > 200
        }
        let windowID = (window?[kCGWindowNumber as String] as? NSNumber)?.uint32Value
        let needsTitle = AgentTarget.needsWindowTitle(bundleID: bundleID)
        let axTrusted = AXIsProcessTrusted()

        let axTitle = (needsTitle && axTrusted) ? focusedWindowTitle(of: pid) : nil
        let browserURL = (AgentTarget.isBrowser(bundleID: bundleID) && axTrusted) ? focusedBrowserURL(of: pid) : nil
        let cgTitle = needsTitle ? (window?[kCGWindowName as String] as? String) : nil
        let effectiveTitle = axTitle ?? cgTitle
        let needsAccessibility = needsTitle && !axTrusted && effectiveTitle == nil

        var target = AgentTarget.detect(bundleID: bundleID, windowTitle: effectiveTitle, url: browserURL)
        if target == nil && AgentTarget.isTerminal(bundleID: bundleID) {
            target = detectTerminalAgent(rootPID: pid)
        }

        return WindowObservation(
            appName: app.localizedName,
            bundleID: bundleID,
            pid: pid,
            target: target,
            windowID: windowID,
            windowTitle: effectiveTitle,
            browserURL: browserURL,
            needsAccessibilityPermission: needsAccessibility
        )
    }

    fileprivate static func primaryWindowElement(of pid: pid_t, timeout: Float = 0.08) -> AXUIElement? {
        guard AXIsProcessTrusted() else { return nil }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, timeout)
        for attribute in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
            var window: CFTypeRef?
            if AXUIElementCopyAttributeValue(app, attribute as CFString, &window) == .success,
               let window, CFGetTypeID(window) == AXUIElementGetTypeID() {
                return unsafeDowncast(window, to: AXUIElement.self)
            }
        }
        var windowsValue: CFTypeRef?
        if AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &windowsValue) == .success,
           let list = windowsValue as? [AXUIElement], let first = list.first {
            return first
        }
        return nil
    }

    private static func focusedWindowTitle(of pid: pid_t) -> String? {
        guard let window = primaryWindowElement(of: pid, timeout: 0.08) else { return nil }
        return axStringAttribute(window, attribute: kAXTitleAttribute as CFString)
    }

    private static func focusedBrowserURL(of pid: pid_t) -> String? {
        guard let window = primaryWindowElement(of: pid, timeout: 0.05) else { return nil }
        if let doc = axStringAttribute(window, attribute: kAXDocumentAttribute as CFString),
           doc.hasPrefix("http://") || doc.hasPrefix("https://") {
            return doc
        }
        let deadline = ContinuousClock.now + .milliseconds(50)
        var queue: [AXUIElement] = [window]
        var cursor = 0
        let maxNodes = 40
        while cursor < queue.count, cursor < maxNodes, ContinuousClock.now < deadline {
            let element = queue[cursor]
            cursor += 1
            let role = axStringAttribute(element, attribute: kAXRoleAttribute as CFString)
            if role == "AXWebArea" {
                var rawURL: CFTypeRef?
                if AXUIElementCopyAttributeValue(element, "AXURL" as CFString, &rawURL) == .success {
                    if let url = rawURL as? URL {
                        return url.absoluteString
                    }
                    if let str = rawURL as? String, str.hasPrefix("http://") || str.hasPrefix("https://") {
                        return str
                    }
                }
            } else if role == "AXTextField" || role == "AXComboBox" {
                let subrole = axStringAttribute(element, attribute: kAXSubroleAttribute as CFString)?.lowercased() ?? ""
                let desc = axStringAttribute(element, attribute: kAXDescriptionAttribute as CFString)?.lowercased() ?? ""
                let title = axStringAttribute(element, attribute: kAXTitleAttribute as CFString)?.lowercased() ?? ""
                let hint = desc + " " + title
                if subrole == "axsearchfield"
                    || hint.contains("address") || hint.contains("url") || hint.contains("search")
                    || hint.contains("地址") || hint.contains("网址") {
                    if let value = axStringAttribute(element, attribute: kAXValueAttribute as CFString)?
                        .trimmingCharacters(in: .whitespacesAndNewlines),
                       !value.isEmpty, !value.contains(" "),
                       value.contains("://") || value.contains(".") {
                        return value
                    }
                }
            }
            if queue.count < maxNodes {
                var childrenRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &childrenRef) == .success,
                   let children = childrenRef as? [AXUIElement] {
                    let remaining = maxNodes - queue.count
                    queue.append(contentsOf: children.prefix(remaining))
                }
            }
        }
        return nil
    }

    private static func detectTerminalAgent(rootPID: pid_t) -> AgentTarget? {
        let estimated = Int(proc_listallpids(nil, 0))
        guard estimated > 0 else { return nil }
        var pids = [pid_t](repeating: 0, count: max(estimated + 64, 512))
        let returned = Int(pids.withUnsafeMutableBufferPointer { buf in
            proc_listallpids(buf.baseAddress, Int32(buf.count * MemoryLayout<pid_t>.stride))
        })
        guard returned > 0 else { return nil }

        let bsdSize = Int32(MemoryLayout<proc_bsdinfo>.stride)
        var childrenByParent: [pid_t: [pid_t]] = [:]
        for pid in pids.prefix(returned) where pid > 0 {
            var bsd = proc_bsdinfo()
            if proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &bsd, bsdSize) == bsdSize {
                childrenByParent[pid_t(bsd.pbi_ppid), default: []].append(pid)
            }
        }

        var queue: [pid_t] = [rootPID]
        var visited: Set<pid_t> = [rootPID]
        var matched: Set<AgentTarget> = []
        var cursor = 0
        while cursor < queue.count {
            let current = queue[cursor]
            cursor += 1
            for child in childrenByParent[current] ?? [] where visited.insert(child).inserted {
                queue.append(child)
                if let command = processCommandPath(pid: child),
                   let target = AgentTarget.detectTerminalCommand(command) {
                    matched.insert(target)
                }
            }
        }
        return matched.count == 1 ? matched.first : nil
    }

    private static func processCommandPath(pid: pid_t) -> String? {
        var pathBuf = [CChar](repeating: 0, count: 4096)
        let pathLen = proc_pidpath(pid, &pathBuf, UInt32(pathBuf.count))
        if pathLen > 0 {
            return decodeNullTerminatedUTF8(pathBuf)
        }
        var nameBuf = [CChar](repeating: 0, count: 256)
        let nameLen = proc_name(pid, &nameBuf, UInt32(nameBuf.count))
        return nameLen > 0 ? decodeNullTerminatedUTF8(nameBuf) : nil
    }

    private static func decodeNullTerminatedUTF8(_ buffer: [CChar]) -> String? {
        let bytes = buffer.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }
        guard !bytes.isEmpty else { return nil }
        return String(decoding: bytes, as: UTF8.self)
    }
}

fileprivate func axStringAttribute(_ element: AXUIElement, attribute: CFString) -> String? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute, &value) == .success,
          let text = value as? String
    else { return nil }
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
}

enum WindowModelRecognition {
    struct ModelRecognitionResult: Sendable {
        enum Source: String, Sendable {
            case accessibility
            case ocr
        }

        enum Status: String, Sendable, Equatable {
            case detected
            case noMatch
            case screenRecordingDisabled
            case screenRecordingDenied
            case windowUnavailable
            case captureFailed
        }

        let modelLabel: String?
        let source: Source?
        let status: Status
    }

    static func detect(
        observation: WindowObservation,
        knownAliases: [String],
        preferredAliases: Set<String>,
        allowScreenOCR: Bool
    ) async -> ModelRecognitionResult {
        if AXIsProcessTrusted(), let pid = observation.pid,
           let axLabel = detectViaAccessibility(pid: pid, knownAliases: knownAliases, preferredAliases: preferredAliases) {
            return ModelRecognitionResult(modelLabel: axLabel, source: .accessibility, status: .detected)
        }

        if Task.isCancelled {
            return ModelRecognitionResult(modelLabel: nil, source: nil, status: .noMatch)
        }

        guard allowScreenOCR else {
            return ModelRecognitionResult(modelLabel: nil, source: nil, status: .screenRecordingDisabled)
        }
        guard CGPreflightScreenCaptureAccess() else {
            return ModelRecognitionResult(modelLabel: nil, source: nil, status: .screenRecordingDenied)
        }
        guard let windowID = observation.windowID else {
            return ModelRecognitionResult(modelLabel: nil, source: nil, status: .windowUnavailable)
        }

        let image: CGImage
        do {
            let available = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
            guard let window = available.windows.first(where: { $0.windowID == windowID }) else {
                return ModelRecognitionResult(modelLabel: nil, source: nil, status: .windowUnavailable)
            }
            let filter = SCContentFilter(desktopIndependentWindow: window)
            let configuration = SCStreamConfiguration()
            configuration.width = min(max(Int(window.frame.width * 2), 1), 3200)
            configuration.height = min(max(Int(window.frame.height * 2), 1), 2200)
            configuration.showsCursor = false
            image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
        } catch {
            return ModelRecognitionResult(modelLabel: nil, source: nil, status: .captureFailed)
        }

        if Task.isCancelled {
            return ModelRecognitionResult(modelLabel: nil, source: nil, status: .noMatch)
        }

        // Vision uses a bottom-left origin. Pass 1 inspects bottom composer + top toolbar/web header.
        do {
            let pass1Regions = [
                CGRect(x: 0, y: 0.0, width: 1.0, height: 0.24),
                CGRect(x: 0, y: 0.78, width: 1.0, height: 0.22)
            ]
            let pass1Groups = try recognizeTextRegions(pass1Regions, in: image)
            if let match = ModelLabel.detect(
                prioritizedGroups: pass1Groups,
                known: knownAliases,
                preferredAliases: preferredAliases
            ) {
                return ModelRecognitionResult(modelLabel: match, source: .ocr, status: .detected)
            }

            if Task.isCancelled {
                return ModelRecognitionResult(modelLabel: nil, source: nil, status: .noMatch)
            }

            // Pass 2 checks centered New Chat composers when Pass 1 finds no match.
            let pass2Regions = [CGRect(x: 0.12, y: 0.30, width: 0.76, height: 0.36)]
            let pass2Groups = try recognizeTextRegions(pass2Regions, in: image)
            if let match = ModelLabel.detect(
                prioritizedGroups: pass2Groups,
                known: knownAliases,
                preferredAliases: preferredAliases
            ) {
                return ModelRecognitionResult(modelLabel: match, source: .ocr, status: .detected)
            }
            return ModelRecognitionResult(modelLabel: nil, source: nil, status: .noMatch)
        } catch {
            return ModelRecognitionResult(modelLabel: nil, source: nil, status: .captureFailed)
        }
    }

    private static func detectViaAccessibility(
        pid: pid_t,
        knownAliases: [String],
        preferredAliases: Set<String>
    ) -> String? {
        guard let window = WindowObservation.primaryWindowElement(of: pid, timeout: 0.12) else {
            return nil
        }
        let controlRoles: Set<String> = ["AXPopUpButton", "AXMenuButton", "AXButton", "AXComboBox", "AXRadioButton"]
        let skipRoles: Set<String> = ["AXMenuBar", "AXMenu", "AXTextArea"]
        var controlLabels: [String] = []
        var staticLabels: [String] = []
        var queue: [(element: AXUIElement, depth: Int)] = [(window, 0)]
        var cursor = 0
        let maxNodes = 350
        let maxDepth = 12
        let deadline = ContinuousClock.now + .milliseconds(250)

        while cursor < queue.count, cursor < maxNodes, ContinuousClock.now < deadline {
            if Task.isCancelled { return nil }
            let (element, depth) = queue[cursor]
            cursor += 1
            let role = axStringAttribute(element, attribute: kAXRoleAttribute as CFString) ?? ""
            if skipRoles.contains(role) { continue }

            let candidates = [
                axStringAttribute(element, attribute: kAXTitleAttribute as CFString),
                axStringAttribute(element, attribute: kAXValueAttribute as CFString),
                axStringAttribute(element, attribute: kAXDescriptionAttribute as CFString)
            ].compactMap { $0 }.filter { !$0.isEmpty && $0.count <= 80 }

            if controlRoles.contains(role) {
                controlLabels.append(contentsOf: candidates)
            } else if role == "AXStaticText" {
                staticLabels.append(contentsOf: candidates)
            }

            if depth < maxDepth, queue.count < maxNodes {
                var childrenRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &childrenRef) == .success,
                   let children = childrenRef as? [AXUIElement] {
                    let remaining = maxNodes - queue.count
                    for child in children.prefix(remaining) {
                        queue.append((child, depth + 1))
                    }
                }
            }
        }

        return ModelLabel.detect(
            prioritizedGroups: [controlLabels, staticLabels],
            known: knownAliases,
            preferredAliases: preferredAliases
        )
    }

    private static func recognizeTextRegions(_ regions: [CGRect], in image: CGImage) throws -> [[String]] {
        let requests = regions.map { region in
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .accurate
            request.recognitionLanguages = ["en-US", "zh-Hans"]
            request.usesLanguageCorrection = false
            request.regionOfInterest = region
            return request
        }
        try VNImageRequestHandler(cgImage: image).perform(requests)
        return requests.map { request in
            (request.results ?? [])
                .compactMap { $0.topCandidates(1).first }
                .filter { $0.confidence >= 0.55 }
                .map(\.string)
        }
    }
}
