import type { Store as TinyBaseStore } from "tinybase/with-schemas";

import type { Schemas } from "@hypr/store";

import { id } from "~/shared/utils";
import {
  parseSpeakerAssignmentValue,
  parseTranscriptHints,
  parseTranscriptWords,
} from "~/stt/utils";

type Store = TinyBaseStore<Schemas>;

export function ensureVoiceMatchedParticipant(
  store: Store,
  sessionId: string,
  humanId: string,
): boolean {
  let included = false;
  let excluded = false;
  for (const mappingId of store.getRowIds("mapping_session_participant")) {
    const mapping = store.getRow("mapping_session_participant", mappingId);
    if (mapping.session_id === sessionId && mapping.human_id === humanId) {
      if (mapping.source === "excluded") {
        excluded = true;
      } else {
        included = true;
      }
    }
  }

  if (included || excluded) {
    return included;
  }

  store.setRow("mapping_session_participant", id(), {
    user_id: store.getValue("user_id") ?? "",
    session_id: sessionId,
    human_id: humanId,
    source: "voice_match",
  });
  return true;
}

export function readSavedVoiceMatches(store: Store, transcriptId: string) {
  const hints = store.getCell("transcripts", transcriptId, "speaker_hints");
  if (!hints?.includes('"voice_auto_assignment"')) {
    return [];
  }

  const assignments = parseTranscriptHints(store, transcriptId);
  const words = parseTranscriptWords(store, transcriptId);
  if (!Array.isArray(assignments) || !Array.isArray(words)) {
    return [];
  }

  const wordIds = new Set(words.map((word) => word?.id));
  return assignments.flatMap((hint) => {
    if (hint?.type !== "voice_auto_assignment") {
      return [];
    }
    const value = parseSpeakerAssignmentValue(hint);
    if (
      hint.word_id &&
      wordIds.has(hint.word_id) &&
      value?.humanId &&
      store.hasRow("humans", value.humanId)
    ) {
      return [{ humanId: value.humanId, contactId: value.contactId }];
    }
    return [];
  });
}

export function restoreVoiceMatchedParticipants(store: Store) {
  for (const transcriptId of store.getRowIds("transcripts")) {
    const sessionId = store.getCell("transcripts", transcriptId, "session_id");
    if (!sessionId || !store.hasRow("sessions", sessionId)) {
      continue;
    }
    for (const { humanId } of readSavedVoiceMatches(store, transcriptId)) {
      ensureVoiceMatchedParticipant(store, sessionId, humanId);
    }
  }
}
