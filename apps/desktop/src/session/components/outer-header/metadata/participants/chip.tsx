import { X } from "lucide-react";
import { useCallback } from "react";

import { Badge } from "@hypr/ui/components/ui/badge";
import { Button } from "@hypr/ui/components/ui/button";

import * as main from "~/store/tinybase/store/main";
import { useTabs } from "~/store/zustand/tabs/index";
import {
  parseSpeakerAssignmentValue,
  parseTranscriptHints,
  updateTranscriptHints,
} from "~/stt/utils";

export function ParticipantChip({ mappingId }: { mappingId: string }) {
  const details = useParticipantDetails(mappingId);

  const assignedHumanId = details?.humanId;
  const source = details?.source;

  const removeParticipant = useRemoveParticipant();

  const handleClick = useCallback(() => {
    if (assignedHumanId) {
      useTabs.getState().openNew({
        type: "contacts",
        state: { selected: { type: "person", id: assignedHumanId } },
      });
    }
  }, [assignedHumanId]);

  if (!details || source === "excluded") {
    return null;
  }

  const { humanName } = details;

  return (
    <Badge
      variant="secondary"
      className="bg-muted hover:bg-muted/80 flex cursor-pointer items-center gap-1 px-2 py-0.5 text-xs"
      onClick={handleClick}
    >
      {humanName || "Unknown"}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="ml-0.5 h-3 w-3 p-0 hover:bg-transparent"
        onClick={(e) => {
          e.stopPropagation();
          removeParticipant(mappingId);
        }}
      >
        <X className="h-2.5 w-2.5" />
      </Button>
    </Badge>
  );
}

function useParticipantDetails(mappingId: string) {
  const result = main.UI.useResultRow(
    main.QUERIES.sessionParticipantsWithDetails,
    mappingId,
    main.STORE_ID,
  );
  const source = main.UI.useCell(
    "mapping_session_participant",
    mappingId,
    "source",
    main.STORE_ID,
  );

  if (!result) {
    return null;
  }

  return {
    mappingId,
    humanId: result.human_id as string,
    humanName: (result.human_name as string) || "",
    humanEmail: (result.human_email as string | undefined) || undefined,
    humanJobTitle: (result.human_job_title as string | undefined) || undefined,
    humanLinkedinUsername:
      (result.human_linkedin_username as string | undefined) || undefined,
    orgId: (result.org_id as string | undefined) || undefined,
    orgName: result.org_name as string | undefined,
    source: source as string | undefined,
  };
}

export function useRemoveParticipant() {
  const store = main.UI.useStore(main.STORE_ID);
  const indexes = main.UI.useIndexes(main.STORE_ID);

  return useCallback(
    (mappingId: string) => {
      if (!store) {
        return;
      }

      const {
        human_id: humanId,
        session_id: sessionId,
        source,
      } = store.getRow("mapping_session_participant", mappingId);

      store.transaction(() => {
        if (humanId && sessionId && indexes) {
          for (const transcriptId of indexes.getSliceRowIds(
            main.INDEXES.transcriptBySession,
            sessionId,
          )) {
            const hints = parseTranscriptHints(store, transcriptId);
            const filteredHints = hints.filter(
              (hint) =>
                (hint.type !== "user_speaker_assignment" &&
                  hint.type !== "voice_auto_assignment") ||
                parseSpeakerAssignmentValue(hint)?.humanId !== humanId,
            );
            if (filteredHints.length !== hints.length) {
              updateTranscriptHints(store, transcriptId, filteredHints);
            }
          }
        }

        if (source === "auto") {
          store.setPartialRow("mapping_session_participant", mappingId, {
            source: "excluded",
          });
        } else {
          store.delRow("mapping_session_participant", mappingId);
        }
      });
    },
    [store, indexes],
  );
}
