import { afterEach, expect, it, vi } from "vitest";

import { listGoogleLocalEvents } from "./google-local";

const { getStr, setStr, save } = vi.hoisted(() => ({
  getStr: vi.fn(),
  setStr: vi.fn(),
  save: vi.fn(),
}));
vi.mock("@hypr/plugin-store2", () => ({ commands: { getStr, setStr, save } }));
vi.mock("~/env", () => ({ env: { VITE_GOOGLE_CALENDAR_CLIENT_ID: "test" } }));

afterEach(() => vi.unstubAllGlobals());

it("refreshes after a 401 and reads every page with the renewed token", async () => {
  getStr.mockImplementation(async (_scope, key) => ({
    status: "ok",
    data:
      key === "accounts"
        ? JSON.stringify([
            {
              id: "google-local:one",
              tokens: { access_token: "old", refresh_token: "refresh" },
            },
            { id: "google-local:two", tokens: { access_token: "other" } },
          ])
        : null,
  }));
  setStr.mockResolvedValue({ status: "ok" });
  save.mockResolvedValue({ status: "ok" });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(
      Response.json({ access_token: "new", expires_in: 3600 }),
    )
    .mockResolvedValueOnce(
      Response.json({ items: [{ id: "first" }], nextPageToken: "next" }),
    )
    .mockResolvedValueOnce(Response.json({ items: [{ id: "second" }] }));
  vi.stubGlobal("fetch", fetch);
  const events = await listGoogleLocalEvents({
    connectionId: "google-local:one",
    calendarId: "calendar",
    from: new Date(0),
    to: new Date(1000),
  });
  expect(events.map((e) => e.id)).toEqual(["first", "second"]);
  expect(fetch.mock.calls[2][1].headers.Authorization).toBe("Bearer new");
  expect(fetch.mock.calls[3][0].searchParams.get("pageToken")).toBe("next");
  expect(JSON.parse(setStr.mock.calls[0][2])).toEqual([
    expect.objectContaining({
      id: "google-local:one",
      tokens: expect.objectContaining({
        access_token: "new",
        refresh_token: "refresh",
      }),
    }),
    expect.objectContaining({
      id: "google-local:two",
      tokens: { access_token: "other" },
    }),
  ]);
});

it("does not restore legacy credentials after the last account is disconnected", async () => {
  const { disconnectGoogleCalendarAccount, listGoogleCalendarAccounts } =
    await import("./google-local");
  let accounts: string | null = null;
  getStr.mockImplementation(async (_scope, key) => ({
    status: "ok",
    data:
      key === "accounts"
        ? accounts
        : JSON.stringify({ access_token: "legacy" }),
  }));
  setStr.mockImplementation(async (_scope, key, value) => {
    if (key === "accounts") accounts = value;
    return { status: "ok" };
  });
  save.mockResolvedValue({ status: "ok" });

  expect(await listGoogleCalendarAccounts()).toEqual([
    { id: "google-local", email: undefined },
  ]);
  await disconnectGoogleCalendarAccount("google-local");
  expect(await listGoogleCalendarAccounts()).toEqual([]);
});
