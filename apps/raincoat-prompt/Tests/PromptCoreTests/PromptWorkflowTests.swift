import Foundation
import Testing
@testable import PromptCore

@Test func liveDraftClassificationUpdatesCandidatesAndResetsWhenCleared() throws {
    let knowledge = try KnowledgeBase.bundled()
    var workflow = PromptWorkflow()

    workflow.updateDraft("   \n", using: knowledge)
    #expect(workflow.step == .input)
    #expect(!workflow.hasDraft)
    #expect(workflow.scene == nil)
    #expect(workflow.visibleSceneCandidates.isEmpty)

    workflow.updateDraft("重构 Swift 模块并修复并发 bug，看看为什么会崩溃", using: knowledge)
    #expect(workflow.hasDraft)
    #expect(workflow.scene?.id == "coding-dev")
    #expect(workflow.visibleSceneCandidates.map(\.id) == ["coding-dev"])
    #expect(workflow.availableScenes.map(\.id) == [
        "coding-dev", "data-analysis", "decision-critique", "learning", "proposal-design",
        "research", "ppt", "report", "writing"
    ])

    workflow.updateDraft("做一个数据复盘 PPT", using: knowledge)
    #expect(workflow.scene?.id == "ppt")
    #expect(workflow.visibleSceneCandidates.count == 3)
    #expect(workflow.visibleSceneCandidates.first?.id == "ppt")

    workflow.updateDraft("给橘猫起个名字", using: knowledge)
    #expect(workflow.scene == nil)
    #expect(workflow.visibleSceneCandidates.isEmpty)
}

@Test func manualSceneSelectionAndDismissalPersistAcrossDraftEditsUntilClearedOrRestored() throws {
    let knowledge = try KnowledgeBase.bundled()
    var workflow = PromptWorkflow()

    workflow.updateDraft("分析最近两周退货率", using: knowledge)
    #expect(workflow.scene?.id == "data-analysis")

    workflow.selectScene("writing", using: knowledge)
    #expect(workflow.sceneSelection == .manual("writing"))
    #expect(workflow.scene?.id == "writing")
    #expect(workflow.visibleSceneCandidates.map(\.id) == ["writing"])

    workflow.updateDraft("分析最近两周退货率和转化率", using: knowledge)
    #expect(workflow.sceneSelection == .manual("writing"))
    #expect(workflow.scene?.id == "writing")

    workflow.selectScene("missing", using: knowledge)
    #expect(workflow.sceneSelection == .manual("writing"))

    workflow.selectScene(nil)
    #expect(workflow.sceneSelection == .none)
    #expect(workflow.scene == nil)
    #expect(workflow.visibleSceneCandidates.isEmpty)

    workflow.updateDraft("分析最近两周退货率、转化率与留存", using: knowledge)
    #expect(workflow.sceneSelection == .none)
    #expect(workflow.scene == nil)

    workflow.restoreAutomaticScene()
    #expect(workflow.sceneSelection == .automatic)
    #expect(workflow.scene?.id == "data-analysis")

    workflow.selectScene(nil)
    workflow.updateDraft("   ", using: knowledge)
    #expect(workflow.sceneSelection == .automatic)
    workflow.updateDraft("重构 Swift 模块", using: knowledge)
    #expect(workflow.scene?.id == "coding-dev")
}

@Test func directRewriteAndBackToInputPreserveDraftAndManualScene() throws {
    let knowledge = try KnowledgeBase.bundled()
    var workflow = PromptWorkflow()

    workflow.updateDraft("写本周周报", using: knowledge)
    workflow.selectScene("writing", using: knowledge)

    let firstRequest = workflow.startRewrite(using: knowledge, target: .qoder, modelLabel: nil, mode: .deep)
    let first = try #require(firstRequest)
    #expect(workflow.step == .generating)
    #expect(first.scene?.id == "writing")
    #expect(first.modelCard.id == "qoder")
    #expect(first.mode == .deep)
    #expect(workflow.startRewrite(using: knowledge, target: .qoder, modelLabel: nil, mode: .deep) == nil)

    workflow.selectScene("report")
    #expect(workflow.scene?.id == "writing")

    workflow.backToInput()
    #expect(workflow.step == .input)
    #expect(workflow.draft == "写本周周报")
    #expect(workflow.sceneSelection == .manual("writing"))
    #expect(workflow.scene?.id == "writing")

    try #require(workflow.startRewrite(using: knowledge, target: .qoder, modelLabel: nil, mode: .deep) != nil)
    workflow.fail("请配置 API Key")
    #expect(workflow.step == .failed("请配置 API Key"))
    #expect(workflow.copyablePrompt == nil)

    workflow.backToInput()
    #expect(workflow.step == .input)
    #expect(workflow.sceneSelection == .manual("writing"))
}

@Test func inPlaceRerunFromPreviewUsesUpdatedSceneTargetModelAndMode() throws {
    let knowledge = try KnowledgeBase.bundled()
    var workflow = PromptWorkflow()
    workflow.updateDraft("写本周周报", using: knowledge)

    let initialRequest = workflow.startRewrite(using: knowledge, target: .general, modelLabel: nil, mode: .fast)
    let initial = try #require(initialRequest)
    #expect(initial.scene?.id == "report")
    #expect(initial.modelCard.id == "general")
    #expect(initial.mode == .fast)

    workflow.receive(.completed(RewriteOutputParser.parse("写本周周报，突出重点结论。")))
    #expect(workflow.step == .preview)

    workflow.selectScene("ppt", using: knowledge)
    #expect(workflow.scene?.id == "ppt")

    let rerunRequest = workflow.startRewrite(
        using: knowledge, target: .claude, modelLabel: "Claude Opus 5.5", mode: .deep
    )
    let rerun = try #require(rerunRequest)
    #expect(workflow.step == .generating)
    #expect(rerun.scene?.id == "ppt")
    #expect(rerun.modelCard.id == "claude")
    #expect(rerun.mode == .deep)
}

@Test func rewritesUnclassifiedDraftDirectlyWithoutSceneCard() throws {
    let knowledge = try KnowledgeBase.bundled()
    var workflow = PromptWorkflow()
    workflow.draft = "给橘猫起个名字"

    let promptRequest = workflow.startRewrite(using: knowledge, target: .general, modelLabel: nil, mode: .fast)
    let prompt = try #require(promptRequest)
    #expect(workflow.step == .generating)
    #expect(workflow.scene == nil)
    #expect(prompt.scene == nil)
    #expect(prompt.userPrompt.contains("给橘猫起个名字"))
    #expect(!prompt.systemPrompt.contains("## 命中场景"))

    workflow.receive(.completed(RewriteOutputParser.parse("给这只橘猫起几个好叫的名字。")))
    #expect(workflow.step == .preview)
    #expect(workflow.copyablePrompt == "给这只橘猫起几个好叫的名字。")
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
    #expect(workflow.placeholders.map(\.hint) == ["指标", "样本"])
    workflow.editPreview("比较退货率与 {{样本}}")
    #expect(workflow.unfilledCount == 1)
    #expect(workflow.copyablePrompt == "比较退货率与 {{样本}}")
    #expect(workflow.summary == "比较同一口径")
}

@Test func cancellingClearsPartialRewriteAndIgnoresLateEvents() throws {
    let knowledge = try KnowledgeBase.bundled()
    var workflow = PromptWorkflow()
    workflow.updateDraft("分析退货率", using: knowledge)
    workflow.selectScene("writing", using: knowledge)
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
    #expect(workflow.sceneSelection == .manual("writing"))
    #expect(workflow.preview.isEmpty)
    #expect(workflow.summary == nil)
    #expect(workflow.copyablePrompt == nil)
}

@Test func retryPreservesPreviousPreviewUntilNewNonEmptyOutputArrives() throws {
    let knowledge = try KnowledgeBase.bundled()
    var workflow = PromptWorkflow()
    workflow.draft = "分析退货率"
    try #require(workflow.startRewrite(using: knowledge, target: .general, modelLabel: nil, mode: .fast) != nil)

    workflow.receive(.delta("思考框架\n<<<SUMMARY>>>\n首轮摘要"))
    #expect(workflow.preview == "思考框架")
    #expect(workflow.summary == "首轮摘要")

    workflow.receive(.retrying)
    #expect(workflow.step == .generating)
    #expect(workflow.isRetrying)
    #expect(workflow.isShowingStaleRetryPreview)
    #expect(workflow.preview == "思考框架")
    #expect(workflow.summary == "首轮摘要")

    workflow.receive(.delta("   \n"))
    #expect(workflow.isShowingStaleRetryPreview)
    #expect(workflow.preview == "思考框架")
    #expect(workflow.summary == "首轮摘要")

    workflow.receive(.delta("分析退货率"))
    #expect(workflow.isRetrying)
    #expect(!workflow.isShowingStaleRetryPreview)
    #expect(workflow.preview == "分析退货率")
    #expect(workflow.summary == nil)
}

@Test func retryReplacesStalePreviewCleanlyAndResetClearsAllState() throws {
    let knowledge = try KnowledgeBase.bundled()
    var workflow = PromptWorkflow()
    workflow.updateDraft("分析退货率", using: knowledge)
    workflow.selectScene("writing", using: knowledge)
    try #require(workflow.startRewrite(using: knowledge, target: .general, modelLabel: nil, mode: .fast) != nil)

    workflow.receive(.delta("思考框架\n<<<SUMMARY>>>\n首轮摘要"))
    workflow.receive(.retrying)
    workflow.receive(.delta("\n"))
    #expect(workflow.isShowingStaleRetryPreview)
    #expect(workflow.preview == "思考框架")

    workflow.receive(.delta("分析退货率"))
    #expect(!workflow.isShowingStaleRetryPreview)
    #expect(workflow.preview == "分析退货率")
    #expect(workflow.summary == nil)

    workflow.receive(.delta("\n按同一口径对比。\n<<<SUMMARY>>>\n补充比较口径。"))
    #expect(workflow.preview == "分析退货率\n按同一口径对比。")
    #expect(workflow.summary == "补充比较口径。")

    workflow.receive(.completed(RewriteOutputParser.parse(
        "分析退货率\n按同一口径对比。\n<<<SUMMARY>>>\n补充比较口径。"
    )))
    #expect(workflow.step == .preview)
    #expect(!workflow.isRetrying)
    #expect(!workflow.isShowingStaleRetryPreview)
    #expect(workflow.copyablePrompt == "分析退货率\n按同一口径对比。")
    #expect(workflow.summary == "补充比较口径。")

    workflow.reset()
    #expect(workflow.step == .input)
    #expect(workflow.draft.isEmpty)
    #expect(workflow.sceneSelection == .automatic)
    #expect(workflow.scene == nil)
    #expect(workflow.preview.isEmpty)
    #expect(workflow.summary == nil)
    #expect(!workflow.isRetrying)
    #expect(!workflow.isShowingStaleRetryPreview)
}
