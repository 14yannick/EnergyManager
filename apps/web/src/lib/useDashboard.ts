import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  DEFAULT_DASHBOARD_PREFERENCES,
  DEFAULT_DASHBOARD_SETTINGS,
  type DashboardPreferences,
} from "@energy-manager/shared";
import { api } from "../api/client";

export const dashboardSettingsKey = (siteId: string) => ["dashboard-settings", siteId] as const;

/**
 * Which role sees which tile on this site. `ready` once it is known — or
 * known to be out of reach, in which case the app's defaults stand in: a
 * dashboard in its default order beats none.
 */
export function useDashboardSettings(siteId: string) {
  const query = useQuery({
    queryKey: dashboardSettingsKey(siteId),
    queryFn: () => api.dashboard.settings(siteId),
    staleTime: 5 * 60 * 1000,
  });
  return { settings: query.data ?? DEFAULT_DASHBOARD_SETTINGS, ready: !query.isPending, error: query.error };
}

const PREFERENCES_KEY = ["my-preferences"] as const;

/**
 * The signed-in person's own dashboard choices, kept on the server under
 * their address. A change shows at once and is saved behind it, one save at
 * a time, so two quick ones cannot arrive in the wrong order.
 */
export function usePreferences() {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: PREFERENCES_KEY, queryFn: api.dashboard.preferences, staleTime: 5 * 60 * 1000 });
  const mutation = useMutation({
    scope: { id: "my-preferences" },
    mutationFn: api.dashboard.savePreferences,
    // Not saved, so not what the server has: show that again.
    onError: () => queryClient.invalidateQueries({ queryKey: PREFERENCES_KEY }),
  });
  const save = (change: (current: DashboardPreferences) => DashboardPreferences) => {
    const next = change(queryClient.getQueryData<DashboardPreferences>(PREFERENCES_KEY) ?? DEFAULT_DASHBOARD_PREFERENCES);
    // A fetch still under way would put the old choices back on top.
    void queryClient.cancelQueries({ queryKey: PREFERENCES_KEY });
    queryClient.setQueryData(PREFERENCES_KEY, next);
    mutation.mutate(next);
  };
  return {
    preferences: query.data ?? DEFAULT_DASHBOARD_PREFERENCES,
    ready: !query.isPending,
    /** Whether the server's copy was read: without it, a save would overwrite choices never seen. */
    loaded: query.isSuccess,
    save,
    saveError: mutation.error,
  };
}
