import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import type { Store as TinyBaseStore } from "tinybase/with-schemas";

import { commands as fsSyncCommands } from "@hypr/plugin-fs-sync";
import { commands as transcriptionCommands } from "@hypr/plugin-transcription";
import type { Schemas, SpeakerHintStorage } from "@hypr/store";

import { ensureVoiceMatchedParticipant, readSavedVoiceMatches } from "./roster";

import { buildHumansByEmailIndex } from "~/services/digital-brain/participant-emails";
import type { DigitalBrainSpeakerIdentity } from "~/services/meeting-transcript-upload";
import { getServerUrl } from "~/services/meeting-transcript-upload";
import {
  buildDigitalBrainTranscriptionPayload,
  type DigitalBrainPayloadStore,
} from "~/services/meeting-transcript-upload/payload";
import { id } from "~/shared/utils";

type Store = TinyBaseStore<Schemas>;

type WorkerDeps = {
  store: Store;
  getAuthHeaders: () =>
    | { Authorization: string }
    | null
    | Promise<{ Authorization: string } | null>;
  getCurrentUserEmail: () => string | null | undefined;
};

type VoiceEmbeddingWindow = {
  id: string;
  speaker_id: string;
  start_ms: number;
  end_ms: number;
  channel: number;
  speaker_index?: number | null;
  word_count?: number | null;
};

type VoiceEmbeddingObservation = {
  id: string;
  speaker_id: string;
  embedding: number[];
  embedding_model: string;
  embedding_dim: number;
  start_ms: number;
  end_ms: number;
  duration_ms: number;
  channel: number;
  speaker_index?: number | null;
  word_count?: number | null;
};

type SpeakerMatchResponse = {
  status: "done" | "processing" | "failed";
  retry_after_ms?: number | null;
  assignments?: Array<{
    speaker_id: string;
    action: "auto_label" | "suggest" | "none";
    candidate?: {
      contact_id: string;
      name?: string | null;
      email?: string | null;
      score: number;
      margin?: number | null;
      confidence: string;
      is_participant?: boolean;
    } | null;
    alternates?: Array<{
      contact_id: string;
      name?: string | null;
      email?: string | null;
      score: number;
      margin?: number | null;
      confidence: string;
      is_participant?: boolean;
    }>;
    reason?: string | null;
  }>;
};

type TranscriptWord = {
  id?: unknown;
  text?: unknown;
  start_ms?: unknown;
  end_ms?: unknown;
  channel?: unknown;
};

type StoredSpeakerHint = Omit<SpeakerHintStorage, "type"> & {
  id?: string;
  type?: string;
};

type SpeakerAnchor = {
  transcriptId: string;
  wordId: string;
  hints: StoredSpeakerHint[];
  words: TranscriptWord[];
};

const MIN_WINDOW_MS = 6000;
const MAX_WINDOW_MS = 15000;
const TARGET_WINDOWS_PER_SPEAKER = 5;
const MAX_CANDIDATE_WINDOWS_PER_SPEAKER = 15;
const MATCH_WAIT_BUDGET_MS = 60_000;
const DEFAULT_RETRY_AFTER_MS = 1500;
const SPEAKER_CONFIRMATION_DEBOUNCE_MS = 30_000;

let instance: SpeakerIdentificationService | null = null;

export function initSpeakerIdentificationService(deps: WorkerDeps) {
  instance = new SpeakerIdentificationService(deps);
  return instance;
}

export function getSpeakerIdentificationService() {
  return instance;
}

export class SpeakerIdentificationService {
  private confirmationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private confirmationOptions = new Map<
    string,
    { includeAutoAssignments: boolean }
  >();

  constructor(private deps: WorkerDeps) {}

  dispose() {
    for (const timer of this.confirmationTimers.values()) {
      clearTimeout(timer);
    }
    this.confirmationTimers.clear();
    this.confirmationOptions.clear();
    if (instance === this) {
      instance = null;
    }
  }

  scheduleSpeakerConfirmation(
    sessionId: string | null | undefined,
    options: { includeAutoAssignments?: boolean } = {},
  ) {
    if (!sessionId) {
      return;
    }

    const existing = this.confirmationTimers.get(sessionId);
    if (existing) {
      clearTimeout(existing);
    }

    const previousOptions = this.confirmationOptions.get(sessionId);
    this.confirmationOptions.set(sessionId, {
      includeAutoAssignments:
        !!options.includeAutoAssignments ||
        !!previousOptions?.includeAutoAssignments,
    });

    console.info("[speaker-id] confirmation scheduled", {
      sessionId,
      delayMs: SPEAKER_CONFIRMATION_DEBOUNCE_MS,
    });

    const timer = setTimeout(() => {
      const nextOptions = this.confirmationOptions.get(sessionId) ?? {
        includeAutoAssignments: false,
      };
      this.confirmationTimers.delete(sessionId);
      this.confirmationOptions.delete(sessionId);
      void this.confirmLatestSpeakerAssignments(sessionId, nextOptions);
    }, SPEAKER_CONFIRMATION_DEBOUNCE_MS);
    this.confirmationTimers.set(sessionId, timer);
  }

  async matchAndApplyBeforeEnhance(
    sessionId: string,
    audioPath: string | null,
  ) {
    const serverUrl = getServerUrl();
    const headers = await this.deps.getAuthHeaders();
    if (!serverUrl || !headers || !audioPath) {
      console.info("[speaker-id] match skipped missing prerequisites", {
        sessionId,
        hasServerUrl: !!serverUrl,
        hasHeaders: !!headers,
        hasAudioPath: !!audioPath,
      });
      return null;
    }

    const payload = buildDigitalBrainTranscriptionPayload({
      store: this.deps.store,
      sessionId,
      currentUserEmail: this.deps.getCurrentUserEmail(),
    });
    if (!payload) {
      console.info("[speaker-id] match skipped no payload", { sessionId });
      return null;
    }

    const baseStartedAt = getBaseTranscriptStartedAt(
      this.deps.store,
      sessionId,
    );
    if (baseStartedAt == null) {
      console.info("[speaker-id] match skipped no transcript base time", {
        sessionId,
      });
      return null;
    }

    const windows = buildEmbeddingWindows(
      payload.speaker_identities,
      payload.transcript.segments,
      baseStartedAt,
    );
    if (windows.length === 0) {
      console.info("[speaker-id] match skipped no embedding windows", {
        sessionId,
        speakerCount: payload.speaker_identities.length,
        segmentCount: payload.transcript.segments.length,
        windowStats: summarizeEmbeddingWindowInputs(
          payload.speaker_identities,
          payload.transcript.segments,
        ),
      });
      return null;
    }

    let observations: VoiceEmbeddingObservation[];
    try {
      const result = await transcriptionCommands.extractVoiceEmbeddings(
        audioPath,
        windows,
      );
      if (result.status === "error") {
        console.info("[speaker-id] voice embedding extraction skipped", {
          sessionId,
          error: result.error,
        });
        return null;
      }
      observations = result.data as VoiceEmbeddingObservation[];
    } catch (error) {
      console.info("[speaker-id] voice embedding extraction failed", {
        sessionId,
        error,
      });
      return null;
    }

    const speakerObservations = buildSpeakerObservationPayload(
      observations,
      baseStartedAt,
    );
    if (speakerObservations.length === 0) {
      console.info("[speaker-id] match skipped no speaker observations", {
        sessionId,
        embeddingCount: observations.length,
      });
      return null;
    }

    const match = await postMatchWithRetry(serverUrl, headers, {
      session_id: sessionId,
      participants: payload.participants,
      speaker_observations: speakerObservations,
    });
    if (!match || match.status !== "done") {
      return match;
    }

    this.deps.store.transaction(() => {
      applyAutoAssignments(
        this.deps.store,
        sessionId,
        payload.speaker_identities,
        match.assignments ?? [],
      );
    });
    return match;
  }

  private async confirmLatestSpeakerAssignments(
    sessionId: string,
    options: { includeAutoAssignments: boolean },
  ) {
    const serverUrl = getServerUrl();
    const headers = await this.deps.getAuthHeaders();
    if (!serverUrl || !headers) {
      console.info("[speaker-id] confirmation skipped missing prerequisites", {
        sessionId,
        hasServerUrl: !!serverUrl,
        hasHeaders: !!headers,
      });
      return null;
    }

    const audioPath = await resolveAudioPath(sessionId);
    if (!audioPath) {
      console.info("[speaker-id] confirmation skipped missing audio", {
        sessionId,
      });
      return null;
    }

    const payload = buildDigitalBrainTranscriptionPayload({
      store: this.deps.store,
      sessionId,
      currentUserEmail: this.deps.getCurrentUserEmail(),
    });
    if (!payload) {
      console.info("[speaker-id] confirmation skipped no payload", {
        sessionId,
      });
      return null;
    }

    const confirmedSpeakers = payload.speaker_identities.filter((speaker) =>
      isConfirmableSpeaker(speaker, options),
    );
    if (confirmedSpeakers.length === 0) {
      console.info(
        "[speaker-id] confirmation skipped no confirmable speakers",
        {
          sessionId,
          speakerCount: payload.speaker_identities.length,
          includeAutoAssignments: options.includeAutoAssignments,
        },
      );
      return null;
    }

    const baseStartedAt = getBaseTranscriptStartedAt(
      this.deps.store,
      sessionId,
    );
    if (baseStartedAt == null) {
      console.info(
        "[speaker-id] confirmation skipped no transcript base time",
        {
          sessionId,
        },
      );
      return null;
    }

    const confirmedSpeakerIds = new Set(
      confirmedSpeakers.map((speaker) => speaker.id),
    );
    const windows = buildEmbeddingWindows(
      confirmedSpeakers,
      payload.transcript.segments.filter((segment) =>
        confirmedSpeakerIds.has(segment.speaker_id),
      ),
      baseStartedAt,
    );
    if (windows.length === 0) {
      console.info("[speaker-id] confirmation skipped no embedding windows", {
        sessionId,
        confirmedSpeakerCount: confirmedSpeakers.length,
        windowStats: summarizeEmbeddingWindowInputs(
          confirmedSpeakers,
          payload.transcript.segments.filter((segment) =>
            confirmedSpeakerIds.has(segment.speaker_id),
          ),
        ),
      });
      return null;
    }

    let observations: VoiceEmbeddingObservation[];
    try {
      const result = await transcriptionCommands.extractVoiceEmbeddings(
        audioPath,
        windows,
      );
      if (result.status === "error") {
        console.info("[speaker-id] confirmation extraction skipped", {
          sessionId,
          error: result.error,
        });
        return null;
      }
      observations = result.data as VoiceEmbeddingObservation[];
    } catch (error) {
      console.info("[speaker-id] confirmation extraction failed", {
        sessionId,
        error,
      });
      return null;
    }

    const confirmObservations = buildSpeakerConfirmationPayload(
      confirmedSpeakers,
      observations,
    );
    if (confirmObservations.length === 0) {
      console.info(
        "[speaker-id] confirmation skipped no confirm observations",
        {
          sessionId,
          confirmedSpeakerCount: confirmedSpeakers.length,
          embeddingCount: observations.length,
        },
      );
      return null;
    }

    return postConfirm(serverUrl, headers, {
      session_id: sessionId,
      observations: confirmObservations,
      rejected_matches: [],
    });
  }
}

async function resolveAudioPath(sessionId: string) {
  const result = await fsSyncCommands.audioPath(sessionId);
  return result.status === "ok" && result.data ? result.data : null;
}

function getBaseTranscriptStartedAt(
  store: DigitalBrainPayloadStore,
  sessionId: string,
) {
  let base: number | null = null;
  store.forEachRow("transcripts", (transcriptId) => {
    const transcript = store.getRow("transcripts", transcriptId);
    if (transcript?.session_id !== sessionId) {
      return;
    }
    if (typeof transcript.started_at !== "number") {
      return;
    }
    base =
      base == null
        ? transcript.started_at
        : Math.min(base, transcript.started_at);
  });
  return base;
}

function buildEmbeddingWindows(
  speakerIdentities: DigitalBrainSpeakerIdentity[],
  segments: Array<{
    speaker_id: string;
    started_at: string | null;
    ended_at: string | null;
    text: string;
  }>,
  baseStartedAt: number,
): VoiceEmbeddingWindow[] {
  const speakerById = new Map(
    speakerIdentities.map((speaker) => [speaker.id, speaker]),
  );
  const bySpeaker = new Map<string, VoiceEmbeddingWindow[]>();

  for (const segment of segments) {
    if (!segment.started_at || !segment.ended_at) {
      continue;
    }
    const startedAt = Date.parse(segment.started_at);
    const endedAt = Date.parse(segment.ended_at);
    if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt)) {
      continue;
    }
    const durationMs = endedAt - startedAt;
    if (durationMs < MIN_WINDOW_MS) {
      continue;
    }

    const speaker = speakerById.get(segment.speaker_id);
    const channel = channelNumber(speaker?.speaker.channel);
    const startMs = Math.max(0, Math.round(startedAt - baseStartedAt));
    const endMs = startMs + Math.min(durationMs, MAX_WINDOW_MS);
    const window: VoiceEmbeddingWindow = {
      id: voiceWindowId(
        segment.speaker_id,
        startMs,
        endMs,
        channel,
        speaker?.speaker.speaker_index ?? null,
      ),
      speaker_id: segment.speaker_id,
      start_ms: startMs,
      end_ms: endMs,
      channel,
      speaker_index: speaker?.speaker.speaker_index ?? null,
      word_count: segment.text.trim().split(/\s+/).filter(Boolean).length,
    };
    const existing = bySpeaker.get(segment.speaker_id) ?? [];
    existing.push(window);
    bySpeaker.set(segment.speaker_id, existing);
  }

  return [...bySpeaker.values()].flatMap((speakerWindows) =>
    selectSpreadWindows(speakerWindows, MAX_CANDIDATE_WINDOWS_PER_SPEAKER),
  );
}

function summarizeEmbeddingWindowInputs(
  speakerIdentities: DigitalBrainSpeakerIdentity[],
  segments: Array<{
    speaker_id: string;
    started_at: string | null;
    ended_at: string | null;
    text: string;
  }>,
) {
  const speakerIds = new Set(speakerIdentities.map((speaker) => speaker.id));
  const stats = new Map<
    string,
    {
      segmentCount: number;
      missingTimeCount: number;
      tooShortCount: number;
      eligibleCount: number;
      maxDurationMs: number;
      totalTimedDurationMs: number;
    }
  >();

  for (const speaker of speakerIdentities) {
    stats.set(speaker.id, {
      segmentCount: 0,
      missingTimeCount: 0,
      tooShortCount: 0,
      eligibleCount: 0,
      maxDurationMs: 0,
      totalTimedDurationMs: 0,
    });
  }

  for (const segment of segments) {
    if (!speakerIds.has(segment.speaker_id)) {
      continue;
    }
    const stat = stats.get(segment.speaker_id);
    if (!stat) {
      continue;
    }
    stat.segmentCount += 1;
    if (!segment.started_at || !segment.ended_at) {
      stat.missingTimeCount += 1;
      continue;
    }
    const startedAt = Date.parse(segment.started_at);
    const endedAt = Date.parse(segment.ended_at);
    if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt)) {
      stat.missingTimeCount += 1;
      continue;
    }
    const durationMs = Math.max(0, endedAt - startedAt);
    stat.maxDurationMs = Math.max(stat.maxDurationMs, durationMs);
    stat.totalTimedDurationMs += durationMs;
    if (durationMs < MIN_WINDOW_MS) {
      stat.tooShortCount += 1;
    } else {
      stat.eligibleCount += 1;
    }
  }

  return [...stats.entries()].map(([speakerId, stat]) => ({
    speakerId,
    ...stat,
    minWindowMs: MIN_WINDOW_MS,
    maxWindowMs: MAX_WINDOW_MS,
  }));
}

function voiceWindowId(
  speakerId: string,
  startMs: number,
  endMs: number,
  channel: number,
  speakerIndex: number | null,
) {
  return [
    "voice-window",
    speakerId,
    channel,
    speakerIndex ?? "none",
    startMs,
    endMs,
  ].join(":");
}

function selectSpreadWindows<T>(windows: T[], targetCount: number) {
  if (windows.length <= targetCount) {
    return windows;
  }
  const selected: T[] = [];
  const step = (windows.length - 1) / (targetCount - 1);
  for (let index = 0; index < targetCount; index++) {
    selected.push(windows[Math.round(index * step)]);
  }
  return selected;
}

function buildSpeakerObservationPayload(
  observations: VoiceEmbeddingObservation[],
  baseStartedAt: number,
) {
  const bySpeaker = new Map<string, VoiceEmbeddingObservation[]>();
  for (const observation of observations) {
    const existing = bySpeaker.get(observation.speaker_id) ?? [];
    existing.push(observation);
    bySpeaker.set(observation.speaker_id, existing);
  }

  return [...bySpeaker.entries()].map(([speakerId, candidates]) => {
    const speakerObservations = selectSpreadWindows(
      candidates,
      TARGET_WINDOWS_PER_SPEAKER,
    );
    const first = speakerObservations[0];
    return {
      speaker_id: speakerId,
      embeddings: speakerObservations.map(
        (observation) => observation.embedding,
      ),
      embedding_model: first.embedding_model,
      embedding_dim: first.embedding_dim,
      windows: speakerObservations.map((observation) => ({
        id: observation.id,
        started_at: new Date(
          baseStartedAt + observation.start_ms,
        ).toISOString(),
        ended_at: new Date(baseStartedAt + observation.end_ms).toISOString(),
        duration_ms: observation.duration_ms,
        channel: channelName(observation.channel),
        speaker_index: observation.speaker_index ?? null,
        word_count: observation.word_count ?? null,
      })),
      context: {
        channel: channelName(first.channel),
        speaker_index: first.speaker_index ?? null,
      },
    };
  });
}

function buildSpeakerConfirmationPayload(
  speakers: DigitalBrainSpeakerIdentity[],
  observations: VoiceEmbeddingObservation[],
) {
  const speakerById = new Map(speakers.map((speaker) => [speaker.id, speaker]));
  const bySpeaker = new Map<string, VoiceEmbeddingObservation[]>();
  for (const observation of observations) {
    if (!speakerById.has(observation.speaker_id)) {
      continue;
    }
    const existing = bySpeaker.get(observation.speaker_id) ?? [];
    existing.push(observation);
    bySpeaker.set(observation.speaker_id, existing);
  }

  return [...bySpeaker.entries()].flatMap(([speakerId, candidates]) => {
    const speakerObservations = selectSpreadWindows(
      candidates,
      TARGET_WINDOWS_PER_SPEAKER,
    );
    const speaker = speakerById.get(speakerId);
    const first = speakerObservations[0];
    if (!speaker || !first) {
      return [];
    }
    const email = speaker.identity.email?.trim() || null;
    const name = speaker.identity.name?.trim() || null;
    const contactId = speaker.identity.contact_id?.trim() || null;
    if (!contactId && !email && !name) {
      return [];
    }
    return [
      {
        speaker_id: speakerId,
        contact_id: contactId,
        email,
        name,
        embeddings: speakerObservations.map(
          (observation) => observation.embedding,
        ),
        embedding_model: first.embedding_model,
        embedding_dim: first.embedding_dim,
        windows: speakerObservations.map((observation) => ({
          id: observation.id,
          duration_ms: observation.duration_ms,
          channel: channelName(observation.channel),
          speaker_index: observation.speaker_index ?? null,
          word_count: observation.word_count ?? null,
        })),
        source:
          speaker.source === "voice_auto_assignment"
            ? "accepted_voice_match"
            : "confirmed_assignment",
      },
    ];
  });
}

function isConfirmableSpeaker(
  speaker: DigitalBrainSpeakerIdentity,
  options: { includeAutoAssignments: boolean },
) {
  if (speaker.identity.kind === "unknown") {
    return false;
  }
  if (speaker.source === "user_assignment") {
    return true;
  }
  return (
    options.includeAutoAssignments && speaker.source === "voice_auto_assignment"
  );
}

async function postMatchWithRetry(
  serverUrl: string,
  headers: { Authorization: string },
  body: unknown,
) {
  const request = summarizeMatchRequest(body);
  console.info("[speaker-id] backend match request", request);
  const startedAt = Date.now();
  let attempt = 0;
  while (Date.now() - startedAt <= MATCH_WAIT_BUDGET_MS) {
    attempt += 1;
    const response = await tauriFetch(
      `${serverUrl}/api/orchestrator/meetings/speakers/match`,
      {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      },
    );
    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      console.info("[speaker-id] backend match failed", {
        status: response.status,
        attempt,
        errorText: truncateLog(errorText),
        request,
      });
      return null;
    }
    const result = (await response.json()) as SpeakerMatchResponse;
    console.info("[speaker-id] backend match response", {
      request,
      attempt,
      status: result.status,
      retryAfterMs: result.retry_after_ms ?? null,
      assignments: summarizeMatchAssignments(result.assignments ?? []),
    });
    if (result.status !== "processing") {
      return result;
    }
    const retryAfter = Math.max(
      250,
      result.retry_after_ms ?? DEFAULT_RETRY_AFTER_MS,
    );
    await new Promise((resolve) => setTimeout(resolve, retryAfter));
  }
  return { status: "processing" } satisfies SpeakerMatchResponse;
}

function summarizeMatchRequest(body: unknown) {
  if (!isRecord(body)) {
    return { payloadType: typeof body };
  }
  const observations = Array.isArray(body.speaker_observations)
    ? body.speaker_observations
    : [];
  const participants = Array.isArray(body.participants)
    ? body.participants
    : [];
  return {
    sessionId: stringOrNull(body.session_id),
    participantCount: participants.length,
    speakerObservationCount: observations.length,
    observations: observations.map((observation) => {
      if (!isRecord(observation)) {
        return { payloadType: typeof observation };
      }
      const windows = Array.isArray(observation.windows)
        ? observation.windows
        : [];
      return {
        speakerId: stringOrNull(observation.speaker_id),
        embeddingCount: Array.isArray(observation.embeddings)
          ? observation.embeddings.length
          : 0,
        windowCount: windows.length,
        context: isRecord(observation.context)
          ? {
              channel: stringOrNull(observation.context.channel),
              speakerIndex:
                typeof observation.context.speaker_index === "number"
                  ? observation.context.speaker_index
                  : null,
            }
          : null,
      };
    }),
  };
}

function summarizeMatchAssignments(
  assignments: NonNullable<SpeakerMatchResponse["assignments"]>,
) {
  return assignments.map((assignment) => ({
    speakerId: assignment.speaker_id,
    action: assignment.action,
    reason: assignment.reason ?? null,
    candidate: assignment.candidate
      ? {
          contactId: assignment.candidate.contact_id,
          name: assignment.candidate.name ?? null,
          email: assignment.candidate.email ?? null,
          score: assignment.candidate.score,
          margin: assignment.candidate.margin ?? null,
          confidence: assignment.candidate.confidence,
          isParticipant: assignment.candidate.is_participant ?? null,
        }
      : null,
  }));
}

async function postConfirm(
  serverUrl: string,
  headers: { Authorization: string },
  body: unknown,
) {
  const request = summarizeConfirmRequest(body);
  console.info("[speaker-id] backend confirm request", request);
  try {
    const response = await tauriFetch(
      `${serverUrl}/api/orchestrator/meetings/speakers/confirm`,
      {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      },
    );
    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      console.info("[speaker-id] backend confirm failed", {
        status: response.status,
        errorText: truncateLog(errorText),
        request,
      });
      return null;
    }
    return response.json().catch(() => null);
  } catch (error) {
    console.info("[speaker-id] backend confirm request failed", {
      error: serializeLogError(error),
      request,
    });
    return null;
  }
}

function summarizeConfirmRequest(body: unknown) {
  if (!isRecord(body)) {
    return { payloadType: typeof body };
  }
  const observations = Array.isArray(body.observations)
    ? body.observations
    : [];
  const rejectedMatches = Array.isArray(body.rejected_matches)
    ? body.rejected_matches
    : [];
  return {
    sessionId: stringOrNull(body.session_id),
    observationCount: observations.length,
    rejectedMatchCount: rejectedMatches.length,
    observations: observations.map((observation) => {
      if (!isRecord(observation)) {
        return { payloadType: typeof observation };
      }
      return {
        speakerId: stringOrNull(observation.speaker_id),
        hasContactId: Boolean(stringOrNull(observation.contact_id)),
        hasEmail: Boolean(stringOrNull(observation.email)),
        hasName: Boolean(stringOrNull(observation.name)),
        embeddingCount: Array.isArray(observation.embeddings)
          ? observation.embeddings.length
          : 0,
        windowCount: Array.isArray(observation.windows)
          ? observation.windows.length
          : 0,
        embeddingModel: stringOrNull(observation.embedding_model),
        embeddingDim:
          typeof observation.embedding_dim === "number"
            ? observation.embedding_dim
            : null,
        source: stringOrNull(observation.source),
      };
    }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function stringOrNull(value: unknown) {
  return typeof value === "string" && value.trim() ? value : null;
}

function serializeLogError(error: unknown) {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack ? truncateLog(error.stack, 1000) : undefined,
    };
  }
  return String(error);
}

function applyAutoAssignments(
  store: Store,
  sessionId: string,
  speakerIdentities: DigitalBrainSpeakerIdentity[],
  assignments: NonNullable<SpeakerMatchResponse["assignments"]>,
) {
  if (
    !assignments.some(
      ({ action, candidate }) => action === "auto_label" && candidate,
    )
  ) {
    return;
  }
  const speakerById = new Map(
    speakerIdentities.map((speaker) => [speaker.id, speaker]),
  );
  const humansByEmail = buildHumansByEmailIndex(store);
  const humansByContactId = new Map<string, string>();
  for (const transcriptId of store.getRowIds("transcripts")) {
    if (
      store.getCell("transcripts", transcriptId, "session_id") !== sessionId
    ) {
      continue;
    }
    for (const { humanId, contactId } of readSavedVoiceMatches(
      store,
      transcriptId,
    )) {
      if (contactId) {
        humansByContactId.set(contactId, humanId);
      }
    }
  }

  for (const assignment of assignments) {
    if (assignment.action !== "auto_label" || !assignment.candidate) {
      console.info("[speaker-id] auto assignment skipped", {
        sessionId,
        speakerId: assignment.speaker_id,
        action: assignment.action,
        hasCandidate: !!assignment.candidate,
        reason: assignment.reason ?? null,
      });
      continue;
    }
    const speaker = speakerById.get(assignment.speaker_id);
    if (!speaker) {
      console.info("[speaker-id] auto assignment skipped unknown speaker", {
        sessionId,
        speakerId: assignment.speaker_id,
      });
      continue;
    }
    const candidate = assignment.candidate;
    applyVoiceAutoAssignmentHint(
      store,
      sessionId,
      speaker,
      candidate.contact_id,
      () => {
        const email = candidate.email?.trim().toLowerCase();
        const contactId = candidate.contact_id.trim();
        const humanId =
          (email && humansByEmail.get(email)) ||
          humansByContactId.get(contactId) ||
          createHuman(store, candidate);
        if (email) {
          humansByEmail.set(email, humanId);
        }
        if (contactId) {
          humansByContactId.set(contactId, humanId);
        }
        return humanId;
      },
    );
  }
}

function truncateLog(value: string, max = 500) {
  return value.length > max ? `${value.slice(0, max)}...` : value;
}

function createHuman(
  store: Store,
  candidate: NonNullable<
    NonNullable<SpeakerMatchResponse["assignments"]>[number]["candidate"]
  >,
) {
  const humanId = id();
  store.setRow("humans", humanId, {
    user_id: store.getValue("user_id") ?? "",
    name: candidate.name || candidate.email || candidate.contact_id,
    email: candidate.email ?? "",
    org_id: "",
    job_title: "",
    linkedin_username: "",
    memo: "",
    pinned: false,
  });
  return humanId;
}

function applyVoiceAutoAssignmentHint(
  store: Store,
  sessionId: string,
  speaker: DigitalBrainSpeakerIdentity,
  contactId: string,
  resolveHumanId: () => string,
) {
  const anchor = findAnchorWord(store, sessionId, speaker);
  if (!anchor) {
    console.info("[speaker-id] voice auto assignment skipped no anchor", {
      sessionId,
      speakerId: speaker.id,
      contactId,
      channel: speaker.speaker.channel,
      speakerIndex: speaker.speaker.speaker_index ?? null,
    });
    return;
  }
  const { transcriptId, wordId, hints, words } = anchor;
  const nextScope = {
    channel: channelNumber(speaker.speaker.channel),
    speakerIndex: speaker.speaker.speaker_index ?? null,
  };
  if (hasConflictingUserAssignment(hints, words, nextScope)) {
    console.info("[speaker-id] voice auto assignment skipped user conflict", {
      sessionId,
      transcriptId,
      wordId,
      speakerId: speaker.id,
      contactId,
      channel: nextScope.channel,
      speakerIndex: nextScope.speakerIndex,
    });
    return;
  }

  const humanId = resolveHumanId();
  if (!ensureVoiceMatchedParticipant(store, sessionId, humanId)) {
    return;
  }

  const nextHints = hints.filter((hint) => {
    if (hint.type !== "voice_auto_assignment") {
      return true;
    }
    const scope = assignmentScopeForHint(hints, words, hint);
    return !scope || !scopesConflict(scope, nextScope);
  });
  nextHints.push({
    id: `${wordId}:voice_auto_assignment`,
    word_id: wordId,
    type: "voice_auto_assignment",
    value: JSON.stringify({
      human_id: humanId,
      contact_id: contactId?.trim() || undefined,
      channel: nextScope.channel,
      speaker_index: nextScope.speakerIndex,
    }),
  });
  store.setCell(
    "transcripts",
    transcriptId,
    "speaker_hints",
    JSON.stringify(nextHints),
  );
  console.info("[speaker-id] voice auto assignment applied", {
    sessionId,
    transcriptId,
    wordId,
    speakerId: speaker.id,
    humanId,
    contactId,
    channel: nextScope.channel,
    speakerIndex: nextScope.speakerIndex,
  });
}

function findAnchorWord(
  store: DigitalBrainPayloadStore,
  sessionId: string,
  speaker: DigitalBrainSpeakerIdentity,
): SpeakerAnchor | null {
  const channel = channelNumber(speaker.speaker.channel);
  const speakerIndex = speaker.speaker.speaker_index ?? null;
  let found: SpeakerAnchor | null = null;
  store.forEachRow("transcripts", (transcriptId) => {
    if (found) {
      return;
    }
    const transcript = store.getRow("transcripts", transcriptId);
    if (transcript?.session_id !== sessionId) {
      return;
    }
    const words = parseJsonArray<TranscriptWord>(transcript.words);
    const hints = parseJsonArray<StoredSpeakerHint>(transcript.speaker_hints);
    for (const word of words) {
      const wordId = typeof word.id === "string" ? word.id : null;
      if (!wordId || numberOrNull(word.channel) !== channel) {
        continue;
      }
      if (
        speakerIndex != null &&
        providerSpeakerIndexForWord(hints, wordId) !== speakerIndex
      ) {
        continue;
      }
      found = { transcriptId, wordId, hints, words };
      return;
    }
  });
  return found;
}

function hasConflictingUserAssignment(
  hints: StoredSpeakerHint[],
  words: TranscriptWord[],
  scope: { channel: number; speakerIndex: number | null },
) {
  return hints.some((hint) => {
    if (hint.type !== "user_speaker_assignment") {
      return false;
    }
    const hintScope = assignmentScopeForHint(hints, words, hint);
    return !!hintScope && scopesConflict(hintScope, scope);
  });
}

function assignmentScopeForHint(
  hints: StoredSpeakerHint[],
  words: TranscriptWord[],
  hint: StoredSpeakerHint,
) {
  const value = parseHintValue(hint.value);
  if (value && typeof value === "object") {
    const channel = numberOrNull((value as { channel?: unknown }).channel);
    const speakerIndex = numberOrNull(
      (value as { speaker_index?: unknown }).speaker_index,
    );
    if (channel != null) {
      return { channel, speakerIndex };
    }
  }
  const wordId = typeof hint.word_id === "string" ? hint.word_id : null;
  const word = wordId
    ? words.find((candidate) => candidate.id === wordId)
    : null;
  const channel = numberOrNull(word?.channel);
  if (channel == null || !wordId) {
    return null;
  }
  return { channel, speakerIndex: providerSpeakerIndexForWord(hints, wordId) };
}

function scopesConflict(
  left: { channel: number; speakerIndex: number | null },
  right: { channel: number; speakerIndex: number | null },
) {
  return (
    left.channel === right.channel &&
    (left.speakerIndex == null ||
      right.speakerIndex == null ||
      left.speakerIndex === right.speakerIndex)
  );
}

function providerSpeakerIndexForWord(
  hints: StoredSpeakerHint[],
  wordId: string,
) {
  const hint = hints.find(
    (candidate) =>
      candidate.type === "provider_speaker_index" &&
      candidate.word_id === wordId,
  );
  const value = parseHintValue(hint?.value);
  return value && typeof value === "object"
    ? numberOrNull((value as { speaker_index?: unknown }).speaker_index)
    : null;
}

function parseJsonArray<T>(value: unknown): T[] {
  if (typeof value !== "string" || !value) {
    return [];
  }
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseHintValue(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function numberOrNull(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function channelNumber(channel: string | undefined) {
  if (channel === "remote_party") return 1;
  if (channel === "mixed_capture") return 2;
  return 0;
}

function channelName(channel: number) {
  if (channel === 1) return "remote_party";
  if (channel === 2) return "mixed_capture";
  return "direct_mic";
}
