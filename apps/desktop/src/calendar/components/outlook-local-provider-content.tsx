import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { sonnerToast } from "@hypr/ui/components/ui/toast";
import { cn } from "@hypr/utils";

import { CalendarSelection } from "./calendar-selection";
import { useOAuthCalendarSelection } from "./oauth/calendar-selection";
import type { CalendarProvider } from "./shared";

import {
  disconnectOutlookAccount,
  listOutlookAccounts,
  openOutlookAuthorization,
  OUTLOOK_ACCOUNTS_QUERY_KEY,
} from "~/calendar/outlook-local";
import { env } from "~/env";

export function OutlookLocalProviderContent({
  config,
  onboarding = false,
}: {
  config: CalendarProvider;
  onboarding?: boolean;
}) {
  const queryClient = useQueryClient();
  const accounts = useQuery({
    queryKey: OUTLOOK_ACCOUNTS_QUERY_KEY,
    queryFn: listOutlookAccounts,
  });
  const { groups, handleRefresh, handleToggle, isLoading } =
    useOAuthCalendarSelection(config);
  const showError = (error: Error) => sonnerToast.error(error.message);

  const connect = useMutation({
    mutationFn: openOutlookAuthorization,
    onError: showError,
  });
  const disconnect = useMutation({
    mutationFn: disconnectOutlookAccount,
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: OUTLOOK_ACCOUNTS_QUERY_KEY,
      });
      handleRefresh();
    },
    onError: showError,
  });

  const accountGroups = (accounts.data ?? []).map(({ id, email }) => ({
    id,
    sourceName: email,
    calendars: groups.find((group) => group.id === id)?.calendars ?? [],
    menuItems: [
      {
        id: "reconnect",
        text: "Reconnect",
        action: () => connect.mutate({ id, email }),
      },
      {
        id: "disconnect",
        text: "Disconnect",
        action: () => disconnect.mutate(id),
      },
    ],
  }));

  return (
    <div className="flex flex-col gap-2 pb-2">
      {accountGroups.length > 0 && (
        <CalendarSelection
          groups={accountGroups}
          onToggle={handleToggle}
          onRefresh={handleRefresh}
          isLoading={isLoading}
          disableHoverTone={onboarding}
        />
      )}
      {accounts.isError && (
        <p className="text-xs text-red-600">Could not load Outlook accounts.</p>
      )}
      {env.VITE_MICROSOFT_CALENDAR_CLIENT_ID ? (
        <button
          type="button"
          disabled={connect.isPending || disconnect.isPending}
          onClick={() => connect.mutate(undefined)}
          className={cn([
            "cursor-pointer disabled:opacity-50",
            onboarding
              ? "flex items-center justify-center gap-2 rounded-md border border-neutral-200 bg-white px-4 py-2 text-sm text-stone-800 hover:bg-stone-50"
              : "self-start text-xs text-neutral-600 underline hover:text-neutral-900",
          ])}
        >
          {onboarding && config.icon}
          {connect.isPending
            ? "Opening Microsoft sign-in…"
            : accountGroups.length > 0
              ? "Add another account"
              : "Connect Outlook"}
        </button>
      ) : (
        <p className="text-xs text-neutral-500">
          Outlook Calendar is unavailable in this build.
        </p>
      )}
    </div>
  );
}
