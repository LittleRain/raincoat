---
id: data-analysis
display_name: 数据分析与归因
priority: 10
updated_at: 2026-12-01
keywords: ["数据", "退货率", "转化率", "留存", "同比", "环比", "归因", "指标", "漏斗", "波动", "异常", "排名", "口径", "统计", "报表", "sql", "a/b", "ab测试", "实验", "下跌", "上升", "拆解", "贡献度"]
clarifying_fields:
  - key: metric_and_window
    label: 核心指标与时间口径
    placeholder: 例如：近两周支付退货率，按支付周归属
  - key: raw_data
    label: 原始数据来源或限制
    placeholder: 例如：已附订单明细 / 仅有周汇总数据
  - key: decision_target
    label: 分析要支撑什么决策
    placeholder: 例如：定位波动主因，决定是否调整渠道投放
---
- 典型翻车：口径混算、忽略结构占比变化，把同期波动直接当因果。
- 高手先盯：先核对口径并区分结构变化和各组自身变化，分开说哪些是数据证实的、哪些还是猜测。
