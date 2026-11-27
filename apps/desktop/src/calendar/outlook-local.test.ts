import { beforeEach, expect, it, vi } from "vitest";

import {
  completeOutlookAuthorization,
  disconnectOutlookAccount,
  listOutlookAccounts,
  listOutlookLocalCalendars,
  listOutlookLocalEvents,
  openOutlookAuthorization,
} from "./outlook-local";

const { fetch, getStr, setStr, save, openUrl } = vi.hoisted(() => ({
  fetch: vi.fn(),
  getStr: vi.fn(),
  setStr: vi.fn(),
  save: vi.fn(),
  openUrl: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-http", () => ({ fetch }));
vi.mock("@hypr/plugin-store2", () => ({ commands: { getStr, setStr, save } }));
vi.mock("@hypr/plugin-deeplink2", () => ({
  commands: {
    startCallbackServer: async () => ({ status: "ok", data: 12345 }),
  },
}));
vi.mock("@hypr/plugin-opener2", () => ({ commands: { openUrl } }));
vi.mock("~/shared/utils", () => ({ getScheme: async () => "char" }));
vi.mock("~/env", () => ({
  env: { VITE_MICROSOFT_CALENDAR_CLIENT_ID: "client" },
}));

const auth = {
  access_token: "access",
  refresh_token: "refresh",
  expires_in: 3600,
};
const account = { id: "outlook-local:profile", email: "calendar@example.com" };

beforeEach(() => {
  vi.resetAllMocks();
  let stored: string | null = null;
  getStr.mockImplementation(async () => ({ status: "ok", data: stored }));
  setStr.mockImplementation(async (_scope, _key, value) => {
    stored = value;
    return { status: "ok" };
  });
  save.mockResolvedValue({ status: "ok" });
  openUrl.mockResolvedValue({ status: "ok" });
});

async function authorizeAccount() {
  await openOutlookAuthorization();
  const authorize = new URL(openUrl.mock.calls[0][0]);
  const state = authorize.searchParams.get("state");
  fetch
    .mockResolvedValueOnce(Response.json(auth))
    .mockResolvedValueOnce(
      Response.json({ id: "profile", mail: account.email }),
    );
  const callback = { code: "code", error: null, state };
  await expect(
    completeOutlookAuthorization({ ...callback, state: "invalid" }),
  ).resolves.toBe(false);
  expect(fetch).not.toHaveBeenCalled();
  await expect(completeOutlookAuthorization(callback)).resolves.toBe(true);
  return { authorize, callback };
}

it("accepts one matching loopback callback and persists the Microsoft account", async () => {
  const { authorize, callback } = await authorizeAccount();
  expect(new Headers(fetch.mock.calls[0][1].headers).get("Origin")).toBe("");
  const params: URLSearchParams = fetch.mock.calls[0][1].body;
  expect(authorize.searchParams.get("redirect_uri")).toBe(
    "http://localhost:12345/outlook-calendar/callback",
  );
  expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
  expect(params.get("redirect_uri")).toBe(
    authorize.searchParams.get("redirect_uri"),
  );
  expect(params.get("code_verifier")).toHaveLength(43);
  await expect(completeOutlookAuthorization(callback)).resolves.toBe(false);
  await expect(listOutlookAccounts()).resolves.toEqual([account]);
  await disconnectOutlookAccount(account.id);
  await expect(listOutlookAccounts()).resolves.toEqual([]);
});

it("refreshes a rejected token and imports every page of the selected calendar view", async () => {
  await authorizeAccount();
  fetch
    .mockClear()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(
      Response.json({ access_token: "renewed", expires_in: 3600 }),
    )
    .mockResolvedValueOnce(
      Response.json({
        value: [
          { id: "occurrence", seriesMasterId: "series" },
          { id: "cancelled", isCancelled: true },
        ],
        "@odata.nextLink": "https://graph.microsoft.com/v1.0/page-2?$skip=2",
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        value: [
          { id: "next" },
          { id: "declined", responseStatus: { response: "declined" } },
        ],
      }),
    );

  const { items } = await listOutlookLocalEvents({
    connectionId: account.id,
    calendarId: "calendar/id",
    from: new Date(0),
    to: new Date(1000),
  });
  expect(items.map(({ id }) => id)).toEqual(["occurrence", "next"]);
  expect(fetch.mock.calls[0][0].pathname).toBe(
    "/v1.0/me/calendars/calendar%2Fid/calendarView",
  );
  expect(fetch.mock.calls[1][1].body.get("refresh_token")).toBe("refresh");
  expect(new Headers(fetch.mock.calls[1][1].headers).get("Origin")).toBe("");
  expect(fetch.mock.calls[3][1].headers.Authorization).toBe("Bearer renewed");
  expect(JSON.parse(setStr.mock.lastCall![2])[0].refreshToken).toBe("refresh");
});

it("shows the Entra registration error without exposing the raw token response", async () => {
  await openOutlookAuthorization();
  const state = new URL(openUrl.mock.calls[0][0]).searchParams.get("state");
  fetch.mockResolvedValueOnce(
    Response.json(
      {
        error: "invalid_client",
        error_codes: [7000218],
        error_description: "Private request details",
      },
      { status: 400 },
    ),
  );

  await expect(
    completeOutlookAuthorization({ code: "code", error: null, state }),
  ).rejects.toMatchObject({
    message:
      "Register the Outlook redirect URI under Mobile and desktop applications in Microsoft Entra (AADSTS7000218).",
  });
  await expect(listOutlookAccounts()).resolves.toEqual([]);
});

it("rejects a pagination URL outside Microsoft Graph before sending credentials", async () => {
  await authorizeAccount();
  fetch.mockClear().mockResolvedValueOnce(
    Response.json({
      value: [],
      "@odata.nextLink": "https://example.com/redirect",
    }),
  );

  await expect(listOutlookLocalCalendars(account.id)).rejects.toThrow(
    "invalid calendar page",
  );
  expect(fetch).toHaveBeenCalledTimes(1);
});
