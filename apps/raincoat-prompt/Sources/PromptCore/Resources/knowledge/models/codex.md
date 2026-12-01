---
id: codex
display_name: Codex CLI
aliases: ["Codex", "Codex CLI"]
agent_targets: ["codex"]
model_version: 6.x
updated_at: 2026-12-01
preferred_format: concise-natural
sources: ["https://developers.openai.com/api/docs/guides/prompt-engineering"]
---
- 能力边界：具备本地代码工作区与命令执行权限（联网视环境而定），推理强。
- 怪癖：涉及代码库、目录或本地文件时，直接让它先看实际文件再判断；明确给出怎么验证通过，不要帮它拆步骤。
