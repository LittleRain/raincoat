import CryptoKit
import Foundation
import Testing
@testable import PromptCore

@Test func confirmsSceneAndBuildsRewriteWithEnteredContext() throws {
    let knowledge = try KnowledgeBase.bundled()
    var workflow = PromptWorkflow()
    workflow.confirmScene(using: knowledge)
    #expect(workflow.step == .input)
    workflow.draft = "分析最近两周退货率，找出异常指标"
    workflow.confirmScene(using: knowledge)
    #expect(workflow.step == .confirmation)
    #expect(workflow.scene?.id == "data-analysis")
    #expect(workflow.availableScenes.map(\.id) == [
        "coding-dev", "data-analysis", "decision-critique", "learning", "proposal-design",
        "research", "ppt", "report", "writing"
    ])
    #expect(workflow.scene?.clarifyingFields.count == 3)
    workflow.setClarification("退货申请数 / 成交订单数", for: "metric_and_window")
    workflow.setClarification("不应加入", for: "unknown")

    let request = workflow.startRewrite(using: knowledge, target: .qoder, modelLabel: nil, mode: .deep)
    let prompt = try #require(request)
    #expect(workflow.step == .generating)
    #expect(workflow.availableScenes.count == 9)
    #expect(prompt.scene?.id == "data-analysis")
    #expect(prompt.modelCard.id == "qoder")
    #expect(prompt.mode == .deep)
    #expect(prompt.userPrompt.contains(workflow.draft))
    #expect(prompt.userPrompt.contains("退货申请数 / 成交订单数"))
    #expect(!prompt.userPrompt.contains("不应加入"))
    #expect(workflow.startRewrite(using: knowledge, target: .qoder, modelLabel: nil, mode: .deep) == nil)
}

@Test func directRewriteClassifiesWithoutUsingPreviousClarifications() throws {
    let knowledge = try KnowledgeBase.bundled()
    var workflow = PromptWorkflow()
    workflow.draft = "梳理竞品的一手资料并对照功能"
    workflow.confirmScene(using: knowledge)
    workflow.setClarification("曾经填过的资料", for: "hard_criteria")
    workflow.backToInput()
    let request = workflow.startRewrite(using: knowledge, target: .doubao, modelLabel: nil, mode: .fast)
    let prompt = try #require(request)
    #expect(prompt.scene?.id == "research")
    #expect(prompt.modelCard.id == "doubao")
    #expect(!prompt.userPrompt.contains("曾经填过的资料"))
    #expect(workflow.step == .generating)

    workflow.fail("请配置 API Key")
    #expect(workflow.step == .failed("请配置 API Key"))
    #expect(workflow.copyablePrompt == nil)
    let retryRequest = workflow.startRewrite(using: knowledge, target: .doubao, modelLabel: nil, mode: .fast)
    let retry = try #require(retryRequest)
    #expect(retry == prompt)
}

@Test(arguments: [true, false])
func rewritesUnclassifiedDraftWithOrWithoutConfirmation(confirm: Bool) throws {
    let knowledge = try KnowledgeBase.bundled()
    var workflow = PromptWorkflow()
    workflow.draft = "给橘猫起个名字"
    if confirm {
        workflow.confirmScene(using: knowledge)
        #expect(workflow.step == .confirmation)
        #expect(workflow.scene == nil)
        #expect(workflow.availableScenes.count == 9)
    }

    let request = workflow.startRewrite(using: knowledge, target: .general, modelLabel: nil, mode: .fast)
    let prompt = try #require(request)
    #expect(workflow.step == .generating)
    #expect(workflow.scene == nil)
    #expect(workflow.availableScenes.count == 9)
    #expect(prompt.scene == nil)
    #expect(prompt.userPrompt.contains(workflow.draft))
    #expect(!prompt.systemPrompt.contains("## 命中场景"))

    workflow.receive(.completed(RewriteOutputParser.parse("给这只橘猫起几个好叫的名字。")))
    #expect(workflow.step == .preview)
    #expect(workflow.copyablePrompt == "给这只橘猫起几个好叫的名字。")
}

@Test func manuallySelectsAndClearsSceneWithoutRestoringAutomaticMatchOnRewriteOrRetry() throws {
    let knowledge = try KnowledgeBase.bundled()
    var workflow = PromptWorkflow()
    workflow.draft = "写本周周报"
    workflow.confirmScene(using: knowledge)
    #expect(workflow.scene?.id == "report")
    workflow.selectScene(nil)
    #expect(workflow.scene == nil)
    workflow.selectScene("writing")
    #expect(workflow.scene?.id == "writing")
    workflow.setClarification("运营团队", for: "audience_and_tone")
    workflow.selectScene(nil)
    #expect(workflow.scene == nil)
    #expect(workflow.clarifications["audience_and_tone"] == "运营团队")

    let request = workflow.startRewrite(using: knowledge, target: .general, modelLabel: nil, mode: .fast)
    let prompt = try #require(request)
    #expect(prompt.scene == nil)
    #expect(!prompt.userPrompt.contains("运营团队"))
    workflow.fail("请配置 API Key")
    let retryRequest = workflow.startRewrite(using: knowledge, target: .general, modelLabel: nil, mode: .fast)
    let retry = try #require(retryRequest)
    #expect(retry == prompt)
}

@Test func sceneChangesPreserveSharedAndPreviouslyEnteredFields() throws {
    try withSharedFieldKnowledge { knowledge in
        var workflow = PromptWorkflow()
        workflow.draft = "分析退货率和异常指标"
        workflow.confirmScene(using: knowledge)
        workflow.setClarification("最近两周", for: "metric_and_window")
        workflow.setClarification("原始订单", for: "raw_data")
        workflow.selectScene("writing")
        #expect(workflow.scene?.clarifyingFields.first?.key == "metric_and_window")
        #expect(workflow.clarifications["metric_and_window"] == "最近两周")
        workflow.setClarification("最近四周", for: "metric_and_window")
        workflow.selectScene("missing")
        #expect(workflow.scene?.id == "writing")
        workflow.selectScene("data-analysis")
        #expect(workflow.scene?.id == "data-analysis")
        let request = workflow.startRewrite(using: knowledge, target: .general, modelLabel: nil, mode: .fast)
        let prompt = try #require(request)
        #expect(prompt.userPrompt.contains("最近四周"))
        #expect(prompt.userPrompt.contains("原始订单"))
    }
}

@Test func streamsAndCopiesOnlyEditedPromptWithRemainingPlaceholderCount() throws {
    let knowledge = try KnowledgeBase.bundled()
    var workflow = PromptWorkflow()
    workflow.draft = "生成 Prompt"
    try #require(workflow.startRewrite(using: knowledge, target: .general, modelLabel: nil, mode: .fast) != nil)
    let body = "比较 {{指标}} 与 {{样本}}"
    workflow.receive(.delta(body))
    for character in "\n<<<SUMMARY>>>" {
        workflow.receive(.delta(String(character)))
        #expect(workflow.preview == body)
        #expect(workflow.summary == nil)
    }
    workflow.receive(.delta("\n比较同一口径"))
    #expect(workflow.summary == "比较同一口径")
    #expect(workflow.copyablePrompt == nil)
    workflow.receive(.completed(RewriteOutputParser.parse("\(body)\n<<<SUMMARY>>>\n比较同一口径")))
    #expect(workflow.step == .preview)
    #expect(workflow.unfilledCount == 2)
    workflow.editPreview("比较退货率与 {{样本}}")
    #expect(workflow.unfilledCount == 1)
    #expect(workflow.copyablePrompt == "比较退货率与 {{样本}}")
    #expect(workflow.summary == "比较同一口径")
}

@Test func cancellingClearsPartialRewriteAndIgnoresLateEvents() throws {
    let knowledge = try KnowledgeBase.bundled()
    var workflow = PromptWorkflow()
    workflow.draft = "分析退货率"
    workflow.confirmScene(using: knowledge)
    workflow.setClarification("最近两周", for: "metric_and_window")
    try #require(workflow.startRewrite(using: knowledge, target: .general, modelLabel: nil, mode: .fast) != nil)

    workflow.receive(.delta("部分正文<<<SUM"))
    #expect(workflow.preview == "部分正文")
    workflow.receive(.delta("MARY>>>摘要"))
    #expect(workflow.summary == "摘要")
    workflow.backToInput()
    workflow.receive(.completed(RewriteOutputParser.parse("取消后到达")))
    workflow.fail("取消后到达")
    #expect(workflow.step == .input)
    #expect(workflow.draft == "分析退货率")
    #expect(workflow.clarifications["metric_and_window"] == "最近两周")
    #expect(workflow.preview.isEmpty)
    #expect(workflow.summary == nil)
    #expect(workflow.copyablePrompt == nil)
}

@Test func retryClearsPartialOutputAndAcceptsTheSecondStream() throws {
    let knowledge = try KnowledgeBase.bundled()
    var workflow = PromptWorkflow()
    workflow.draft = "分析退货率"
    try #require(workflow.startRewrite(using: knowledge, target: .general, modelLabel: nil, mode: .fast) != nil)

    workflow.receive(.delta("思考框架\n<<<SUMMARY>>>\n首轮摘要"))
    #expect(workflow.preview == "思考框架")
    #expect(workflow.summary == "首轮摘要")
    workflow.receive(.retrying)
    #expect(workflow.step == .generating)
    #expect(workflow.preview.isEmpty)
    #expect(workflow.summary == nil)
    #expect(workflow.copyablePrompt == nil)

    workflow.receive(.delta("分析退货率"))
    #expect(workflow.preview == "分析退货率")
    workflow.receive(.delta("\n按同一口径对比。\n<<<SUMMARY>>>\n补充比较口径。"))
    #expect(workflow.preview == "分析退货率\n按同一口径对比。")
    #expect(workflow.summary == "补充比较口径。")
    workflow.receive(.completed(RewriteOutputParser.parse(
        "分析退货率\n按同一口径对比。\n<<<SUMMARY>>>\n补充比较口径。"
    )))
    #expect(workflow.step == .preview)
    #expect(workflow.copyablePrompt == "分析退货率\n按同一口径对比。")
    #expect(workflow.summary == "补充比较口径。")
}

private func withSharedFieldKnowledge(_ test: (KnowledgeBase) throws -> Void) throws {
    let source = try #require(Bundle.module.resourceURL).appendingPathComponent("knowledge")
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.copyItem(at: source, to: root)
    defer { try? FileManager.default.removeItem(at: root) }
    let path = "scenes/writing.md"
    let sceneURL = root.appendingPathComponent(path)
    let sceneText = try String(contentsOf: sceneURL, encoding: .utf8)
    let changed = Data(sceneText.replacingOccurrences(of: "- key: audience_and_tone", with: "- key: metric_and_window").utf8)
    try changed.write(to: sceneURL)
    let manifestURL = root.appendingPathComponent("manifest.json")
    let manifestData = try Data(contentsOf: manifestURL)
    var manifest = try #require(JSONSerialization.jsonObject(with: manifestData) as? [String: Any])
    var files = try #require(manifest["files"] as? [[String: String]])
    let index = try #require(files.firstIndex { $0["path"] == path })
    files[index]["sha256"] = SHA256.hash(data: changed).map { String(format: "%02x", $0) }.joined()
    manifest["files"] = files
    try JSONSerialization.data(withJSONObject: manifest).write(to: manifestURL)
    try test(KnowledgeBase.load(from: root))
}
