import Foundation
import Testing
@testable import PromptCore

@Test func parsesPlaceholderRangesInUTF16Coordinates() throws {
    let text = "👩🏽‍💻 前 {{待补充： 时间范围😀 }} 后 {{客户类型}}{{版本}} {{}} {{  }} {{待补充： }} {{{外层}}} {{未闭合"
    let spans = PlaceholderParser.placeholders(in: text)
    #expect(spans.map(\.hint) == ["时间范围😀", "客户类型", "版本"])
    #expect(spans.map(\.raw) == ["{{待补充： 时间范围😀 }}", "{{客户类型}}", "{{版本}}"])
    for span in spans {
        #expect(span.utf16Range == (text as NSString).range(of: span.raw))
        #expect(String(text[span.range]) == span.raw)
    }

    let combining = "{{关键}}\u{301}"
    let span = try #require(PlaceholderParser.placeholders(in: combining).first)
    #expect(span.utf16Range == NSRange(location: 0, length: "{{关键}}".utf16.count))
    #expect(span.raw == "{{关键}}")
}

@Test func cyclesPlaceholdersInBothDirections() throws {
    let text = "😀 {{第一个}}{{第二个}} 尾"
    let spans = PlaceholderParser.placeholders(in: text)
    let first = try #require(spans.first)
    let last = try #require(spans.last)
    #expect(PlaceholderParser.nextPlaceholder(after: 0, in: text) == first)
    #expect(PlaceholderParser.nextPlaceholder(after: NSMaxRange(first.utf16Range), in: text) == last)
    #expect(PlaceholderParser.nextPlaceholder(after: text.utf16.count, in: text) == first)
    #expect(PlaceholderParser.previousPlaceholder(before: last.utf16Range.location, in: text) == first)
    #expect(PlaceholderParser.previousPlaceholder(before: first.utf16Range.location, in: text) == last)
    #expect(PlaceholderParser.nextPlaceholder(after: 0, in: "{{}}") == nil)
    #expect(PlaceholderParser.previousPlaceholder(before: 0, in: "{{未闭合") == nil)
}

@Test func separatesSummaryAndKeepsPromptFormattingAndInlineMarkers() {
    let marker = RewriteOutputParser.separator
    let body = "    请分析 {{待补充：指标口径}}\r\n示例中的 \(marker) 保留。"
    let full = RewriteOutputParser.parse("\r\n\(body)\r\n\r\n \(marker)\t\r\n补入口径并要求复算。\n{{摘要不跳转}}")
    #expect(full.prompt == body)
    #expect(full.summary == "补入口径并要求复算。\n{{摘要不跳转}}")
    #expect(full.placeholders.map(\.hint) == ["指标口径"])
    #expect(RewriteOutputParser.parse("正文 \(marker) 行内").prompt == "正文 \(marker) 行内")
    #expect(RewriteOutputParser.parse("\(marker)\n只有摘要").prompt.isEmpty)
    #expect(RewriteOutputParser.parse(" ").prompt.isEmpty)
}

@Test func hidesEveryTrailingPrefixOfTheStreamingSeparator() {
    let marker = RewriteOutputParser.separator
    let body = "请分析 {{待补充：指标口径}}"
    for length in 0...marker.count {
        let partial = RewriteOutputParser.parse("\(body)\n\t\(marker.prefix(length))")
        #expect(partial.prompt == body)
        #expect(partial.summary == nil)
        #expect(partial.placeholders.count == 1)
    }
    #expect(RewriteOutputParser.parse("\(body)\n\(marker)\n摘要片").summary == "摘要片")
    #expect(RewriteOutputParser.parse("\(body)\n<<<样例").prompt == "\(body)\n<<<样例")
}
