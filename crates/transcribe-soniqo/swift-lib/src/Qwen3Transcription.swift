import Foundation

enum Qwen3Transcription {
  private static let languageNames = [
    "ar": "Arabic", "cs": "Czech", "da": "Danish", "de": "German",
    "el": "Greek", "en": "English", "es": "Spanish", "fa": "Persian",
    "fi": "Finnish", "fil": "Filipino", "fr": "French", "hi": "Hindi",
    "hu": "Hungarian", "id": "Indonesian", "it": "Italian", "ja": "Japanese",
    "ko": "Korean", "mk": "Macedonian", "ms": "Malay", "nl": "Dutch",
    "pl": "Polish", "pt": "Portuguese", "ro": "Romanian", "ru": "Russian",
    "sv": "Swedish", "th": "Thai", "tl": "Filipino", "tr": "Turkish",
    "vi": "Vietnamese", "yue": "Cantonese", "zh": "Chinese",
  ]

  static func languageName(_ language: String?) -> String? {
    guard let language = language?.trimmingCharacters(in: .whitespacesAndNewlines) else {
      return nil
    }

    let code = language.lowercased().prefix { $0 != "-" && $0 != "_" }
    return languageNames[String(code)]
      ?? languageNames.values.first { $0.caseInsensitiveCompare(language) == .orderedSame }
  }

  static func trimRepeatedPhrases(_ text: String) -> String {
    let words = text.split(whereSeparator: \.isWhitespace)
    let normalized = words.map { $0.trimmingCharacters(in: .punctuationCharacters).lowercased() }
    var output = ""
    var cursor = text.startIndex
    var start = 0

    while start + 8 <= words.count {
      guard let run = repeatedPhrase(at: start, in: normalized) else {
        start += 1
        continue
      }

      // Keep two occurrences so a genuine emphasis or disfluency can survive.
      let lastKeptWord = start + 2 * run.length - 1
      output += text[cursor..<words[lastKeptWord].endIndex]
      cursor = words[run.end - 1].endIndex
      start = run.end
    }

    return output + text[cursor...]
  }

  private static func repeatedPhrase(at start: Int, in words: [String]) -> (length: Int, end: Int)?
  {
    for length in 1...4 {
      let minimumWords = max(8, 6 * length)
      guard start + minimumWords <= words.count else { break }
      guard !words[start..<(start + length)].contains("") else { continue }

      var end = start + length
      while end < words.count && words[end] == words[start + (end - start) % length] {
        end += 1
      }

      if end - start >= minimumWords {
        // A partial phrase at the end can be the final tokens of a truncated decode.
        let completeEnd = end - (end - start) % length
        return (length, end == words.count ? end : completeEnd)
      }
    }

    return nil
  }
}
