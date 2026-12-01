import CryptoKit
import Foundation
import Testing
@testable import PromptCore

@Test func loadsAndVerifiesAllBundledKnowledge() throws {
    let kb = try KnowledgeBase.bundled()
    #expect(kb.version == "1.3.0")
    #expect(kb.universal.count == 1)
    #expect(kb.models.count == 11)
    #expect(kb.scenes.count == 9)
    #expect(Set(kb.scenes.map(\.id)) == [
        "proposal-design", "decision-critique", "coding-dev", "learning", "ppt",
        "report", "writing", "research", "data-analysis"
    ])
    #expect(kb.allKnownModelAliases.contains("Claude Opus 5.5"))
    #expect(kb.universalPrinciples(for: .fast).map(\.id) == ["core-principles"])
    #expect(kb.universalPrinciples(for: .deep).map(\.id) == ["core-principles"])
    #expect(kb.modelCard(for: .bitto, modelLabel: nil).id == "deepseek")
    #expect(kb.modelCard(for: .chatGPT, modelLabel: nil).id == "chatgpt")
    #expect(kb.modelCard(for: .codex, modelLabel: nil).id == "codex")
    #expect(kb.modelCard(for: .deepResearch, modelLabel: nil).id == "deep-research")
    #expect(kb.modelCard(for: .general, modelLabel: "GPT-6.2 Sol").id == "chatgpt")
    #expect(kb.modelCard(for: .general, modelLabel: "Codex CLI").id == "codex")
    #expect(kb.modelCard(for: .general, modelLabel: "Deep Research").id == "deep-research")
    #expect(kb.modelCard(for: .general, modelLabel: "gpt-6.2-sol").id == "chatgpt")
    #expect(kb.modelCard(for: .codex, modelLabel: "unrecognized").id == "codex")
    #expect(kb.modelCard(for: .qoder, modelLabel: nil).id == "qoder")
    #expect(kb.modelCard(for: .doubao, modelLabel: nil).id == "doubao")
    #expect(kb.modelCard(for: .general, modelLabel: "豆包").id == "doubao")
    #expect(kb.modelCard(for: .general, modelLabel: "Qoder").id == "qoder")
    #expect(kb.scene(id: "missing") == nil)
    #expect(kb.scene(id: "general") == nil)
    #expect(kb.scene(id: "data-analysis")?.clarifyingFields.map(\.key) == ["metric_and_window", "raw_data", "decision_target"])
    #expect(kb.scenes.allSatisfy { (1...3).contains($0.clarifyingFields.count) && !$0.body.isEmpty })
}

@Test func rejectsKnowledgeWithNoSceneCards() throws {
    try withKnowledgeCopy { root in
        try editManifest(in: root) { manifest in
            let files = try #require(manifest["files"] as? [[String: String]])
            manifest["files"] = files.filter { $0["path"]?.hasPrefix("scenes/") != true }
        }
        #expect(throws: KnowledgeBaseError.invalidManifest("缺少场景卡")) { try KnowledgeBase.load(from: root) }
    }
}

@Test func rejectsTamperedAndIncompleteKnowledgeAndUsesFallback() throws {
    try withKnowledgeCopy { root in
        let original = try KnowledgeBase.bundled()
        try editManifest(in: root) { $0["version"] = "1.2.3" }
        #expect(try KnowledgeBase.loadWithFallback(overrideDirectory: root).version == "1.2.3")

        let path = "models/general.md"
        let card = root.appendingPathComponent(path)
        try Data("tampered".utf8).write(to: card)
        #expect(throws: KnowledgeBaseError.hashMismatch(path)) { try KnowledgeBase.load(from: root) }
        #expect(try KnowledgeBase.loadWithFallback(overrideDirectory: root).version == original.version)

        try FileManager.default.removeItem(at: card)
        #expect(throws: KnowledgeBaseError.missingFile(path)) { try KnowledgeBase.load(from: root) }
        try editManifest(in: root) { manifest in
            let files = try #require(manifest["files"] as? [[String: String]])
            manifest["files"] = files.filter { $0["path"] != path }
        }
        #expect(throws: KnowledgeBaseError.invalidManifest("缺少 general 兜底卡")) { try KnowledgeBase.load(from: root) }

        let missing = root.appendingPathComponent("absent")
        #expect(try KnowledgeBase.loadWithFallback(overrideDirectory: missing).version == original.version)
        #expect(throws: KnowledgeBaseError.missingManifest) {
            try KnowledgeBase.loadWithFallback(overrideDirectory: nil) { throw KnowledgeBaseError.missingManifest }
        }
    }
}

@Test(arguments: ["../escape.md", "/tmp/escape.md", "models/../models/claude.md", "models//claude.md", "models/./claude.md", #"models\claude.md"#])
func rejectsUnsafeManifestPaths(path: String) throws {
    try withKnowledgeCopy { root in
        try editManifest(in: root) { manifest in
            var files = try #require(manifest["files"] as? [[String: String]])
            files[0]["path"] = path
            manifest["files"] = files
        }
        #expect(throws: KnowledgeBaseError.unsafePath(path)) { try KnowledgeBase.load(from: root) }
    }
}

@Test func rejectsEscapingFileDirectoryAndManifestSymlinks() throws {
    try withKnowledgeCopy { root in
        let fm = FileManager.default
        let outside = root.deletingLastPathComponent().appendingPathComponent("knowledge-other")
        try fm.copyItem(at: root, to: outside)

        let manifest = root.appendingPathComponent("manifest.json")
        let entries = try KnowledgeManifest.decode(Data(contentsOf: manifest)).files
        let path = try #require(entries.first { $0.path.hasPrefix("models/") }).path
        let link = root.appendingPathComponent(path)
        try fm.removeItem(at: link)
        try fm.createSymbolicLink(at: link, withDestinationURL: outside.appendingPathComponent(path))
        #expect(throws: KnowledgeBaseError.unsafePath(path)) { try KnowledgeBase.load(from: root) }

        let models = root.appendingPathComponent("models")
        try fm.removeItem(at: models)
        try fm.createSymbolicLink(at: models, withDestinationURL: outside.appendingPathComponent("models"))
        #expect(throws: KnowledgeBaseError.unsafePath(path)) { try KnowledgeBase.load(from: root) }

        try fm.removeItem(at: manifest)
        try fm.createSymbolicLink(at: manifest, withDestinationURL: outside.appendingPathComponent("manifest.json"))
        #expect(throws: KnowledgeBaseError.unsafePath("manifest.json")) { try KnowledgeBase.load(from: root) }
    }
}

@Test func verifiesAnInRootSymlinkAgainstItsDeclaredHash() throws {
    try withKnowledgeCopy { root in
        let file = root.appendingPathComponent("models/claude.md")
        let realFile = root.appendingPathComponent("claude-content.md")
        try FileManager.default.moveItem(at: file, to: realFile)
        try FileManager.default.createSymbolicLink(at: file, withDestinationURL: realFile)
        #expect(try KnowledgeBase.load(from: root).modelCard(for: .claude, modelLabel: nil).id == "claude")
        try Data("changed".utf8).write(to: realFile)
        #expect(throws: KnowledgeBaseError.hashMismatch("models/claude.md")) { try KnowledgeBase.load(from: root) }
    }
}

@Test func parsesQuotedScalarsJSONArraysAndBlockObjectsWithCRLF() throws {
    try withKnowledgeCopy { root in
        let text = #"""
        ---
        id: writing
        display_name: "写作：\"示例\"\t😀"
        priority: "99"
        updated_at: '2026-12-01'
        keywords: ["quoted \"term\"", "词\u7ec4", "a,b", "echo\\path"]
        clarifying_fields:
          - key: example
            label: 'User''s hint: key'
            placeholder: "one\ntwo\t\\"
        ---

            Markdown code
        第二行\#("  ")
        """#.replacingOccurrences(of: "\n", with: "\r\n")
        try writeCard(text, at: "scenes/writing.md", in: root)
        let scene = try #require(KnowledgeBase.load(from: root).scene(id: "writing"))
        #expect(scene.displayName == "写作：\"示例\"\t😀")
        #expect(scene.priority == 99)
        #expect(scene.updatedAt == "2026-12-01")
        #expect(scene.keywords == ["quoted \"term\"", "词组", "a,b", "echo\\path"])
        #expect(scene.clarifyingFields == [ClarifyingField(key: "example", label: "User's hint: key", placeholder: "one\ntwo\t\\")])
        #expect(scene.body == "    Markdown code\n第二行  ")
    }
}

@Test(arguments: ["[]", #"[{"key":"context","label":"关键背景","placeholder":"包含 \"原始\" 内容"}]"#])
func parsesInlineClarifyingFields(fields: String) throws {
    try withKnowledgeCopy { root in
        try writeCard(writingScene(clarifyingFields: fields), at: "scenes/writing.md", in: root)
        let scene = try #require(KnowledgeBase.load(from: root).scene(id: "writing"))
        #expect(scene.keywords == [])
        if fields == "[]" {
            #expect(scene.clarifyingFields == [])
        } else {
            #expect(scene.clarifyingFields == [ClarifyingField(key: "context", label: "关键背景", placeholder: "包含 \"原始\" 内容")])
        }
    }
}

@Test(arguments: [
    "[1]",
    #"[{"key":"x","label":"缺少输入提示"}]"#,
    #"[{"key":"x","label":"一","placeholder":"a"},{"key":"x","label":"二","placeholder":"b"}]"#,
    "\n  - key: context\n    label: \"未闭合\n    placeholder: 提示",
    "\n  - key: context\n    label: 提示\n    label: 重复\n    placeholder: 示例",
])
func rejectsInvalidClarifyingFields(fields: String) throws {
    try withKnowledgeCopy { root in
        try writeCard(writingScene(clarifyingFields: fields), at: "scenes/writing.md", in: root)
        do {
            _ = try KnowledgeBase.load(from: root)
            Issue.record("无效补充项被接受")
        } catch KnowledgeBaseError.invalidMarkdown(let path, _) {
            #expect(path == "scenes/writing.md")
        }
    }
}

private func writingScene(clarifyingFields: String) -> String {
    """
    ---
    id: writing
    display_name: 写作
    priority: 99
    updated_at: 2026-12-01
    keywords: []
    clarifying_fields: \(clarifyingFields)
    ---
    场景正文
    """
}

private func withKnowledgeCopy(_ test: (URL) throws -> Void) throws {
    let resource = try #require(Bundle.module.resourceURL)
    let source = resource.appendingPathComponent("knowledge", isDirectory: true)
    let temp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: temp, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: temp) }
    let root = temp.appendingPathComponent("knowledge", isDirectory: true)
    try FileManager.default.copyItem(at: source, to: root)
    try test(root)
}

private func editManifest(in root: URL, change: (inout [String: Any]) throws -> Void) throws {
    let url = root.appendingPathComponent("manifest.json")
    let data = try Data(contentsOf: url)
    var manifest = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
    try change(&manifest)
    try JSONSerialization.data(withJSONObject: manifest).write(to: url)
}

private func writeCard(_ text: String, at path: String, in root: URL) throws {
    let data = Data(text.utf8)
    try data.write(to: root.appendingPathComponent(path))
    let hash = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    try editManifest(in: root) { manifest in
        var files = try #require(manifest["files"] as? [[String: String]])
        let index = try #require(files.firstIndex { $0["path"] == path })
        files[index]["sha256"] = hash
        manifest["files"] = files
    }
}
