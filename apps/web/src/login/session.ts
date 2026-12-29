import type { AuthType, LoginAuthEvent, LoginPromptEvent } from "@eevee/protocol";
import type { EeveeClient } from "@eevee/protocol/client";

export type LoginApi = Pick<
  EeveeClient,
  "startProviderLogin" | "streamLoginSession" | "submitLoginInput" | "cancelLoginSession"
>;

export type Prompt = { prompt: LoginPromptEvent; submit: (value: string) => Promise<void> };

export function loginUrl(raw: string) {
  if (!/^https?:\/\//i.test(raw) || !URL.canParse(raw)) return;
  const url = new URL(raw);
  if (url.username || url.password) return;
  if (url.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    return url;
}

export async function watchLogin({
  api,
  id,
  type,
  signal,
  auth,
  ask,
  cancelFailed,
}: {
  api: LoginApi;
  id: string;
  type: AuthType;
  signal: AbortSignal;
  auth: (event: LoginAuthEvent) => void;
  ask: (prompt: Prompt) => void;
  cancelFailed: (error: unknown) => void;
}) {
  await Promise.resolve();
  if (signal.aborted) return false;
  // A late creation response still supplies the ID needed to cancel the server session.
  const { sessionId } = await api.startProviderLogin(id, { type });
  let ended = false;
  try {
    if (signal.aborted) return false;
    for await (const frame of api.streamLoginSession(id, sessionId, { signal })) {
      if (signal.aborted) return false;
      switch (frame.type) {
        case "complete":
          ended = true;
          return true;
        case "error":
          ended = true;
          throw frame.error;
        case "auth":
          auth(frame.event);
          break;
        case "prompt": {
          const { prompt } = frame;
          ask({
            prompt,
            async submit(value) {
              signal.throwIfAborted();
              await api.submitLoginInput(
                id,
                sessionId,
                { promptId: prompt.promptId, value },
                signal,
              );
            },
          });
        }
      }
    }
    return false;
  } finally {
    if (!ended) await api.cancelLoginSession(id, sessionId).catch(cancelFailed);
  }
}
