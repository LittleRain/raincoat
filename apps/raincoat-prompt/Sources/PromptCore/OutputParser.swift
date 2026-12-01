import Foundation

public struct PlaceholderSpan: Sendable, Equatable {
    public let range: Range<String.Index>
    public let utf16Range: NSRange
    public let raw: String
    public let hint: String
}

public enum PlaceholderParser {
    private static let pattern = try! NSRegularExpression(pattern: #"(?<!\{)\{\{([^{}]+)\}\}(?!\})"#)

    public static func placeholders(in text: String) -> [PlaceholderSpan] {
        let source = text as NSString
        return pattern.matches(in: text, range: NSRange(location: 0, length: source.length)).compactMap { match in
            let content = source.substring(with: match.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines)
            let prefix = "待补充："
            let hint = (content.hasPrefix(prefix) ? String(content.dropFirst(prefix.count)) : content)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !hint.isEmpty else { return nil }

            let range = match.range
            let start = String.Index(utf16Offset: range.location, in: text)
            let end = String.Index(utf16Offset: NSMaxRange(range), in: text)
            return PlaceholderSpan(range: start..<end, utf16Range: range, raw: source.substring(with: range), hint: hint)
        }
    }

    /// Pass the selection's end or the caret location in UTF-16 coordinates.
    public static func nextPlaceholder(after utf16Location: Int, in text: String) -> PlaceholderSpan? {
        let spans = placeholders(in: text)
        return spans.first { $0.utf16Range.location >= utf16Location } ?? spans.first
    }

    /// Pass the selection's start or the caret location in UTF-16 coordinates.
    public static func previousPlaceholder(before utf16Location: Int, in text: String) -> PlaceholderSpan? {
        let spans = placeholders(in: text)
        return spans.last { NSMaxRange($0.utf16Range) <= utf16Location } ?? spans.last
    }
}

public struct ParsedRewriteOutput: Sendable, Equatable {
    public let prompt: String
    public let summary: String?
    public let placeholders: [PlaceholderSpan]
}

public enum RewriteOutputParser {
    public static let separator = "<<<SUMMARY>>>"

    public static func parse(_ raw: String) -> ParsedRewriteOutput {
        parse(raw, acceptInlineSeparator: false)
    }

    static func parse(_ raw: String, acceptInlineSeparator: Bool) -> ParsedRewriteOutput {
        if acceptInlineSeparator {
            if let marker = raw.range(of: separator) {
                let body = parse(String(raw[..<marker.lowerBound]))
                let summary = raw[marker.upperBound...].trimmingCharacters(in: .whitespacesAndNewlines)
                return ParsedRewriteOutput(prompt: body.prompt, summary: summary.isEmpty ? nil : summary,
                                           placeholders: body.placeholders)
            }

            // An incomplete marker at the end of a streaming chunk is not preview text.
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            for length in (1..<separator.count).reversed() where trimmed.hasSuffix(separator.prefix(length)) {
                let end = raw.lastIndex(where: { !$0.isWhitespace }).map { raw.index(after: $0) } ?? raw.endIndex
                return parse(String(raw[..<end].dropLast(length)))
            }
        }
        let lines = raw.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
        var promptLines = lines[...]
        var summary: String?
        if let index = lines.firstIndex(where: { $0.trimmingCharacters(in: .whitespaces) == separator }) {
            promptLines = lines[..<index]
            let suffix = raw[lines[index].endIndex...].trimmingCharacters(in: .whitespacesAndNewlines)
            summary = suffix.isEmpty ? nil : suffix
        } else if let last = lines.last {
            let candidate = last.drop(while: { $0.isWhitespace })
            if !candidate.isEmpty, separator.hasPrefix(candidate) { promptLines = promptLines.dropLast() }
        }

        let prompt: String
        if let first = promptLines.first(where: { !$0.allSatisfy(\.isWhitespace) }),
           let last = promptLines.last(where: { !$0.allSatisfy(\.isWhitespace) }) {
            prompt = String(raw[first.startIndex..<last.endIndex])
        } else {
            prompt = ""
        }
        return ParsedRewriteOutput(prompt: prompt, summary: summary, placeholders: PlaceholderParser.placeholders(in: prompt))
    }
}
