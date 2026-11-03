import type { Queries } from "tinybase/with-schemas";

import type { CalendarProviderType } from "@hypr/plugin-calendar";

import { createCtx, getProviderConnections, syncCalendars } from "./ctx";
import {
  CalendarFetchError,
  fetchExistingEvents,
  fetchIncomingEvents,
} from "./fetch";
import {
  executeForEventsSync,
  executeForParticipantsSync,
  syncEvents,
  syncSessionEmbeddedEvents,
  syncSessionParticipants,
} from "./process";

import type { Schemas, Store } from "~/store/tinybase/store/main";

export const CALENDAR_SYNC_TASK_ID = "calendarSync";

const lastSuccess = new Map<string, string>();
let activeRun: Promise<void> | undefined;

export function syncCalendarEvents(
  store: Store,
  queries: Queries<Schemas>,
): Promise<void> {
  activeRun ??= run(store, queries).finally(() => {
    activeRun = undefined;
  });
  return activeRun;
}

async function run(store: Store, queries: Queries<Schemas>) {
  if (!store.getValue("user_id")) {
    console.debug("[calendar-sync] waiting for user store");
    return;
  }
  const runId = crypto.randomUUID();
  const providerConnections = await getProviderConnections();
  console.info("[calendar-sync] discovered connections", {
    runId,
    providers: providerConnections.map(({ provider, connection_ids }) => ({
      provider,
      count: connection_ids.length,
    })),
  });
  const failures = await syncCalendars(store, providerConnections);
  let failedCount = 0;
  for (const { provider, connection_ids } of providerConnections) {
    for (const connectionId of connection_ids) {
      const key = `${provider}:${connectionId}`;
      const started = Date.now();
      const stage = failures.has(key) ? "calendar-list" : "events";
      try {
        if (failures.has(key)) throw failures.get(key);
        const counts = await runForConnection(
          store,
          queries,
          provider,
          connectionId,
        );
        if (!counts) continue;
        lastSuccess.set(key, new Date().toISOString());
        console.info("[calendar-sync] connection synced", {
          runId,
          provider,
          connectionId,
          elapsedMs: Date.now() - started,
          lastSuccess: lastSuccess.get(key),
          ...counts,
        });
      } catch (error) {
        failedCount++;
        console.warn("[calendar-sync] connection failed", {
          runId,
          provider,
          connectionId,
          stage,
          elapsedMs: Date.now() - started,
          lastSuccess: lastSuccess.get(key) ?? null,
          reason:
            error instanceof CalendarFetchError ? error.cause : String(error),
        });
      }
    }
  }
  if (failedCount)
    throw new Error(`${failedCount} calendar connection(s) failed`);
}

async function runForConnection(
  store: Store,
  queries: Queries<Schemas>,
  provider: CalendarProviderType,
  connectionId: string,
) {
  const ctx = createCtx(store, queries, provider, connectionId);
  if (!ctx) {
    return;
  }

  const { events: incoming, participants: incomingParticipants } =
    await fetchIncomingEvents(ctx);

  const existing = fetchExistingEvents(ctx);

  const eventsOut = syncEvents(ctx, {
    incoming,
    existing,
    incomingParticipants,
  });
  executeForEventsSync(ctx, eventsOut);
  syncSessionEmbeddedEvents(ctx, incoming);

  const participantsOut = syncSessionParticipants(ctx, {
    incomingParticipants,
  });
  executeForParticipantsSync(ctx, participantsOut);
  return {
    calendars: ctx.calendarIds.size,
    received: incoming.length,
    added: eventsOut.toAdd.length,
    updated: eventsOut.toUpdate.length,
    removed: eventsOut.toDelete.length,
  };
}
