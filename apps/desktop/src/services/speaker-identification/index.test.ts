import { createMergeableStore } from "tinybase/with-schemas";
import { expect, it, vi } from "vitest";

import { SCHEMA } from "@hypr/store";

import { SpeakerIdentificationService } from "./index";
import { restoreVoiceMatchedParticipants } from "./roster";

import { getProviderSpeakerStats } from "~/stt/diarization";
import { parseTranscriptHints } from "~/stt/utils";

const { fetch, extractVoiceEmbeddings } = vi.hoisted(() => ({
  fetch: vi.fn(),
  extractVoiceEmbeddings: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-http", () => ({ fetch }));
vi.mock("@hypr/plugin-fs-sync", () => ({ commands: {} }));
vi.mock("@hypr/plugin-transcription", () => ({
  commands: { extractVoiceEmbeddings },
}));
vi.mock("~/services/meeting-transcript-upload", () => ({
  getServerUrl: () => "https://example.test",
}));

function createMeeting(speakerCount: number) {
  const store = createMergeableStore()
    .setTablesSchema(SCHEMA.table)
    .setValuesSchema(SCHEMA.value);
  store.setValue("user_id", "self");
  store.setRow("sessions", "meeting", { title: "Call" });
  const words = Array.from({ length: speakerCount }, (_, index) => ({
    id: `word-${index}`,
    text: `Speaker ${index}`,
    start_ms: index * 8000,
    end_ms: index * 8000 + 7000,
    channel: 1,
  }));
  store.setRow("transcripts", "transcript", {
    session_id: "meeting",
    started_at: 1_000_000,
    words: JSON.stringify(words),
    speaker_hints: JSON.stringify(
      words.map((word, index) => ({
        word_id: word.id,
        type: "provider_speaker_index",
        value: { channel: 1, speaker_index: index },
      })),
    ),
  });
  return store;
}

it("adds each accepted speaker to the roster and reuses contacts on retry", async () => {
  const store = createMeeting(6);
  store.setRow("humans", "alice", {
    name: "Alice",
    email: "alice@example.test",
    resolved_emails: "alice-alias@example.test",
  });
  store.setRow("mapping_session_participant", "alice-manual", {
    session_id: "meeting",
    human_id: "alice",
    source: "manual",
  });
  store.setRow("humans", "excluded", {
    email: "excluded@example.test",
  });
  store.setRow("mapping_session_participant", "excluded-row", {
    session_id: "meeting",
    human_id: "excluded",
    source: "excluded",
  });
  extractVoiceEmbeddings.mockImplementation(async (_, windows) => ({
    status: "ok",
    data: windows.map((window: { start_ms: number; end_ms: number }) => ({
      ...window,
      embedding: [1],
      embedding_model: "test",
      embedding_dim: 1,
      duration_ms: window.end_ms - window.start_ms,
    })),
  }));
  fetch.mockImplementation(async () =>
    Response.json({
      status: "done",
      assignments: [
        { contact_id: "alice", email: "alice-alias@example.test" },
        { contact_id: "bob", name: "Bob" },
        { contact_id: "carol", name: "Carol", email: "carol@example.test" },
        { contact_id: "bob", name: "Bob" },
        { contact_id: "suggested", name: "Suggested" },
        { contact_id: "excluded", email: "excluded@example.test" },
      ].map((candidate, index) => ({
        speaker_id: `speaker_${index + 1}`,
        action: index === 4 ? "suggest" : "auto_label",
        candidate,
      })),
    }),
  );
  const service = new SpeakerIdentificationService({
    store,
    getAuthHeaders: () => ({ Authorization: "Bearer test" }),
    getCurrentUserEmail: () => null,
  });

  await service.matchAndApplyBeforeEnhance("meeting", "/mock-audio");

  const roster = store.getTable("mapping_session_participant");
  const assigned = getProviderSpeakerStats(store, "transcript", 1).map(
    (speaker) => speaker.assignedHumanId,
  );
  expect(assigned).toEqual([
    "alice",
    expect.any(String),
    expect.any(String),
    assigned[1],
    undefined,
    undefined,
  ]);
  expect(Object.values(roster)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ human_id: "alice", source: "manual" }),
      expect.objectContaining({ human_id: assigned[1], source: "voice_match" }),
      expect.objectContaining({ human_id: assigned[2], source: "voice_match" }),
      expect.objectContaining({ human_id: "excluded", source: "excluded" }),
    ]),
  );
  expect(Object.keys(roster)).toHaveLength(4);

  await service.matchAndApplyBeforeEnhance("meeting", "/mock-audio");

  expect(store.getTable("mapping_session_participant")).toEqual(roster);
  expect(store.getRowIds("humans")).toHaveLength(4);
});

it("restores roster entries for saved voice matches with live anchors", () => {
  const store = createMeeting(2);
  store.setRow("humans", "bob", { name: "Bob" });
  store.setRow("humans", "carol", { name: "Carol" });
  store.setCell(
    "transcripts",
    "transcript",
    "speaker_hints",
    JSON.stringify([
      ...parseTranscriptHints(store, "transcript"),
      {
        word_id: "word-0",
        type: "voice_auto_assignment",
        value: { human_id: "bob" },
      },
      {
        word_id: "missing-word",
        type: "voice_auto_assignment",
        value: { human_id: "carol" },
      },
    ]),
  );

  restoreVoiceMatchedParticipants(store);
  restoreVoiceMatchedParticipants(store);

  expect(Object.values(store.getTable("mapping_session_participant"))).toEqual([
    {
      human_id: "bob",
      session_id: "meeting",
      source: "voice_match",
      user_id: "self",
    },
  ]);
});
