import {
  type ProviderDetail,
  providerBaseUrlPlaceholder,
  validateProviderBaseUrlCode,
} from "@eevee/protocol";

export function baseExample(api?: string) {
  switch (api) {
    case "openai-responses":
    case "openai-completions":
      return "https://demo.invalid/v1";
    case "anthropic-messages":
    case "mistral-conversations":
    case "pi-messages":
      return "https://demo.invalid";
    case "openai-codex-responses":
      return "https://demo.invalid/backend-api";
    case "google-interactions":
      return "https://demo.invalid/v1beta";
    default:
      return providerBaseUrlPlaceholder(api);
  }
}

export function validBaseUrl(url: string) {
  return /^https?:\/\//i.test(url) && !/[@?#\\\s]/.test(url) && !validateProviderBaseUrlCode(url);
}

export function requestPreview(raw: string, api?: string, provider?: ProviderDetail) {
  if (provider?.kind === "builtin" || !validBaseUrl(raw)) return;
  const url = new URL(raw);
  const base = url.origin + url.pathname.replace(/\/+$/, "");
  switch (api) {
    case "openai-responses":
      return `${base}/responses`;
    case "openai-completions":
      return `${base}/chat/completions`;
    case "anthropic-messages":
      return `${base}/v1/messages`;
    case "mistral-conversations":
      return `${base}/v1/chat/completions`;
    case "pi-messages":
      return `${base}/messages`;
    case "google-interactions":
      return `${base}/interactions:createPerUserQuota`;
    case "openai-codex-responses":
      if (base.endsWith("/codex/responses")) return base;
      return `${base}${base.endsWith("/codex") ? "" : "/codex"}/responses`;
  }
}

const rules: [string, string, ...string[]][] = [
  ["api.openai.com", "OpenAI", "openai-responses", "openai-completions"],
  ["api.anthropic.com", "Anthropic", "anthropic-messages"],
  ["generativelanguage.googleapis.com", "Google AI", "google-generative-ai"],
  ["aiplatform.googleapis.com", "Google Vertex", "google-vertex"],
  ["api.deepseek.com", "DeepSeek", "openai-completions"],
  ["api.moonshot.cn", "Moonshot", "openai-completions"],
  ["api.moonshot.ai", "Moonshot", "openai-completions"],
  ["dashscope.aliyuncs.com", "Alibaba Cloud", "openai-completions"],
  ["api.x.ai", "xAI", "openai-completions"],
  ["openrouter.ai", "OpenRouter", "openai-completions"],
  ["api.groq.com", "Groq", "openai-completions"],
  ["api.mistral.ai", "Mistral", "mistral-conversations"],
  ["api.cerebras.ai", "Cerebras", "openai-completions"],
  ["api.together.xyz", "Together", "openai-completions"],
];

export function slug(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function presetForUrl(raw: string, apis: readonly string[], taken: ReadonlySet<string>) {
  const host = URL.canParse(raw) ? new URL(raw).hostname.toLowerCase() : "";
  const rule = rules.find(([domain]) => host === domain || host.endsWith(`.${domain}`));
  const short = host.replace(/^(api|www)\./, "");
  const label = rule?.[1] ?? "";
  const base = slug(label || (/^[\d.]+$/.test(short) ? short : (short.split(".")[0] ?? "")));
  const api = rule?.slice(2).find((api) => apis.includes(api)) ?? "";
  return { id: availableId(base, taken), name: label, api };
}

export function availableId(base: string, taken: ReadonlySet<string>) {
  if (!taken.has(base)) return base;
  let id = `${base}-custom`;
  for (let n = 2; taken.has(id); n++) id = `${base}-custom-${n}`;
  return id;
}
