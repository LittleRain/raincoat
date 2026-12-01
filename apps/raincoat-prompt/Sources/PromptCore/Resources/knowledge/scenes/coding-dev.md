---
id: coding-dev
display_name: 代码与技术开发
priority: 10
updated_at: 2026-12-01
keywords: ["代码", "重构", "bug", "报错", "调试", "性能", "接口", "api", "模块", "函数", "单测", "并发", "重试", "死锁", "内存", "延迟", "提速", "崩溃", "crash", "swift", "python", "typescript", "rust", "go", "react", "索引", "脚本", "cli", "code review"]
clarifying_fields:
  - key: codebase_context
    label: 代码范围 / 技术栈 / 报错现象
    placeholder: 例如：Swift 6 macOS 客户端，或贴上关键报错与文件路径
  - key: invariant_or_constraint
    label: 不可破坏的不变量与边界
    placeholder: 例如：保持外部接口兼容、零第三方依赖
  - key: verification
    label: 客观验收方式
    placeholder: 例如：新增属性测试/回归单测全绿、耗时明显降低
---
- 典型翻车：打表面创可贴补丁、不看实际源码凭猜修改，或改完不做验证。
- 高手先盯：先看一手源码找根因，授权彻底改干净并明确怎么验证通过，把拿不准的取舍单列出来。
