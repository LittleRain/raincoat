# 可选信源数据规范

只编辑应用目录的 [data/curated-sources.json](../data/curated-sources.json)。文件使用 UTF-8 JSON，顶层仅允许整数 `version`（当前为 1）和数组 `sources`。空数组有效，不会自动添加订阅。目录接口与编译器每次读取时校验整份文件，修改后重新打开创建抽屉即可。禁用项也要通过校验，只有启用项出现在目录和编译上下文中。勾选条目只生成待验货任务，上线前仍需确认。

| 字段 | 约束 |
| --- | --- |
| id | 唯一且稳定的小写 slug，字母、数字组成，段间允许单个 `-` 或 `_`。草稿以此引用条目 |
| name | 非空展示名 |
| channel | 以下八个用户渠道 ID 之一 |
| domains | 非空领域标签数组，每项为非空字符串，如 `["大模型","产品"]` |
| default_method | `rss`、`api`、`cli`、`ego`、`cdp` 中该渠道支持的一种 |
| target_type | `source_pool` 固定来源或 `topic_search` 主动搜索 |
| config | 严格遵守 [JobSpec 白名单](../README.md#严格任务配置)。不填写密钥。browserEngine 如有须与 default_method 一致 |
| language | `zh`、`en`、`mixed` |
| quality_tier | `primary` 一手来源或 `curated` 筛选整理 |
| notes | 可选说明字符串 |
| enabled | 可选布尔值，默认 true |

用户指定的方式优先。媒体与博客选择 RSS 时用节目或文章订阅 XML 地址，API 用网页列表地址和 CSS 选择器或 useJina，EGO/CDP 用网页列表和 CSS。切换方式时请核对地址与内容格式。播客只录入单个节目的订阅源，小宇宙只录入节目页或节目 ID。不要填写平台首页、搜索页、单集音频或音频 enclosure 地址。未知字段、无效的渠道和方式组合、重复 ID 都会报错。

## 示例

以下为占位示例，仅供复制字段，使用前替换为实际目标。数据文件不含这些条目。

```json
{
  "version": 1,
  "sources": [
    {"id":"example-blog","name":"示例博客","channel":"media_blog","domains":["产品"],"default_method":"rss","target_type":"source_pool","config":{"url":"https://example.org/feed.xml","summaryIsBody":true},"language":"zh","quality_tier":"primary","notes":"示例","enabled":true},
    {"id":"example-xyz","name":"示例访谈","channel":"xiaoyuzhou","domains":["创业"],"default_method":"api","target_type":"source_pool","config":{"podcastId":"example-show","limit":10},"language":"zh","quality_tier":"primary"},
    {"id":"example-show","name":"示例播客","channel":"podcast","domains":["技术"],"default_method":"rss","target_type":"source_pool","config":{"url":"https://example.org/show/rss"},"language":"en","quality_tier":"primary"},
    {"id":"example-hn","name":"技术讨论","channel":"hacker_news","domains":["工程"],"default_method":"api","target_type":"topic_search","config":{"query":"compiler"},"language":"en","quality_tier":"curated"},
    {"id":"example-reddit","name":"示例社区","channel":"reddit","domains":["工程"],"default_method":"cdp","target_type":"source_pool","config":{"subreddit":"example","sort":"new"},"language":"en","quality_tier":"curated"},
    {"id":"example-v2","name":"开发讨论","channel":"v2ex","domains":["技术"],"default_method":"api","target_type":"source_pool","config":{"feed":"latest","keywords":["编译器"]},"language":"zh","quality_tier":"curated"},
    {"id":"example-x","name":"示例账号","channel":"twitter","domains":["大模型"],"default_method":"cli","target_type":"source_pool","config":{"account":"example"},"language":"mixed","quality_tier":"primary"},
    {"id":"example-notes","name":"产品笔记","channel":"xiaohongshu","domains":["产品"],"default_method":"ego","target_type":"topic_search","config":{"query":"产品体验"},"language":"zh","quality_tier":"curated"}
  ]
}
```

在应用目录执行以下命令可直接校验当前数据文件。传入自定义文件路径时调用 `loadCuratedSources(path)`。

```sh
node --import tsx --input-type=module -e 'import {loadCuratedSources} from "./src/collectors/curated-sources.ts"; console.log(loadCuratedSources().length)'
```
