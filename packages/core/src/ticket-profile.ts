import type { Models } from "@earendil-works/pi-ai";
import type { ModelChoice } from "@eevee/agent";
import { ProjectError } from "./errors.ts";
import { type ModelProfileEntry, parseModelSpec } from "./roles.ts";

export type ModelProfileResolver = {
  readonly modelProfileList?: () =>
    | readonly ModelProfileEntry[]
    | Promise<readonly ModelProfileEntry[]>;
  readonly resolveModelProfile?: (
    profileId: string,
  ) => ModelChoice | undefined | Promise<ModelChoice | undefined>;
};

export type ResolvedModelProfile = {
  readonly profileId: string;
  readonly model: ModelChoice;
};

export async function resolveProfileChoice(
  resolver: ModelProfileResolver,
  rawProfile: string,
  models: Models,
): Promise<ResolvedModelProfile> {
  const trimmed = rawProfile.trim();
  if (trimmed === "") {
    throw new ProjectError("invalid_profile", "Model profile must not be empty.");
  }

  if (resolver.resolveModelProfile !== undefined) {
    const resolved = await resolver.resolveModelProfile(trimmed);
    if (resolved !== undefined) {
      if (models.getModel(resolved.provider, resolved.modelId) === undefined) {
        throw new ProjectError(
          "invalid_profile",
          `Model profile "${trimmed}" references unknown model ${resolved.provider}/${resolved.modelId}.`,
        );
      }
      return { profileId: trimmed, model: resolved };
    }
  }

  const list =
    resolver.modelProfileList === undefined ? undefined : await resolver.modelProfileList();
  if (list !== undefined) {
    const matched =
      list.find((entry) => entry.id === trimmed) ??
      list.find((entry) => entry.id.toLowerCase() === trimmed.toLowerCase());
    if (matched !== undefined) {
      if (models.getModel(matched.model.provider, matched.model.modelId) === undefined) {
        throw new ProjectError(
          "invalid_profile",
          `Model profile "${matched.id}" references unknown model ${matched.model.provider}/${matched.model.modelId}.`,
        );
      }
      return { profileId: matched.id, model: matched.model };
    }
  }

  if (trimmed.includes("/")) {
    const parsed = parseModelSpec(trimmed, models);
    if (parsed !== undefined) {
      return { profileId: trimmed, model: parsed };
    }
  }

  if (list !== undefined && list.length > 0) {
    const names = list.map((entry) => entry.id).join(", ");
    throw new ProjectError(
      "invalid_profile",
      `Unknown model profile "${trimmed}". Available profiles: ${names}.`,
    );
  }
  throw new ProjectError("invalid_profile", `Unknown model profile "${trimmed}".`);
}

export async function resolveTicketModelChoice(options: {
  readonly resolver: ModelProfileResolver;
  readonly models?: Models;
  readonly profile?: string;
  readonly model?: ModelChoice;
  readonly defaultModel?: ModelChoice;
}): Promise<{
  readonly profileId?: string;
  readonly model?: ModelChoice;
  readonly hasChange: boolean;
}> {
  let profileId: string | undefined;
  let effectiveModel: ModelChoice | undefined = options.defaultModel;

  if (options.profile !== undefined) {
    if (options.models === undefined) {
      throw new ProjectError(
        "invalid_profile",
        "Model catalog is unavailable for profile resolution.",
      );
    }
    const resolved = await resolveProfileChoice(options.resolver, options.profile, options.models);
    profileId = resolved.profileId;
    effectiveModel = resolved.model;
  }

  if (options.model !== undefined) {
    if (
      options.models !== undefined &&
      options.models.getModel(options.model.provider, options.model.modelId) === undefined
    ) {
      throw new ProjectError(
        "invalid_model",
        `Unknown model ${options.model.provider}/${options.model.modelId}.`,
      );
    }
    effectiveModel = options.model;
  }

  return {
    ...(profileId === undefined ? {} : { profileId }),
    ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
    hasChange: options.profile !== undefined || options.model !== undefined,
  };
}
