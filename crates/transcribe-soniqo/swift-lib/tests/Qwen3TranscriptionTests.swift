import XCTest

@testable import swift_lib

final class Qwen3TranscriptionTests: XCTestCase {
  func testLanguagePromptUsesCanonicalNames() {
    XCTAssertEqual(Qwen3Transcription.languageName("pt-PT"), "Portuguese")
    XCTAssertEqual(Qwen3Transcription.languageName("pt-BR"), "Portuguese")
    XCTAssertEqual(Qwen3Transcription.languageName("EN_us"), "English")
    XCTAssertEqual(Qwen3Transcription.languageName("japanese"), "Japanese")
    XCTAssertNil(Qwen3Transcription.languageName("uk"))
    XCTAssertNil(Qwen3Transcription.languageName(nil))
  }

  func testTrimsRunawayFillerAfterPortugueseSpeech() {
    XCTAssertEqual(
      Qwen3Transcription.trimRepeatedPhrases(
        "A gente tem conseguido isso, sabe? You know, you know, you know, you know, you know, you know, you"
      ),
      "A gente tem conseguido isso, sabe? You know, you know,")
  }

  func testKeepsSpeechAfterLongRepeats() {
    XCTAssertEqual(
      Qwen3Transcription.trimRepeatedPhrases(
        "Sim, sim, sim, sim, sim, sim, sim, sim, depois podemos falar."),
      "Sim, sim, depois podemos falar.")
  }

  func testPreservesShortRepetitionAndCodeSwitching() {
    let text = "Sim, sim, sim.  I know, I know.\nFalamos amanhã."
    XCTAssertEqual(Qwen3Transcription.trimRepeatedPhrases(text), text)
  }
}
