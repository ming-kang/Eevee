type ProviderPreset = {
  readonly name: string;
  readonly slug: string;
  readonly api?: string;
};

type PresetRule = {
  readonly host: string;
  readonly name: string;
  readonly apis: readonly string[];
};

const presets: readonly PresetRule[] = [
  { host: "api.openai.com", name: "OpenAI", apis: ["openai-responses", "openai-completions"] },
  { host: "api.anthropic.com", name: "Anthropic", apis: ["anthropic-messages"] },
  {
    host: "generativelanguage.googleapis.com",
    name: "Google AI",
    apis: ["google-generative-ai"],
  },
  { host: "aiplatform.googleapis.com", name: "Google Vertex", apis: ["google-vertex"] },
  { host: "api.deepseek.com", name: "DeepSeek", apis: ["openai-completions"] },
  { host: "api.moonshot.cn", name: "Moonshot", apis: ["openai-completions"] },
  { host: "api.moonshot.ai", name: "Moonshot", apis: ["openai-completions"] },
  { host: "dashscope.aliyuncs.com", name: "Alibaba Cloud", apis: ["openai-completions"] },
  { host: "api.x.ai", name: "xAI", apis: ["openai-completions"] },
  { host: "openrouter.ai", name: "OpenRouter", apis: ["openai-completions"] },
  { host: "api.groq.com", name: "Groq", apis: ["openai-completions"] },
  { host: "api.mistral.ai", name: "Mistral", apis: ["mistral-conversations"] },
  { host: "api.cerebras.ai", name: "Cerebras", apis: ["openai-completions"] },
  { host: "api.together.xyz", name: "Together", apis: ["openai-completions"] },
];

export function providerSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function hostnameOf(rawUrl: string): string | undefined {
  try {
    return new URL(rawUrl.trim()).hostname.toLowerCase();
  } catch {
    const bare = rawUrl
      .trim()
      .toLowerCase()
      .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
      .split(/[/:?#]/)[0];
    return bare?.includes(".") ? bare : undefined;
  }
}

export function providerPresetForUrl(
  rawUrl: string,
  supportedApis: readonly string[] = [],
  taken?: ReadonlySet<string>,
): ProviderPreset | undefined {
  const host = hostnameOf(rawUrl);
  if (!host) return undefined;
  const rule = presets.find((preset) => host === preset.host || host.endsWith(`.${preset.host}`));
  if (!rule) return undefined;
  const api =
    rule.apis.find((candidate) => supportedApis.includes(candidate)) ??
    (supportedApis.length === 0 ? rule.apis[0] : undefined);
  const base = providerSlug(rule.name);
  let slug = base;
  if (taken?.has(slug)) {
    slug = `${base}-custom`;
    for (let n = 2; taken.has(slug); n++) slug = `${base}-custom-${n}`;
  }
  return {
    name: rule.name,
    slug,
    ...(api ? { api } : {}),
  };
}

export function providerSlugFromUrl(rawUrl: string): string {
  const host = hostnameOf(rawUrl);
  if (!host) return "";
  const name = host.replace(/^(api|www)\./, "");
  const isAddress = /^[\d.]+$/.test(name);
  return providerSlug(isAddress ? name : (name.split(".")[0] ?? ""));
}
