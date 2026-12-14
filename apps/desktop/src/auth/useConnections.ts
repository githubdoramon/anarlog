import { useQuery } from "@tanstack/react-query";

import type { ConnectionItem } from "@hypr/api-client";

import { listGoogleCalendarAccounts } from "~/calendar/google-local";

export function useConnections(enabled = true) {
  return useQuery({
    queryKey: ["integration-status", "local"],
    queryFn: async (): Promise<ConnectionItem[]> =>
      (await listGoogleCalendarAccounts()).map(({ id }) => ({
        integration_id: "google-calendar",
        connection_id: id,
        status: "connected",
        last_error_description: null,
      })),
    enabled,
  });
}
