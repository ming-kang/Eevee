import { type AssistantMessage, lazyStream, type Models } from "@earendil-works/pi-ai";
import { estimateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";

import { providerContext, streamWithSummaries } from "./public-summary.ts";

const LOCAL_OVERFLOW = "Estimated input exceeds the context window";

export function isLocalOverflow(message: AssistantMessage): boolean {
  return (
    message.stopReason === "error" && message.errorMessage?.startsWith(LOCAL_OVERFLOW) === true
  );
}

export function guardRequestWindow(models: Models): Models {
  const stream: Models["streamSimple"] = (model, input, options) => {
    const limit = model.contextWindow;
    if (Number.isSafeInteger(limit) && limit > 0) {
      const { tokens, lastUsageIndex } = estimateContextTokens(input.messages);
      // A previous request's usage can describe a different prefix after compaction.
      if (
        tokens > limit &&
        (lastUsageIndex === null ||
          input.messages.reduce((n, message) => n + estimateMessageTokens(message), 0) > limit)
      ) {
        return lazyStream(
          model,
          async () => {
            throw new Error(
              `${LOCAL_OVERFLOW} (${limit} tokens). Shorten the input or choose a larger model.`,
            );
          },
          undefined,
          options?.signal,
        );
      }
    }
    return streamWithSummaries(models, model, input, options);
  };
  const completeSimple: Models["completeSimple"] = (model, input, options) =>
    models.completeSimple(model, providerContext(input), options);
  const rawStream: Models["stream"] = (model, input, options) =>
    models.stream(model, providerContext(input), options);
  const complete: Models["complete"] = (model, input, options) =>
    models.complete(model, providerContext(input), options);
  return new Proxy(models, {
    get(target, key) {
      if (key === "streamSimple") return stream;
      if (key === "completeSimple") return completeSimple;
      if (key === "stream") return rawStream;
      if (key === "complete") return complete;
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
