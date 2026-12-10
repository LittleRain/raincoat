import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dropTitleLine, extractParagraphs, isImageLine, parseImageLine, rawParagraphs, relocateMark, splitSentences, textOnly } from '../lib/learn.js'

test('抓下来的正文不会把标题再当第一段', () => {
  const paragraphs = ['命令行 agent 为什么更适合长任务', '第一段正文。', '第二段正文。']
  assert.deepEqual(dropTitleLine('命令行 agent 为什么更适合长任务', paragraphs), ['第一段正文。', '第二段正文。'])
})

test('标题只是正文开头一小截时也去掉', () => {
  assert.deepEqual(dropTitleLine('Agent 并行踩坑指南', ['Agent 并行踩坑指南：五个坑', '正文。']), ['正文。'])
})

test('不相干的第一段原样保留', () => {
  const paragraphs = ['先说结论。', '再讲过程。']
  assert.deepEqual(dropTitleLine('一篇讲流程的文章', paragraphs), paragraphs)
})

test('只有一段时不删，免得整篇空掉', () => {
  assert.deepEqual(dropTitleLine('标题', ['标题']), ['标题'])
})

test('开头是封面图时，标题行照样去掉，图片留着', () => {
  const paragraphs = ['![](https://a.example.com/cover.png)', '标题', '正文第一段。']
  assert.deepEqual(dropTitleLine('标题', paragraphs), ['![](https://a.example.com/cover.png)', '正文第一段。'])
})

test('正文配图留在原位：懒加载取 data-src，相对地址补全，装饰图丢掉', () => {
  const html = [
    '<article>',
    '<p>第一段正文，够长了吧。</p>',
    '<img class="avatar" src="https://a.example.com/avatar.png">',
    '<img data-src="https://mmbiz.qpic.cn/mmbiz_png/abc/640?wx_fmt=png" data-w="1080">',
    '<img src="/rel/pic.png" width="800">',
    '<p>第二段正文，也够长。</p>',
    '</article>',
  ].join('')
  assert.deepEqual(extractParagraphs(html, 'https://mp.weixin.qq.com/s/xyz'), [
    '第一段正文，够长了吧。',
    '![](https://mmbiz.qpic.cn/mmbiz_png/abc/640?wx_fmt=png)',
    '![](https://mp.weixin.qq.com/rel/pic.png)',
    '第二段正文，也够长。',
  ])
})

test('表情、图标、小尺寸图不算正文配图', () => {
  const html = [
    '<p>正文段落写得够长。</p>',
    '<img src="https://a.example.com/emoji/1.png">',
    '<img src="https://a.example.com/icon.png">',
    '<img src="https://a.example.com/small.png" width="24">',
    '<img src="data:image/png;base64,AAAA">',
    '<img src="https://a.example.com/pic.svg">',
  ].join('')
  assert.deepEqual(extractParagraphs(html, 'https://a.example.com/post'), ['正文段落写得够长。'])
})

test('图片行只认整行 markdown，混在文字里的不算', () => {
  assert.equal(isImageLine('![](https://a.example.com/1.png)'), true)
  assert.equal(isImageLine('前面有字 ![](https://a.example.com/1.png)'), false)
  assert.deepEqual(parseImageLine('![说明](https://a.example.com/1.png)'), { alt: '说明', url: 'https://a.example.com/1.png' })
  assert.equal(parseImageLine('普通文字'), null)
  assert.deepEqual(textOnly(['正文。', '![](https://a.example.com/1.png)']), ['正文。'])
})

test('raw 段落切法稳定：学习 tab 写进去的段落切回来还是同一批（图片行保留）', () => {
  const body = '# 标题\n\n> 抓取于 2026-12-01\n\n第一段。\n\n![](https://a.example.com/1.png)\n\n第二段。\n\n![图](x.png)\n'
  assert.deepEqual(rawParagraphs(body), ['第一段。', '![](https://a.example.com/1.png)', '第二段。', '![图](x.png)'])
})

test('引文定位：先按段落命中，再按原文找回', () => {
  const paragraphs = ['第一段。', '第二段里有一句要紧的话。', '第三段。']
  assert.deepEqual(relocateMark({ para: 1, quote: '一句要紧的话' }, paragraphs), { para: 1, range: [5, 11], rangeReliable: true })
  assert.deepEqual(relocateMark({ para: 9, quote: '第三段' }, paragraphs), { para: 2, range: [0, 3], rangeReliable: true })
  const lost = relocateMark({ para: 0, quote: '换过的正文' }, paragraphs)
  assert.equal(lost.range, null)
  assert.equal(lost.rangeReliable, false)
})

test('句子切分保留句尾标点，引号跟着前一句', () => {
  assert.deepEqual(splitSentences('第一句。第二句！」第三句？'), ['第一句。', '第二句！」', '第三句？'])
})
