import type { ProviderSummary, ReadinessIssue } from "@eevee/protocol";

export function providerStep(provider: ProviderSummary, unauthenticated: ReadonlySet<string>) {
  return provider.configured && !unauthenticated.has(provider.id) ? "connected" : "authenticate";
}

export function managed(p: ProviderSummary) {
  return !!(p.configured || p.hasConfigOverride || p.kind === "custom");
}

export function providerMatches(providers: ProviderSummary[], query: string) {
  const term = query.trim().toLowerCase();
  const rank = (p: ProviderSummary) => {
    const names = [p.id, p.name, p.authMethods.oauthLabel, p.authMethods.oauthName].map(
      (s) => s?.toLowerCase() ?? "",
    );
    if (!term) return 0;
    if (names.includes(term)) return 0;
    if (names.some((s) => s.startsWith(term))) return 1;
    return names.some((s) => s.includes(term)) ? 2 : 3;
  };
  return providers
    .filter((p) => p.kind !== "custom" && rank(p) < 3)
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        Number(managed(a)) - Number(managed(b)) ||
        a.name.localeCompare(b.name),
    );
}

export function modelIssues(issues: ReadinessIssue[]) {
  const providers = new Map<string, ReadinessIssue[]>();
  const other: ReadinessIssue[] = [];
  const unauthenticated = new Set<string>();
  for (const issue of issues) {
    if (issue.area !== "auth" && issue.area !== "router_model" && issue.area !== "worker_model")
      continue;
    const id = issue.provider ?? issue.params?.provider;
    if (typeof id !== "string" || !id) {
      other.push(issue);
      continue;
    }
    if (issue.area === "auth") unauthenticated.add(id);
    const group = providers.get(id) ?? [];
    if (
      !group.some(
        (previous) =>
          previous.code === issue.code &&
          (issue.area === "auth" || previous.params?.model === issue.params?.model),
      )
    )
      group.push(issue);
    providers.set(id, group);
  }
  return { providers, other, unauthenticated };
}
