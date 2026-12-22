import { subscribe, unsubscribe } from "node:diagnostics_channel";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { renderSignInPage } from "@eevee/mcp";

const REQUEST_START = "http.server.request.start";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

type RequestStart = {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly server: Server;
};

function loopbackCallback(authUrl: string): URL | undefined {
  if (!URL.canParse(authUrl)) return undefined;
  return [...new URL(authUrl).searchParams.values()]
    .filter((value) => URL.canParse(value))
    .map((value) => new URL(value))
    .find(({ protocol, hostname }) => protocol === "http:" && LOOPBACK_HOSTS.has(hostname));
}

function answers(callback: URL, { request, server }: RequestStart): boolean {
  const address = server.address();
  const target = request.url ?? "/";
  return (
    address !== null &&
    typeof address === "object" &&
    address.port === Number(callback.port) &&
    URL.canParse(target, callback) &&
    new URL(target, callback).pathname === callback.pathname
  );
}

// Pi serves the page the browser lands on and offers no option to change it.
export function replaceCallbackPage(authUrl: string): () => void {
  const callback = loopbackCallback(authUrl);
  if (!callback) return () => {};
  const onRequest = (message: unknown) => {
    const start = message as RequestStart;
    if (!answers(callback, start)) return;
    const { response } = start;
    const end = response.end.bind(response);
    response.end = (() =>
      end(
        renderSignInPage(response.statusCode === 200 ? { ok: true } : { ok: false, message: "" }),
      )) as typeof response.end;
  };
  subscribe(REQUEST_START, onRequest);
  return () => {
    unsubscribe(REQUEST_START, onRequest);
  };
}
