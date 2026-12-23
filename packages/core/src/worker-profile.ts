import type { Models } from "@earendil-works/pi-ai";
import type { ModelProfile } from "@eevee/protocol";
import { ProjectError } from "./errors.ts";

export function resolveWorkerProfile(
  profiles: readonly ModelProfile[],
  requested: string | undefined,
  models: Models,
): ModelProfile {
  if (profiles.length === 0) {
    throw new ProjectError(
      "model_unconfigured",
      "No Worker profile has a model. Ask the user to choose one in Settings → Models.",
      { params: { role: "Worker" } },
    );
  }
  const id = requested?.trim();
  const available = `Available profiles: ${profiles.map((profile) => profile.id).join(", ")}.`;
  if (!id) throw new ProjectError("invalid_request", `Choose a Worker profile. ${available}`);
  const profile =
    profiles.find((entry) => entry.id === id) ??
    profiles.find((entry) => entry.id.toLowerCase() === id.toLowerCase());
  if (!profile)
    throw new ProjectError("invalid_request", `Unknown model profile "${id}". ${available}`);
  const { provider, modelId } = profile.model;
  if (models.getModel(provider, modelId) === undefined) {
    throw new ProjectError(
      "invalid_request",
      `Model profile "${profile.id}" references unknown model ${provider}/${modelId}.`,
    );
  }
  return profile;
}
