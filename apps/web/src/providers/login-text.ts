import type { ProviderSummary } from "@eevee/protocol";
import type { LocaleKey, Translate } from "../i18n-core.ts";
import type { SelectOption } from "../select-core.ts";

const KNOWN: readonly (readonly [RegExp, LocaleKey])[] = [
  [/^Paste the code/i, "Paste the code shown after you sign in"],
  [/paste the final redirect URL here:$/i, "Or paste the full redirect URL"],
  [/paste .*:$/i, "Or paste the code or redirect URL"],
  [
    /^(?:Complete|Continue) .*in your browser|^A browser window should open/i,
    "Finish signing in on the page that opens",
  ],
  [/^Listening for .*callback/i, "Waiting for you to sign in…"],
  [/^(?:Exchanging authorization code|Finishing sign-in)/i, "Finishing sign-in…"],
  [/^Enabling .*(?:models|access)/i, "Enabling models…"],
  [/^Select .* login method|^Sign in to .*:$/i, "How do you want to sign in?"],
  [/^Browser login|^Sign in with browser/i, "In this browser"],
  [/^Copy code login/i, "In a browser on another device, then copy the code"],
  [/device code/i, "With a device code"],
  [/^GitHub Enterprise URL/i, "GitHub Enterprise address (leave empty for github.com)"],
  [
    /^Requests on the Google AI Ultra plan/i,
    "Google AI Ultra requests follow Google’s Unpaid Services terms: Google may log and review prompts and responses.",
  ],
  [/^Unpaid Services terms/i, "Read the terms"],
];

export function loginText(message: string, t: Translate): string {
  const known = KNOWN.find(([pattern]) => pattern.test(message));
  if (known) return t(known[1]);
  const service = /^Sign in with (.+)$/.exec(message)?.[1];
  return service ? t("Sign in with {service}", { service }) : message;
}

type LoginProvider = Pick<ProviderSummary, "id" | "name" | "configured" | "authMethods">;

export function providerName(provider: Pick<LoginProvider, "id" | "name">, t: Translate) {
  return provider.id === "openai-codex"
    ? t("{provider} (Legacy)", { provider: provider.name })
    : provider.name;
}

export function providerLoginLabel(provider: LoginProvider, t: Translate) {
  const label = provider.authMethods.oauthLabel;
  return label ? loginText(label, t) : t("Sign in to {provider}", { provider: provider.name });
}

export function providerOptions(providers: readonly LoginProvider[], t: Translate): SelectOption[] {
  return [...providers]
    .sort(
      (a, b) =>
        Number(a.id === "openai-codex") - Number(b.id === "openai-codex") ||
        Number(a.configured) - Number(b.configured) ||
        a.name.localeCompare(b.name),
    )
    .map((provider) => {
      const hints = [];
      if (provider.configured) hints.push(t("Configured"));
      if (provider.authMethods.oauth) hints.push(providerLoginLabel(provider, t));
      return {
        value: provider.id,
        label: providerName(provider, t),
        ...(hints.length && { hint: hints.join(" · ") }),
      };
    });
}
