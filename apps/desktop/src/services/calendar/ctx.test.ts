import { createMergeableStore, createQueries } from "tinybase/with-schemas";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { SCHEMA } from "@hypr/store";

const pluginCalendar = vi.hoisted(() => ({
  listCalendars: vi.fn(),
}));

vi.mock("@hypr/plugin-calendar", () => ({
  commands: {
    listCalendars: pluginCalendar.listCalendars,
  },
}));

const outlook = vi.hoisted(() => ({
  listOutlookLocalCalendars: vi.fn(),
  listOutlookLocalEvents: vi.fn(),
}));
vi.mock("~/calendar/outlook-local", () => ({
  ...outlook,
  OUTLOOK_LOCAL_CONNECTION_PREFIX: "outlook-local:",
}));

import { createCtx, syncCalendars } from "./ctx";
import { fetchIncomingEvents } from "./fetch";

import { QUERIES } from "~/store/tinybase/store/main";

function createStore() {
  const store = createMergeableStore()
    .setTablesSchema(SCHEMA.table)
    .setValuesSchema(SCHEMA.value);

  store.setValue("user_id", "user-1");

  return store;
}

function getCalendarsByConnection(
  store: ReturnType<typeof createStore>,
  provider: string,
) {
  return store
    .getRowIds("calendars")
    .map((rowId) => ({ id: rowId, ...store.getRow("calendars", rowId) }))
    .filter((calendar) => calendar.provider === provider);
}

describe("syncCalendars", () => {
  beforeEach(() => {
    pluginCalendar.listCalendars.mockReset();
    outlook.listOutlookLocalCalendars.mockReset();
    outlook.listOutlookLocalEvents.mockReset();
  });

  test("imports Outlook calendars and recurring meetings into the desktop sync pipeline", async () => {
    const store = createStore();
    const connectionId = "outlook-local:account";
    const email = "owner@example.com";
    const queries = createQueries(store).setQueryDefinition(
      QUERIES.enabledCalendars,
      "calendars",
      ({ select, where }) => {
        select("enabled");
        where("enabled", true);
      },
    );
    outlook.listOutlookLocalCalendars.mockResolvedValue({
      email,
      items: [
        { id: "calendar", name: "Work", isDefaultCalendar: true },
        { id: "other", name: "Other" },
      ],
    });
    outlook.listOutlookLocalEvents.mockResolvedValue({
      email,
      items: [
        {
          id: "occurrence",
          subject: "Review",
          start: { dateTime: "2026-11-27T10:00:00.0000000" },
          end: { dateTime: "2026-11-27T11:00:00.0000000" },
          seriesMasterId: "series",
          onlineMeeting: { joinUrl: "https://teams.microsoft.com/meet/123" },
          organizer: { emailAddress: { address: "organizer@example.com" } },
          attendees: [{ emailAddress: { address: email } }],
        },
      ],
    });

    const failures = await syncCalendars(store, [
      { provider: "outlook", connection_ids: [connectionId] },
    ]);
    expect(failures.size).toBe(0);
    expect(getCalendarsByConnection(store, "outlook")).toEqual([
      expect.objectContaining({ name: "Work", enabled: true, source: email }),
      expect.objectContaining({ name: "Other", enabled: false }),
    ]);
    expect(pluginCalendar.listCalendars).not.toHaveBeenCalled();

    const ctx = createCtx(store, queries, "outlook", connectionId)!;
    const { events, participants } = await fetchIncomingEvents(ctx);
    expect(outlook.listOutlookLocalEvents).toHaveBeenCalledTimes(1);
    expect(outlook.listOutlookLocalEvents).toHaveBeenCalledWith(
      expect.objectContaining({ calendarId: "calendar", connectionId }),
    );
    expect(events).toEqual([
      expect.objectContaining({
        tracking_id_event: "occurrence",
        started_at: "2026-11-27T10:00:00.000Z",
        ended_at: "2026-11-27T11:00:00.000Z",
        meeting_link: "https://teams.microsoft.com/meet/123",
        recurrence_series_id: "series",
        has_recurrence_rules: true,
      }),
    ]);
    expect(participants.get("occurrence")).toContainEqual(
      expect.objectContaining({ email, is_current_user: true }),
    );
  });

  test("keeps Google calendars isolated per connection when ids overlap", async () => {
    const store = createStore();

    store.setRow("calendars", "john-row", {
      user_id: "user-1",
      created_at: "2026-03-25T00:00:00.000Z",
      tracking_id_calendar: "primary",
      name: "John (Anarlog)",
      enabled: true,
      provider: "google",
      source: "john@char.com",
      color: "#4285f4",
      connection_id: "conn-john",
    });

    pluginCalendar.listCalendars.mockImplementation(
      async (_provider: string, connectionId: string) => {
        if (connectionId === "conn-john") {
          return {
            status: "success",
            data: [
              {
                id: "primary",
                title: "John (Anarlog)",
                source: "john@char.com",
                color: "#4285f4",
              },
            ],
          };
        }

        if (connectionId === "conn-gmail") {
          return {
            status: "success",
            data: [
              {
                id: "primary",
                title: "Personal",
                source: "jeeheontransformers@gmail.com",
                color: "#a142f4",
              },
            ],
          };
        }

        return { status: "error" };
      },
    );

    await syncCalendars(store, [
      {
        provider: "google",
        connection_ids: ["conn-john", "conn-gmail"],
      },
    ]);

    const calendars = getCalendarsByConnection(store, "google");

    expect(calendars).toHaveLength(2);
    expect(
      calendars.find((calendar) => calendar.connection_id === "conn-john"),
    ).toMatchObject({
      tracking_id_calendar: "primary",
      name: "John (Anarlog)",
      enabled: true,
      source: "john@char.com",
    });
    expect(
      calendars.find((calendar) => calendar.connection_id === "conn-gmail"),
    ).toMatchObject({
      tracking_id_calendar: "primary",
      name: "Personal",
      enabled: false,
      source: "jeeheontransformers@gmail.com",
    });
  });

  test("removes calendars for disconnected accounts even when ids overlap", async () => {
    const store = createStore();

    store.setRow("calendars", "john-row", {
      user_id: "user-1",
      created_at: "2026-03-25T00:00:00.000Z",
      tracking_id_calendar: "primary",
      name: "John (Anarlog)",
      enabled: true,
      provider: "google",
      source: "john@char.com",
      color: "#4285f4",
      connection_id: "conn-john",
    });
    store.setRow("calendars", "gmail-row", {
      user_id: "user-1",
      created_at: "2026-03-25T00:00:00.000Z",
      tracking_id_calendar: "primary",
      name: "Personal",
      enabled: false,
      provider: "google",
      source: "jeeheontransformers@gmail.com",
      color: "#a142f4",
      connection_id: "conn-gmail",
    });

    pluginCalendar.listCalendars.mockResolvedValue({
      status: "success",
      data: [
        {
          id: "primary",
          title: "Personal",
          source: "jeeheontransformers@gmail.com",
          color: "#a142f4",
        },
      ],
    });

    await syncCalendars(store, [
      {
        provider: "google",
        connection_ids: ["conn-gmail"],
      },
    ]);

    const calendars = getCalendarsByConnection(store, "google");

    expect(calendars).toHaveLength(1);
    expect(calendars[0]).toMatchObject({
      connection_id: "conn-gmail",
      name: "Personal",
    });
  });
});
