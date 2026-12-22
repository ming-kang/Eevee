import type { LocaleKey, Translate } from "../i18n-core.ts";

const KNOWN: readonly (readonly [RegExp, LocaleKey])[] = [
  [/^Paste the code/i, "Paste the code shown after you sign in"],
  [/paste .*:$/i, "If the browser is on another machine, paste the code or the final address here"],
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
  return known ? t(known[1]) : message;
}
