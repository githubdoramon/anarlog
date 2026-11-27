import { fetch } from "@tauri-apps/plugin-http";

import type { Calendar, OutlookEvent } from "@hypr/api-client";
import { commands as deeplinkCommands } from "@hypr/plugin-deeplink2";
import { commands as openerCommands } from "@hypr/plugin-opener2";
import { commands as storeCommands } from "@hypr/plugin-store2";

import { createPkceChallenge } from "./pkce";

import { env } from "~/env";
import { getScheme } from "~/shared/utils";

const AUTHORITY = "https://login.microsoftonline.com/common/oauth2/v2.0";
const GRAPH = "https://graph.microsoft.com/v1.0";
const SCOPE = "offline_access User.Read Calendars.Read";
const STORE_SCOPE = "outlook-calendar";
const STORE_KEY = "accounts";
const CALLBACK_PATH = "/outlook-calendar/callback";
export const OUTLOOK_LOCAL_CONNECTION_PREFIX = "outlook-local:";

export const OUTLOOK_ACCOUNTS_QUERY_KEY = [
  "integration-status",
  "outlook-local",
];

type Account = {
  id: string;
  email: string;
  clientId: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
};

let pendingAuthorization:
  | {
      state: string;
      verifier: string;
      redirectUri: string;
      expiresAt: number;
      accountId?: string;
    }
  | undefined;
let accountWrites = Promise.resolve();
const pendingRefreshes = new Map<string, Promise<Account>>();

function getClientId() {
  const clientId = env.VITE_MICROSOFT_CALENDAR_CLIENT_ID;
  if (!clientId)
    throw new Error("Outlook Calendar is unavailable in this build");
  return clientId;
}

async function readAccounts(): Promise<Account[]> {
  const result = await storeCommands.getStr(STORE_SCOPE, STORE_KEY);
  if (result.status === "error")
    throw new Error("Could not read Outlook accounts");
  return result.data ? JSON.parse(result.data) : [];
}

function updateAccounts(update: (accounts: Account[]) => Account[]) {
  const write = accountWrites.then(async () => {
    const accounts = update(await readAccounts());
    const result = await storeCommands.setStr(
      STORE_SCOPE,
      STORE_KEY,
      JSON.stringify(accounts),
    );
    if (result.status === "error")
      throw new Error("Could not save Outlook accounts");
    const save = await storeCommands.save();
    if (save.status === "error")
      throw new Error("Could not save Outlook accounts");
  });
  accountWrites = write.catch(() => {});
  return write;
}

export async function listOutlookAccounts() {
  return (await readAccounts()).map(({ id, email }) => ({ id, email }));
}

export function disconnectOutlookAccount(id: string) {
  return updateAccounts((accounts) =>
    accounts.filter((account) => account.id !== id),
  );
}

export async function openOutlookAuthorization(account?: {
  id: string;
  email: string;
}) {
  const clientId = getClientId();
  const { verifier, challenge } = await createPkceChallenge();
  const server = await deeplinkCommands.startCallbackServer(await getScheme());
  if (server.status === "error")
    throw new Error("Could not start Outlook sign-in. Try again.");

  const state = crypto.randomUUID();
  const redirectUri = `http://localhost:${server.data}${CALLBACK_PATH}`;
  pendingAuthorization = {
    state,
    verifier,
    redirectUri,
    expiresAt: Date.now() + 600_000,
    accountId: account?.id,
  };

  const url = new URL(`${AUTHORITY}/authorize`);
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    response_mode: "query",
    scope: SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...(account ? { login_hint: account.email } : { prompt: "select_account" }),
  }).toString();

  try {
    const result = await openerCommands.openUrl(url.toString(), null);
    if (result.status === "error") throw new Error();
  } catch {
    if (pendingAuthorization?.state === state) pendingAuthorization = undefined;
    throw new Error("Could not open Microsoft sign-in. Try again.");
  }
}

export async function completeOutlookAuthorization({
  code,
  state,
  error,
}: {
  code: string | null;
  state: string | null;
  error: string | null;
}) {
  const authorization = pendingAuthorization;
  if (!authorization || state !== authorization.state) return false;
  pendingAuthorization = undefined;
  if (authorization.expiresAt <= Date.now())
    throw new Error("Outlook sign-in expired. Try connecting again.");
  if (error || !code)
    throw new Error("Outlook sign-in was cancelled or denied.");

  const clientId = getClientId();
  const tokens = await requestTokens(clientId, {
    grant_type: "authorization_code",
    code,
    code_verifier: authorization.verifier,
    redirect_uri: authorization.redirectUri,
  });
  if (!tokens.refresh_token)
    throw new Error(
      "Microsoft did not grant offline access to Outlook Calendar.",
    );

  const response = await graphRequest(
    new URL(`${GRAPH}/me?$select=id,mail,userPrincipalName`),
    tokens.access_token,
  );
  const profile: { id: string; mail?: string; userPrincipalName?: string } =
    await readGraphResponse(response);
  if (!profile.id)
    throw new Error("Microsoft did not identify the Outlook account.");

  const id = `${OUTLOOK_LOCAL_CONNECTION_PREFIX}${profile.id}`;
  if (authorization.accountId && id !== authorization.accountId)
    throw new Error("Sign in with the Outlook account you’re reconnecting.");

  const account: Account = {
    id,
    email: profile.mail || profile.userPrincipalName || "Outlook",
    clientId,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: Date.now() + tokens.expires_in * 1000,
  };
  await updateAccounts((accounts) => [
    ...accounts.filter((current) => current.id !== account.id),
    account,
  ]);
  return true;
}

async function requestTokens(clientId: string, params: Record<string, string>) {
  const response = await fetch(`${AUTHORITY}/token`, {
    method: "POST",
    // Tauri sends the webview's Origin by default, which Entra treats as SPA redemption.
    headers: { Origin: "" },
    body: new URLSearchParams({ client_id: clientId, scope: SCOPE, ...params }),
    signal: AbortSignal.timeout(30_000),
    maxRedirections: 0,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const code = Array.isArray(body?.error_codes) ? body.error_codes[0] : null;
    const detail = Number.isInteger(code)
      ? `AADSTS${code}`
      : `HTTP ${response.status}`;
    if (code === 7000218 || code === 9002327)
      throw new Error(
        `Register the Outlook redirect URI under Mobile and desktop applications in Microsoft Entra (${detail}).`,
      );
    if (
      body?.error === "invalid_grant" &&
      params.grant_type === "refresh_token"
    )
      throw new Error(
        "Reconnect your Outlook account to resume calendar sync.",
      );
    throw new Error(`Microsoft sign-in failed (${detail}).`);
  }
  if (!body?.access_token || !Number.isFinite(body.expires_in))
    throw new Error("Microsoft returned incomplete Outlook credentials.");
  return body as {
    access_token: string;
    refresh_token?: string;
    expires_in: number;
  };
}

async function accountFor(
  id: string,
  rejectedToken?: string,
): Promise<Account> {
  const account = (await readAccounts()).find((item) => item.id === id);
  if (!account) throw new Error("Outlook account is disconnected.");
  if (account.clientId !== getClientId())
    throw new Error("Reconnect your Outlook account to resume calendar sync.");
  if (
    account.expiresAt > Date.now() + 60_000 &&
    account.accessToken !== rejectedToken
  )
    return account;

  let refresh = pendingRefreshes.get(id);
  if (!refresh) {
    refresh = refreshAccount(account).finally(() =>
      pendingRefreshes.delete(id),
    );
    pendingRefreshes.set(id, refresh);
  }
  return refresh;
}

async function refreshAccount(account: Account) {
  const tokens = await requestTokens(account.clientId, {
    grant_type: "refresh_token",
    refresh_token: account.refreshToken,
  });
  let updated: Account | undefined;
  await updateAccounts((accounts) =>
    accounts.map((current) => {
      if (current.id !== account.id) return current;
      updated =
        current.accessToken === account.accessToken
          ? {
              ...current,
              accessToken: tokens.access_token,
              refreshToken: tokens.refresh_token ?? current.refreshToken,
              expiresAt: Date.now() + tokens.expires_in * 1000,
            }
          : current;
      return updated;
    }),
  );
  if (!updated) throw new Error("Outlook account is disconnected.");
  return updated;
}

function graphRequest(url: URL, token: string) {
  return fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Prefer: 'outlook.timezone="UTC", outlook.body-content-type="text"',
    },
    signal: AbortSignal.timeout(30_000),
    maxRedirections: 0,
  });
}

async function readGraphResponse<T>(response: Response): Promise<T> {
  if (!response.ok) throw new Error(`Outlook Calendar HTTP ${response.status}`);
  return response.json();
}

async function graphPages<T>(url: URL, account: Account) {
  const items: T[] = [];
  let next: URL | undefined = url;
  let token = account.accessToken;
  const visited = new Set<string>();

  while (next) {
    if (
      next.origin !== url.origin ||
      !next.pathname.startsWith("/v1.0/") ||
      visited.has(next.href)
    )
      throw new Error("Microsoft Graph returned an invalid calendar page.");
    visited.add(next.href);

    let response = await graphRequest(next, token);
    if (response.status === 401) {
      token = (await accountFor(account.id, token)).accessToken;
      response = await graphRequest(next, token);
    }
    const page = await readGraphResponse<{
      value: T[];
      "@odata.nextLink"?: string;
    }>(response);
    items.push(...page.value);
    next = page["@odata.nextLink"]
      ? new URL(page["@odata.nextLink"])
      : undefined;
  }
  return items;
}

export async function listOutlookLocalCalendars(connectionId: string) {
  const account = await accountFor(connectionId);
  const items = await graphPages<Calendar>(
    new URL(`${GRAPH}/me/calendars`),
    account,
  );
  return { items, email: account.email };
}

export async function listOutlookLocalEvents({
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
  const account = await accountFor(connectionId);
  const url = new URL(
    `${GRAPH}/me/calendars/${encodeURIComponent(calendarId)}/calendarView`,
  );
  url.searchParams.set("startDateTime", from.toISOString());
  url.searchParams.set("endDateTime", to.toISOString());
  const items = await graphPages<OutlookEvent>(url, account);
  return {
    items: items.filter(
      (event) =>
        !event.isCancelled && event.responseStatus?.response !== "declined",
    ),
    email: account.email,
  };
}
