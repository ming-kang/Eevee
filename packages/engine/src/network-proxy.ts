import { setGlobalProxyFromEnv } from "node:http";
import { deepEqualJson, isValidProxyUrl, type NetworkProxy } from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "::1"];
const PROXY_ENV_NAMES = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
] as const;

export type ProxyEnvironment = Readonly<Record<string, string>>;

function splitNoProxy(value: string | undefined): string[] {
  return value?.split(/[\s,]+/).filter((entry) => entry !== "") ?? [];
}

export function normalizeNetworkProxy(proxy: NetworkProxy): NetworkProxy {
  const url = proxy.url.trim();
  if (!isValidProxyUrl(url)) {
    throw new EngineError(
      400,
      "invalid_proxy",
      "Proxy URL must be an http:// or https:// URL with a host and no path",
    );
  }
  const noProxy = splitNoProxy(proxy.noProxy).join(",");
  return { url, ...(noProxy === "" ? {} : { noProxy }) };
}

export function proxyEnvironment(proxy: NetworkProxy | undefined): ProxyEnvironment {
  if (proxy === undefined) return {};
  const noProxy = [...new Set([...LOOPBACK_HOSTS, ...splitNoProxy(proxy.noProxy)])].join(",");
  return {
    HTTP_PROXY: proxy.url,
    HTTPS_PROXY: proxy.url,
    NO_PROXY: noProxy,
    http_proxy: proxy.url,
    https_proxy: proxy.url,
    no_proxy: noProxy,
  };
}

export type ProcessNetworkProxy = {
  environment(): ProxyEnvironment;
  refresh(): void;
  dispose(): void;
};

type AppliedProxy = {
  readonly environment: ProxyEnvironment;
  readonly previousEnv: Readonly<Record<string, string | undefined>>;
  readonly restoreAgents: () => void;
};

export function bindProcessNetworkProxy(
  read: () => NetworkProxy | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ProcessNetworkProxy {
  let applied: AppliedProxy | undefined;

  const release = () => {
    if (applied === undefined) return;
    applied.restoreAgents();
    for (const name of PROXY_ENV_NAMES) {
      const value = applied.previousEnv[name];
      if (value === undefined) delete env[name];
      else env[name] = value;
    }
    applied = undefined;
  };

  const refresh = () => {
    const next = proxyEnvironment(read());
    if (deepEqualJson(next, applied?.environment ?? {})) return;
    release();
    if (Object.keys(next).length === 0) return;
    const previousEnv = Object.fromEntries(PROXY_ENV_NAMES.map((name) => [name, env[name]]));
    Object.assign(env, next);
    applied = { environment: next, previousEnv, restoreAgents: setGlobalProxyFromEnv(next) };
  };

  refresh();
  return { environment: () => applied?.environment ?? {}, refresh, dispose: release };
}
