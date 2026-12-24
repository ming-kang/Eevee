import { useEffect, useRef, useState } from "react";
import type { LocaleKey } from "./i18n-core.ts";
import { showError, showToast } from "./toast.ts";

const FEEDBACK_MS = 1500;

async function write(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    showError("Copy failed");
    return false;
  }
}

export async function copyText(text: string, done: LocaleKey, message?: string) {
  if (await write(text)) showToast(done, message);
}

export function useCopyText() {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  async function copy(text: string) {
    clearTimeout(timer.current);
    const written = await write(text);
    setCopied(written);
    if (written) timer.current = setTimeout(() => setCopied(false), FEEDBACK_MS);
  }
  return { copied, copy };
}
