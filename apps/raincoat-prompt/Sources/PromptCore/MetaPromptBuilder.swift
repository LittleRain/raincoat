import Foundation

public enum RewriteMode: String, Codable, Sendable {
    case fast, deep
}

public struct MetaPromptRequest: Sendable {
    public let originalTask: String
    public let target: AgentTarget
    public let modelLabel: String?
    public let mode: RewriteMode
    public let sceneID: String?
    public let clarifications: [String: String]

    public init(
        originalTask: String,
        target: AgentTarget,
        modelLabel: String? = nil,
        mode: RewriteMode = .fast,
        sceneID: String? = nil,
        clarifications: [String: String] = [:]
    ) {
        self.originalTask = originalTask
        self.target = target
        self.modelLabel = modelLabel
        self.mode = mode
        self.sceneID = sceneID
        self.clarifications = clarifications
    }
}

public struct MetaPrompt: Sendable, Codable, Equatable {
    public let systemPrompt: String
    public let userPrompt: String
    public let originalTask: String
    public let scene: SceneCard?
    public let modelCard: ModelCard
    public let mode: RewriteMode

    private enum CodingKeys: String, CodingKey { case systemPrompt, userPrompt, originalTask, scene, modelCard, mode }

    public func retrying(with feedback: String) -> MetaPrompt {
        MetaPrompt(
            systemPrompt: systemPrompt, userPrompt: userPrompt + "\n\n上次改写需要调整：\n" + feedback,
            originalTask: originalTask, scene: scene, modelCard: modelCard, mode: mode
        )
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(systemPrompt, forKey: .systemPrompt)
        try container.encode(userPrompt, forKey: .userPrompt)
        try container.encode(originalTask, forKey: .originalTask)
        try container.encode(scene, forKey: .scene)
        try container.encode(modelCard, forKey: .modelCard)
        try container.encode(mode, forKey: .mode)
    }
}

extension MetaPrompt {
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        systemPrompt = try container.decode(String.self, forKey: .systemPrompt)
        userPrompt = try container.decode(String.self, forKey: .userPrompt)
        originalTask = try container.decodeIfPresent(String.self, forKey: .originalTask) ?? ""
        scene = try container.decodeIfPresent(SceneCard.self, forKey: .scene)
        modelCard = try container.decode(ModelCard.self, forKey: .modelCard)
        mode = try container.decode(RewriteMode.self, forKey: .mode)
    }
}

public struct MetaPromptBuilder: Sendable {
    private static let examples = [
        (
            topic: "催排期邮件",
            poor: "请从沟通效能出发，先梳理背景，再拆解各方诉求，最后产出一封高质量的催排期邮件。",
            good: "帮我写封邮件催排期。请对方回一个能承诺的日期，语气像同事间确认进度。"
        ),
        (
            topic: "本地缓存接口",
            poor: "请制定全面的性能优化方案，依次分析缓存命中率、内存开销和并发瓶颈，再逐项落实。",
            good: "帮我给本地缓存接口提速。改完用同一组请求看耗时是否真的降了。没给流量条件就按常见负载假设并注明。"
        )
    ]

    public static let builtInExampleOutputs = examples.flatMap { [$0.poor, $0.good] }

    private let classifier: SceneClassifier
    private let now: @Sendable () -> Date
    public var knowledgeBase: KnowledgeBase { classifier.knowledgeBase }

    public init(knowledgeBase: KnowledgeBase, now: @escaping @Sendable () -> Date = { .now }) {
        classifier = SceneClassifier(knowledgeBase: knowledgeBase)
        self.now = now
    }

    public func build(_ request: MetaPromptRequest, classifySceneIfNeeded: Bool = true) -> MetaPrompt {
        let dateFormatter = DateFormatter()
        dateFormatter.locale = Locale(identifier: "en_US_POSIX")
        dateFormatter.timeZone = .current
        dateFormatter.dateFormat = "yyyy-MM-dd"
        let currentDate = dateFormatter.string(from: now())
        let scene = request.sceneID.flatMap(knowledgeBase.scene(id:))
            ?? (classifySceneIfNeeded ? classifier.classify(request.originalTask).scene : nil)
        let model = knowledgeBase.modelCard(for: request.target, modelLabel: request.modelLabel)
        let principles = knowledgeBase.universalPrinciples(for: request.mode)
            .map { "### \($0.title)\n\($0.body)" }.joined(separator: "\n\n")
        let examples = Self.examples.map {
            "\($0.topic)\n差：\($0.poor)\n好：\($0.good)"
        }.joined(separator: "\n\n")
        var system = """
        1. 把用户原话一字不改放在正文最前面。需要明确相对时间时，按当前日期就地加括号，比如“今年（\(currentDate.prefix(4)) 年）”。
        2. 像跟聪明同事说话，只补下游最容易走偏的 1～2 点，带上用户已补充的信息。原话够清楚就原样返回。
        3. 把解题交给下游。别替它列指标、拆步骤、定方案或举例，也别编造事实。
        4. 只有用户才知道、且会改变答案方向的前提，才留 1～2 个简短的 {{待补充：…}}；如果只是缺待处理材料（如原文、代码、SQL），只留占位符，不再补解题提示。其他没说的让下游按常见做法假设并注明。
        5. 避开模板、提示词术语和套话。按目标环境的能力和表达偏好来写，比如能否联网、能否读本地代码。
        6. 正文后另起一行只写：
        \(RewriteOutputParser.separator)
        下一行用一句大白话说明补了什么。没改就写“原话已足够清楚，未改动”。

        \(examples)

        ## 通用原则
        \(principles)

        ## 目标模型特征：\(model.displayName)（\(model.modelVersion)）
        推荐格式：\(model.preferredFormat)
        \(model.body)
        """
        let originalTask = AgentTarget.taskText(in: request.originalTask)
        let mode = request.mode == .fast ? "快速（克制补充）" : "深度"
        var inputs = [
            "当前日期：\(currentDate)\n当前模式：\(mode)",
            "用户原始任务：\n\(originalTask)"
        ]
        if let scene {
            system += "\n\n## 命中场景：\(scene.displayName)\n\(scene.body)"
            var pendingLabels: [String] = []
            for field in scene.clarifyingFields {
                if let value = request.clarifications[field.key],
                   !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    inputs.append("\(field.label)：\n\(value)")
                } else {
                    pendingLabels.append(field.label)
                }
            }
            if !pendingLabels.isEmpty {
                inputs.append("可能相关的背景（仅当确实会翻转结论时才挑 1～2 个留 {{待补充：…}}，其余让下游按常见做法假设并注明）：\(pendingLabels.joined(separator: "、"))")
            }
        }
        return MetaPrompt(
            systemPrompt: system, userPrompt: inputs.joined(separator: "\n\n"), originalTask: originalTask,
            scene: scene, modelCard: model, mode: request.mode
        )
    }
}
