import AppKit

@MainActor enum AppEditing {
    static func menu() -> NSMenu {
        let main = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu(title: "任务接力")
        appMenu.addItem(withTitle: "退出任务接力", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu; main.addItem(appItem)
        let editItem = NSMenuItem()
        let edit = NSMenu(title: "编辑")
        func add(_ title: String, _ action: String, _ key: String, _ modifiers: NSEvent.ModifierFlags = .command) {
            let item = NSMenuItem(title: title, action: Selector(action), keyEquivalent: key)
            item.keyEquivalentModifierMask = modifiers
            // A nil target routes editing to the currently focused secure/text field.
            item.target = nil
            edit.addItem(item)
        }
        add("撤销", "undo:", "z")
        add("重做", "redo:", "z", [.command, .shift])
        edit.addItem(.separator())
        add("剪切", "cut:", "x")
        add("复制", "copy:", "c")
        add("粘贴", "paste:", "v")
        add("全选", "selectAll:", "a")
        editItem.submenu = edit; main.addItem(editItem)
        return main
    }

    static func verify() -> Bool {
        let actions = menu().items.flatMap { $0.submenu?.items ?? [] }
        let required: [(String, String, NSEvent.ModifierFlags)] = [
            ("cut:", "x", .command), ("copy:", "c", .command),
            ("paste:", "v", .command), ("selectAll:", "a", .command),
            ("undo:", "z", .command), ("redo:", "z", [.command, .shift])
        ]
        for (action, key, modifiers) in required {
            guard let item = actions.first(where: { $0.action == Selector(action) && $0.keyEquivalent == key && $0.keyEquivalentModifierMask == modifiers }),
                  item.target == nil else { return false }
        }
        return true
    }
}

enum APIKeyPaste {
    static func value(_ text: String?) -> String? {
        guard let text else { return nil }
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty, value.count <= 4096, !value.contains(where: { $0.isWhitespace }) else { return nil }
        return value
    }
}
