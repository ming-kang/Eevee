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
  let id = base;
  if (taken.has(id)) {
    id = `${base}-custom`;
    for (let n = 2; taken.has(id); n++) id = `${base}-custom-${n}`;
  }
  const api = rule?.slice(2).find((api) => apis.includes(api)) ?? "";
  return { id, name: label, api };
}
