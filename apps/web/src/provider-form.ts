import type { ProviderDetail, UpsertProviderRequest } from "@eevee/protocol";

type ProviderFormSource = Pick<ProviderDetail, "name" | "baseUrl" | "api" | "config"> & {
  models: readonly Pick<ProviderDetail["models"][number], "baseUrl" | "api">[];
};

export function providerFields(provider?: ProviderFormSource) {
  return {
    name: provider?.config?.name ?? provider?.name ?? "",
    baseUrl: provider?.config?.baseUrl ?? provider?.baseUrl ?? "",
    api: provider?.config?.api ?? provider?.api ?? "",
  };
}

export function modelDefaultPlaceholder(provider: ProviderFormSource, field: "baseUrl" | "api") {
  const value = provider.models[0]?.[field];
  return value && provider.models.every((model) => model[field] === value)
    ? `Override model default: ${value}`
    : "Set provider override";
}

type Fields = ReturnType<typeof providerFields>;

export function providerFieldPatch(fields: Fields, original?: Fields): UpsertProviderRequest {
  const input: UpsertProviderRequest = {};
  for (const field of ["name", "baseUrl", "api"] as const) {
    const value = fields[field].trim();
    if (value !== original?.[field].trim()) input[field] = value || null;
  }
  return input;
}
