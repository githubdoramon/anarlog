import type { Queries } from "tinybase/with-schemas";

import { commands as calendarCommands } from "@hypr/plugin-calendar";
import type {
  CalendarListItem,
  CalendarProviderType,
  ProviderConnectionIds,
} from "@hypr/plugin-calendar";

import {
  isGoogleLocalConnection,
  listGoogleCalendarAccounts,
  listGoogleLocalCalendars,
} from "~/calendar/google-local";
import {
  listOutlookAccounts,
  listOutlookLocalCalendars,
  OUTLOOK_LOCAL_CONNECTION_PREFIX,
} from "~/calendar/outlook-local";
import {
  findCalendarByTrackingId,
  getCalendarTrackingKey,
} from "~/calendar/utils";
import { QUERIES, type Schemas, type Store } from "~/store/tinybase/store/main";

// ---

export interface Ctx {
  store: Store;
  provider: CalendarProviderType;
  connectionId: string;
  userId: string;
  from: Date;
  to: Date;
  calendarIds: Set<string>;
  calendarTrackingIdToId: Map<string, string>;
}

// ---

export function createCtx(
  store: Store,
  queries: Queries<Schemas>,
  provider: CalendarProviderType,
  connectionId: string,
): Ctx | null {
  const resultTable = queries.getResultTable(QUERIES.enabledCalendars);

  const calendarIds = new Set<string>();
  const calendarTrackingIdToId = new Map<string, string>();

  for (const calendarId of Object.keys(resultTable)) {
    const calendar = store.getRow("calendars", calendarId);
    if (
      calendar?.provider !== provider ||
      calendar?.connection_id !== connectionId
    ) {
      continue;
    }

    calendarIds.add(calendarId);

    const trackingId = calendar?.tracking_id_calendar as string | undefined;
    if (trackingId) {
      calendarTrackingIdToId.set(trackingId, calendarId);
    }
  }

  // We can't do this because we need a ctx to delete
  // left-over events from old calendars in sync
  // if (calendarTrackingIdToId.size === 0) {
  //   return null;
  // }

  const userId = store.getValue("user_id");
  if (!userId) {
    return null;
  }

  const { from, to } = getRange();

  return {
    store,
    provider,
    connectionId,
    userId: String(userId),
    from,
    to,
    calendarIds,
    calendarTrackingIdToId,
  };
}

// ---

export async function getProviderConnections(): Promise<
  ProviderConnectionIds[]
> {
  const result = await calendarCommands.listConnectionIds();
  if (result.status === "error")
    throw new Error(`Connection discovery failed: ${result.error}`);
  const connections = [...result.data];

  const googleAccounts = await listGoogleCalendarAccounts();
  const google = connections.find((item) => item.provider === "google");
  if (google) {
    google.connection_ids = Array.from(
      new Set([
        ...google.connection_ids,
        ...googleAccounts.map(({ id }) => id),
      ]),
    );
  } else {
    connections.push({
      provider: "google",
      connection_ids: googleAccounts.map(({ id }) => id),
    });
  }

  try {
    const accounts = await listOutlookAccounts();
    connections.push({
      provider: "outlook",
      connection_ids: accounts.map(({ id }) => id),
    });
  } catch (error) {
    console.warn("[calendar-sync] Outlook connection discovery failed", error);
  }
  return connections;
}

export async function syncCalendars(
  store: Store,
  providerConnections: ProviderConnectionIds[],
) {
  const failures = new Map<string, unknown>();
  const userId = store.getValue("user_id");
  if (!userId) return failures;

  for (const { provider, connection_ids } of providerConnections) {
    const perConnection: {
      connectionId: string;
      calendars: CalendarListItem[];
    }[] = [];

    for (const connectionId of connection_ids) {
      try {
        if (provider === "google" && isGoogleLocalConnection(connectionId)) {
          const items = await listGoogleLocalCalendars(connectionId);
          perConnection.push({
            connectionId,
            calendars: items.map((item) => ({
              provider,
              id: item.id,
              title: item.summaryOverride ?? item.summary ?? "Untitled",
              source:
                items.find((calendar) => calendar.primary)?.id ?? "Google",
              color: item.backgroundColor ?? "#4285f4",
              is_primary: item.primary ?? false,
              can_edit: null,
              raw: "",
            })),
          });
        } else if (provider === "outlook") {
          const { items, email } =
            await listOutlookLocalCalendars(connectionId);
          perConnection.push({
            connectionId,
            calendars: items.map((item) => ({
              provider,
              id: item.id,
              title: item.name || "Untitled",
              source: email,
              color: item.hexColor || "#0078d4",
              is_primary: item.isDefaultCalendar ?? false,
              can_edit: null,
              raw: "",
            })),
          });
        } else {
          const result = await calendarCommands.listCalendars(
            provider,
            connectionId,
          );
          if (result.status === "error") throw new Error(result.error);
          perConnection.push({ connectionId, calendars: result.data });
        }
      } catch (error) {
        failures.set(`${provider}:${connectionId}`, error);
      }
    }

    const requestedConnectionIds = new Set(connection_ids);
    const successfulConnectionIds = new Set(
      perConnection.map(({ connectionId }) => connectionId),
    );

    const incomingKeys = new Set(
      perConnection.flatMap(({ connectionId, calendars }) =>
        calendars.map((cal) =>
          getCalendarTrackingKey({
            provider,
            connectionId,
            trackingId: cal.id,
          }),
        ),
      ),
    );

    store.transaction(() => {
      const disabledCalendarIds = new Set<string>();

      for (const rowId of store.getRowIds("calendars")) {
        const row = store.getRow("calendars", rowId);
        if (
          row.provider === "outlook" &&
          !row.connection_id?.startsWith(OUTLOOK_LOCAL_CONNECTION_PREFIX)
        )
          continue;
        if (
          row.provider === provider &&
          (!requestedConnectionIds.has(row.connection_id as string) ||
            (successfulConnectionIds.has(row.connection_id as string) &&
              !incomingKeys.has(
                getCalendarTrackingKey({
                  provider: row.provider as string | undefined,
                  connectionId: row.connection_id as string | undefined,
                  trackingId: row.tracking_id_calendar as string | undefined,
                }),
              )))
        ) {
          disabledCalendarIds.add(rowId);
          store.delRow("calendars", rowId);
        } else if (row.provider === provider && !row.enabled) {
          disabledCalendarIds.add(rowId);
        }
      }

      if (disabledCalendarIds.size > 0) {
        for (const eventId of store.getRowIds("events")) {
          const event = store.getRow("events", eventId);
          if (event.calendar_id && disabledCalendarIds.has(event.calendar_id)) {
            store.delRow("events", eventId);
          }
        }
      }

      for (const { connectionId, calendars } of perConnection) {
        for (const cal of calendars) {
          const existingRowId = findCalendarByTrackingId(store, {
            provider,
            connectionId,
            trackingId: cal.id,
          });
          const rowId = existingRowId ?? crypto.randomUUID();
          const existing = existingRowId
            ? store.getRow("calendars", existingRowId)
            : null;

          store.setRow("calendars", rowId, {
            user_id: String(userId),
            created_at: existing?.created_at || new Date().toISOString(),
            tracking_id_calendar: cal.id,
            name: cal.title,
            enabled:
              existing?.enabled ??
              ((provider === "outlook" ||
                isGoogleLocalConnection(connectionId)) &&
                cal.is_primary === true),
            provider,
            source: cal.source ?? undefined,
            color: cal.color ?? "#888",
            connection_id: connectionId,
          });
        }
      }
    });
  }
  return failures;
}

// ---

const getRange = () => {
  const now = new Date();
  const from = new Date(now);
  from.setDate(from.getDate() - 7);
  const to = new Date(now);
  to.setDate(to.getDate() + 30);
  return { from, to };
};
