import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { commands as deeplinkCommands } from "@hypr/plugin-deeplink2";
import { commands as openerCommands } from "@hypr/plugin-opener2";
import { sonnerToast } from "@hypr/ui/components/ui/toast";

import { CalendarSelection } from "./calendar-selection";
import { useOAuthCalendarSelection } from "./oauth/calendar-selection";

import type { CalendarProvider } from "~/calendar/components/shared";
import {
  disconnectGoogleCalendarAccount,
  listGoogleCalendarAccounts,
  GOOGLE_OAUTH_REDIRECT_URI_KEY,
  GOOGLE_OAUTH_VERIFIER_KEY,
} from "~/calendar/google-local";
import { createPkceChallenge } from "~/calendar/pkce";
import { env } from "~/env";
import { getScheme } from "~/shared/utils";

const GOOGLE_CALENDAR_SCOPE =
  "https://www.googleapis.com/auth/calendar.readonly";
const GOOGLE_OAUTH_AUTHORIZE_URL =
  "https://accounts.google.com/o/oauth2/v2/auth";

async function openGoogleCalendarOAuth() {
  const clientId = env.VITE_GOOGLE_CALENDAR_CLIENT_ID;
  if (!clientId) {
    sonnerToast.error("Missing VITE_GOOGLE_CALENDAR_CLIENT_ID");
    return;
  }

  const scheme = await getScheme();
  const server = await deeplinkCommands.startCallbackServer(scheme);
  if (server.status === "error") {
    sonnerToast.error(server.error);
    return;
  }

  const { verifier, challenge } = await createPkceChallenge();
  window.sessionStorage.setItem(GOOGLE_OAUTH_VERIFIER_KEY, verifier);

  const redirectUri = `http://127.0.0.1:${server.data}/google-calendar/callback`;
  window.sessionStorage.setItem(GOOGLE_OAUTH_REDIRECT_URI_KEY, redirectUri);

  const url = new URL(GOOGLE_OAUTH_AUTHORIZE_URL);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GOOGLE_CALENDAR_SCOPE);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "select_account consent");
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", "google-calendar");

  const result = await openerCommands.openUrl(url.toString(), null);
  if (result.status === "error") {
    sonnerToast.error(result.error);
  }
}

export function GoogleLocalProviderContent({
  config,
}: {
  config: CalendarProvider;
}) {
  const queryClient = useQueryClient();
  const accounts = useQuery({
    queryKey: ["integration-status", "google-local"],
    queryFn: listGoogleCalendarAccounts,
  });
  const { groups, handleRefresh, handleToggle, isLoading } =
    useOAuthCalendarSelection(config);
  const connect = useMutation({ mutationFn: openGoogleCalendarOAuth });
  const disconnect = useMutation({
    mutationFn: disconnectGoogleCalendarAccount,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["integration-status"] });
      handleRefresh();
    },
    onError: (error) => sonnerToast.error(error.message),
  });
  const accountGroups = (accounts.data ?? []).map(({ id, email }) => ({
    id,
    sourceName:
      email ??
      groups.find((group) => group.id === id)?.sourceName ??
      "Google Calendar",
    calendars: groups.find((group) => group.id === id)?.calendars ?? [],
    menuItems: [
      {
        id: "disconnect",
        text: "Disconnect",
        action: () => disconnect.mutate(id),
      },
    ],
  }));
  return (
    <div className="flex flex-col gap-3 pb-2">
      {accountGroups.length > 0 && (
        <CalendarSelection
          groups={accountGroups}
          onToggle={handleToggle}
          onRefresh={handleRefresh}
          isLoading={isLoading}
        />
      )}
      {accounts.isError && (
        <p className="text-xs text-red-600">Could not load Google accounts.</p>
      )}
      <button
        type="button"
        disabled={connect.isPending || disconnect.isPending}
        onClick={() => connect.mutate()}
        className="cursor-pointer self-start text-xs text-neutral-600 underline transition-colors hover:text-neutral-900 disabled:opacity-50"
      >
        {accountGroups.length > 0
          ? "Add another account"
          : "Connect Google Calendar"}
      </button>
    </div>
  );
}
