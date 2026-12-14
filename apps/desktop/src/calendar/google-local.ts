import type { Store } from "tinybase/with-schemas";

import { commands as store2Commands } from "@hypr/plugin-store2";
import { sonnerToast } from "@hypr/ui/components/ui/toast";

import { findCalendarByTrackingId } from "~/calendar/utils";
import { env } from "~/env";
import { DEFAULT_USER_ID } from "~/shared/utils";
import type { Schemas } from "~/store/tinybase/store/main";

export const GOOGLE_LOCAL_CONNECTION_ID = "google-local";
export const GOOGLE_OAUTH_REDIRECT_URI_KEY =
  "anarlog.googleCalendarOAuth.redirectUri";
export const GOOGLE_OAUTH_TOKENS_KEY = "anarlog.googleCalendarOAuth.tokens";
export const GOOGLE_OAUTH_VERIFIER_KEY = "anarlog.googleCalendarOAuth.verifier";
const GOOGLE_STORE_SCOPE = "google-calendar";
const GOOGLE_TOKENS_KEY = "tokens";
const GOOGLE_ACCOUNTS_KEY = "accounts";
export const GOOGLE_LOCAL_CONNECTION_PREFIX = "google-local:";

export function isGoogleLocalConnection(id: string) {
  return (
    id === GOOGLE_LOCAL_CONNECTION_ID ||
    id.startsWith(GOOGLE_LOCAL_CONNECTION_PREFIX)
  );
}

type GoogleTokenResponse = {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  token_type: string;
  scope?: string;
};

type StoredGoogleTokens = GoogleTokenResponse & {
  expires_at: number | null;
};

type GoogleCalendarListEntry = {
  id: string;
  summary?: string;
  summaryOverride?: string;
  backgroundColor?: string;
  primary?: boolean;
  accessRole?: string;
};

type GoogleEventDateTime = {
  date?: string;
  dateTime?: string;
  timeZone?: string;
};

type GoogleEventAttendee = {
  email?: string;
  displayName?: string;
  self?: boolean;
};

type GoogleEventPerson = {
  email?: string;
  displayName?: string;
  self?: boolean;
};

type GoogleEvent = {
  id: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  htmlLink?: string;
  hangoutLink?: string;
  recurringEventId?: string;
  recurrence?: string[];
  start?: GoogleEventDateTime;
  end?: GoogleEventDateTime;
  organizer?: GoogleEventPerson;
  attendees?: GoogleEventAttendee[];
  conferenceData?: {
    entryPoints?: { entryPointType?: string; uri?: string }[];
  };
};

type GoogleAccount = { id: string; email?: string; tokens: StoredGoogleTokens };
let accountWrites = Promise.resolve();
const pendingRefreshes = new Map<string, Promise<string>>();

async function readAccounts(): Promise<GoogleAccount[]> {
  const result = await store2Commands.getStr(
    GOOGLE_STORE_SCOPE,
    GOOGLE_ACCOUNTS_KEY,
  );
  if (result.status === "error")
    throw new Error("Could not read Google Calendar accounts");
  if (result.data) return JSON.parse(result.data) as GoogleAccount[];
  const legacy = await store2Commands.getStr(
    GOOGLE_STORE_SCOPE,
    GOOGLE_TOKENS_KEY,
  );
  if (legacy.status === "error")
    throw new Error("Could not read Google Calendar credentials");
  const tokens =
    legacy.data || window.localStorage.getItem(GOOGLE_OAUTH_TOKENS_KEY);
  return tokens
    ? [
        {
          id: GOOGLE_LOCAL_CONNECTION_ID,
          tokens: JSON.parse(tokens) as StoredGoogleTokens,
        },
      ]
    : [];
}

function updateAccounts(
  update: (accounts: GoogleAccount[]) => GoogleAccount[],
) {
  const write = accountWrites.then(async () => {
    const accounts = update(await readAccounts());
    const result = await store2Commands.setStr(
      GOOGLE_STORE_SCOPE,
      GOOGLE_ACCOUNTS_KEY,
      JSON.stringify(accounts),
    );
    if (result.status === "error")
      throw new Error("Could not write Google Calendar credentials");
    const clearLegacy = await store2Commands.setStr(
      GOOGLE_STORE_SCOPE,
      GOOGLE_TOKENS_KEY,
      "",
    );
    if (clearLegacy.status === "error")
      throw new Error("Could not clear old Google Calendar credentials");
    const save = await store2Commands.save();
    if (save.status === "error")
      throw new Error("Could not persist Google Calendar credentials");
    window.localStorage.removeItem(GOOGLE_OAUTH_TOKENS_KEY);
  });
  accountWrites = write.catch(() => {});
  return write;
}

function withExpiry(tokens: GoogleTokenResponse): StoredGoogleTokens {
  return {
    ...tokens,
    expires_at: tokens.expires_in
      ? Date.now() + tokens.expires_in * 1000
      : null,
  };
}

export async function listGoogleCalendarAccounts() {
  return (await readAccounts()).map(({ id, email }) => ({ id, email }));
}

export async function hasGoogleCalendarConnection() {
  return (await listGoogleCalendarAccounts()).length > 0;
}

export function disconnectGoogleCalendarAccount(id: string) {
  return updateAccounts((accounts) =>
    accounts.filter((account) => account.id !== id),
  );
}

export async function getGoogleCalendarAccessToken(
  connectionId: string,
  rejectedToken?: string,
) {
  const stored = (await readAccounts()).find(
    (account) => account.id === connectionId,
  )?.tokens;
  if (!stored) throw new Error("Google Calendar is not connected");
  if (
    stored.access_token !== rejectedToken &&
    (!stored.expires_at || stored.expires_at > Date.now() + 60_000)
  )
    return stored.access_token;
  let pending = pendingRefreshes.get(connectionId);
  if (!pending) {
    pending = refreshGoogleCalendarToken(connectionId, stored).finally(() =>
      pendingRefreshes.delete(connectionId),
    );
    pendingRefreshes.set(connectionId, pending);
  }
  return pending;
}

async function refreshGoogleCalendarToken(
  connectionId: string,
  stored: StoredGoogleTokens,
) {
  if (!stored.refresh_token) {
    throw new Error("Google Calendar refresh token is missing");
  }

  const clientId = env.VITE_GOOGLE_CALENDAR_CLIENT_ID;
  if (!clientId) {
    throw new Error("Missing VITE_GOOGLE_CALENDAR_CLIENT_ID");
  }

  const body = new URLSearchParams({
    client_id: clientId,
    grant_type: "refresh_token",
    refresh_token: stored.refresh_token,
  });
  const clientSecret = env.VITE_GOOGLE_CALENDAR_CLIENT_SECRET;
  if (clientSecret) {
    body.set("client_secret", clientSecret);
  }

  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const failure = await response.json().catch(() => null);
    const reason =
      failure?.error === "invalid_grant"
        ? "reconnect required"
        : "refresh rejected";
    throw new Error(
      `Google token refresh failed: ${response.status} (${reason})`,
    );
  }

  const refreshed = (await response.json()) as GoogleTokenResponse;
  const next = {
    ...stored,
    ...refreshed,
    refresh_token: refreshed.refresh_token ?? stored.refresh_token,
  };
  await updateAccounts((accounts) =>
    accounts.map((account) =>
      account.id === connectionId
        ? { ...account, tokens: withExpiry(next) }
        : account,
    ),
  );
  console.info("[calendar-sync] Google access token refreshed");
  return next.access_token;
}

export async function connectGoogleCalendarFromCode({
  code,
  store,
}: {
  code: string;
  store: Store<Schemas>;
}) {
  const clientId = env.VITE_GOOGLE_CALENDAR_CLIENT_ID;
  const verifier = window.sessionStorage.getItem(GOOGLE_OAUTH_VERIFIER_KEY);
  const redirectUri = window.sessionStorage.getItem(
    GOOGLE_OAUTH_REDIRECT_URI_KEY,
  );

  if (!clientId || !verifier || !redirectUri) {
    throw new Error("Missing local Google OAuth state. Please reconnect.");
  }

  const body = new URLSearchParams({
    client_id: clientId,
    code,
    code_verifier: verifier,
    grant_type: "authorization_code",
    redirect_uri: redirectUri,
  });
  const clientSecret = env.VITE_GOOGLE_CALENDAR_CLIENT_SECRET;
  if (clientSecret) {
    body.set("client_secret", clientSecret);
  }

  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
  });

  if (!tokenResponse.ok) {
    const errorText = await tokenResponse.text();
    console.error("[google-calendar] token exchange failed", {
      status: tokenResponse.status,
      body: errorText,
    });
    throw new Error(
      `Google token exchange failed: ${tokenResponse.status} ${errorText}`,
    );
  }

  const tokens = (await tokenResponse.json()) as GoogleTokenResponse;
  const calendars = await googleCalendarPages<GoogleCalendarListEntry>(
    new URL("https://www.googleapis.com/calendar/v3/users/me/calendarList"),
    undefined,
    tokens.access_token,
  );
  const email = calendars.find((calendar) => calendar.primary)?.id;
  if (!email) throw new Error("Could not identify the Google Calendar account");
  const accounts = await readAccounts();
  let existing = accounts.find((account) => account.email === email);
  const legacy = accounts.find(
    (account) => account.id === GOOGLE_LOCAL_CONNECTION_ID && !account.email,
  );
  if (
    !existing &&
    legacy &&
    store.getRowIds("calendars").some((id) => {
      const calendar = store.getRow("calendars", id);
      return (
        calendar.connection_id === legacy.id &&
        calendar.tracking_id_calendar === email &&
        calendar.source === email
      );
    })
  )
    existing = legacy;
  if (!existing && legacy) {
    try {
      const legacyCalendars = await listGoogleLocalCalendars(legacy.id);
      if (legacyCalendars.find((calendar) => calendar.primary)?.id === email)
        existing = legacy;
    } catch {
      // Preserve an inaccessible legacy account until the user can reconnect or remove it.
    }
  }
  const connectionId =
    existing?.id ?? `${GOOGLE_LOCAL_CONNECTION_PREFIX}${crypto.randomUUID()}`;
  await updateAccounts((current) => {
    const previous = current.find((account) => account.id === connectionId);
    const account = {
      id: connectionId,
      email,
      tokens: withExpiry({
        ...tokens,
        refresh_token: tokens.refresh_token ?? previous?.tokens.refresh_token,
      }),
    };
    return [...current.filter((item) => item.id !== connectionId), account];
  });
  await syncGoogleCalendarList(store, connectionId, email, calendars);

  window.sessionStorage.removeItem(GOOGLE_OAUTH_VERIFIER_KEY);
  window.sessionStorage.removeItem(GOOGLE_OAUTH_REDIRECT_URI_KEY);
}

async function googleCalendarPages<T>(
  url: URL,
  connectionId?: string,
  initialToken?: string,
): Promise<T[]> {
  let token =
    initialToken ?? (await getGoogleCalendarAccessToken(connectionId!));
  const items: T[] = [];
  do {
    const request = () =>
      fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(30_000),
      });
    let response = await request();
    if (response.status === 401) {
      console.warn(
        "[calendar-sync] Google rejected access token, retrying with refreshed credentials",
      );
      if (!connectionId)
        throw new Error("Google authorization token was rejected");
      token = await getGoogleCalendarAccessToken(connectionId, token);
      response = await request();
    }
    if (!response.ok)
      throw new Error(`Google Calendar HTTP ${response.status}`);
    const page = (await response.json()) as {
      items?: T[];
      nextPageToken?: string;
    };
    items.push(...(page.items ?? []));
    if (!page.nextPageToken) return items;
    url.searchParams.set("pageToken", page.nextPageToken);
  } while (true);
}

export function listGoogleLocalCalendars(connectionId: string) {
  return googleCalendarPages<GoogleCalendarListEntry>(
    new URL("https://www.googleapis.com/calendar/v3/users/me/calendarList"),
    connectionId,
  );
}

async function syncGoogleCalendarList(
  store: Store<Schemas>,
  connectionId: string,
  email: string,
  calendars: GoogleCalendarListEntry[],
) {
  const userId = String(store.getValue("user_id") ?? DEFAULT_USER_ID);

  store.transaction(() => {
    for (const calendar of calendars) {
      const existingRowId = findCalendarByTrackingId(store, {
        provider: "google",
        connectionId,
        trackingId: calendar.id,
      });
      const rowId = existingRowId ?? crypto.randomUUID();
      const existing = existingRowId
        ? store.getRow("calendars", existingRowId)
        : null;

      store.setRow("calendars", rowId, {
        user_id: userId,
        created_at: existing?.created_at || new Date().toISOString(),
        tracking_id_calendar: calendar.id,
        name: calendar.summaryOverride || calendar.summary || "Untitled",
        enabled: existing?.enabled ?? calendar.primary === true,
        provider: "google",
        source: email,
        color: calendar.backgroundColor || "#4285f4",
        connection_id: connectionId,
      });
    }
  });

  sonnerToast.success("Google Calendar connected");
}

export async function listGoogleLocalEvents({
  connectionId,
  calendarId,
  from,
  to,
}: {
  connectionId: string;
  calendarId: string;
  from: Date;
  to: Date;
}) {
  const url = new URL(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`,
  );
  url.searchParams.set("timeMin", from.toISOString());
  url.searchParams.set("timeMax", to.toISOString());
  url.searchParams.set("singleEvents", "true");
  url.searchParams.set("orderBy", "startTime");
  url.searchParams.set("showDeleted", "false");

  const items = await googleCalendarPages<GoogleEvent>(url, connectionId);
  return items.filter((event) => event.status !== "cancelled");
}

export type { GoogleEvent };
