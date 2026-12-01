---
id: decision-critique
display_name: 决策与挑刺
priority: 10
updated_at: 2026-12-01
keywords: ["挑刺", "漏洞", "批判", "红队", "反方", "值不值得", "值不值得做", "该不该", "决策", "可行性", "风险评估", "劝退", "预演", "事前验尸", "帮我看看值不值得", "评估一下"]
clarifying_fields:
  - key: decision_context
    label: 备选方案或当前倾斜选项
    placeholder: 例如：全量迁移到向量数据库做 RAG，或只针对高频 QA 试点
  - key: stakes_and_cost
    label: 投入成本与试错代价
    placeholder: 例如：2 名工程师 1 个月研发 + 迁移维护成本
  - key: killer_concern
    label: 最担心踩到的隐含风险
    placeholder: 例如：投入产出比不划算 / 权限与幻觉风险
---
- 典型翻车：顺着用户夸方案，或各打五十大板不给明确结论。
- 高手先盯：反驳立场与更低成本的替代选项、明确站队结论，以及决定结论翻转的关键前提。
