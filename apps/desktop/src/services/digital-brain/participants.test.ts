import { createMergeableStore } from "tinybase/with-schemas";
import { expect, it, vi } from "vitest";

import { SCHEMA } from "@hypr/store";

import { buildHumansByEmailIndex } from "./participant-emails";
import { enrichSessionParticipantsFromDigitalBrain } from "./participants";

import {
  collectSessionParticipantHumanIds,
  getExpectedRemoteSpeakerCount,
} from "~/stt/diarization";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: request }));
vi.mock("~/services/meeting-transcript-upload/queue", () => ({
  getServerUrl: () => "https://example.test",
}));

it("counts each resolved contact once across manual and calendar aliases, excluding self from remote candidates", async () => {
  const store = createMergeableStore()
    .setTablesSchema(SCHEMA.table)
    .setValuesSchema(SCHEMA.value);
  store.setValue("user_id", "self");
  const rows = [
    ["me-work", "manual"],
    ["me-home", "auto"],
    ["remote-work", "auto"],
    ["remote-home", "manual"],
  ];
  for (const [human, source] of rows) {
    store.setRow("humans", human, { email: human + "@example.test" });
    store.setRow("mapping_session_participant", human, {
      session_id: "meeting",
      human_id: human,
      source,
    });
  }
  request.mockResolvedValue(
    Response.json({
      participants: [
        {
          contact_id: "me",
          emails: ["me-work@example.test", "me-home@example.test"],
          is_current_user: true,
        },
        {
          contact_id: "remote",
          emails: ["remote-work@example.test", "remote-home@example.test"],
        },
      ],
    }),
  );
  await enrichSessionParticipantsFromDigitalBrain({
    store,
    sessionId: "meeting",
    authHeaders: { Authorization: "Bearer test" },
  });
  expect(collectSessionParticipantHumanIds(store, "meeting").sort()).toEqual([
    "remote-home",
    "self",
  ]);
  const index = buildHumansByEmailIndex(store);
  expect(index.get("remote-work@example.test")).toBe("remote-home");
  expect(index.get("me-home@example.test")).toBe("self");
  expect(getExpectedRemoteSpeakerCount(store, "meeting")).toBe(1);
});
