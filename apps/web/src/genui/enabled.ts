import { api, invalidateQueryCache, useQuery } from "../api.ts";

const cacheKey = "settings:genui";

export function useGenuiEnabled(): boolean | undefined {
  const { data, error } = useQuery(api.getSettings, 0, true, { cacheKey });
  if (data) return data.genui !== false;
  return error ? false : undefined;
}

export const refreshGenuiEnabled = () => invalidateQueryCache(cacheKey);

export async function saveGenuiEnabled(genui: boolean) {
  await api.patchSettings({ genui });
  refreshGenuiEnabled();
}
