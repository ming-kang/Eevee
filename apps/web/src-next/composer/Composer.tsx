import { ArrowUp } from "lucide-react";
import { useRef, useState } from "react";
import { pickLabel, useLocale } from "../i18n.ts";
import { client } from "../lib/client.ts";
import type { ComposerProps } from "../surfaces/contracts.ts";
import { errorToast, IconButton } from "../ui/index.ts";
import "./composer.css";

export function Composer({ projectId, active }: ComposerProps) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef<{ text: string; requestId: string } | undefined>(undefined);
  const locale = useLocale();
  const placeholder = pickLabel(locale, "给 Router 发消息", "Message Router");
  async function send() {
    if (!active || busy || !text.trim()) return;
    const input =
      pending.current?.text === text ? pending.current : { text, requestId: crypto.randomUUID() };
    pending.current = input;
    setBusy(true);
    try {
      await client.sendRouterMessage(projectId, input);
      pending.current = undefined;
      setText("");
    } catch (error) {
      errorToast(pickLabel(locale, "发送失败", "Could not send message"), error);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="composer">
      <textarea
        rows={1}
        value={text}
        disabled={!active || busy}
        aria-label={placeholder}
        placeholder={placeholder}
        onChange={(event) => setText(event.currentTarget.value)}
      />
      <IconButton
        aria-label={pickLabel(locale, "发送", "Send")}
        variant="solid"
        loading={busy}
        disabled={!active || !text.trim()}
        onClick={send}
      >
        <ArrowUp size={18} />
      </IconButton>
    </div>
  );
}
