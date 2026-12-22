import { conversationMarkdown, readConversation } from "./conversation-export.ts";
import type { Translate } from "./i18n-core.ts";
import { showError, showToast } from "./toast.tsx";
import type { ReadEntries } from "./transcript-history.ts";

export async function copyConversation(read: ReadEntries, t: Translate) {
  let empty = false;
  const markdown = readConversation(read).then((items) => {
    const text = conversationMarkdown(items, t);
    empty = !text;
    if (empty) throw new Error("Nothing to copy");
    return text;
  });
  try {
    if (typeof ClipboardItem === "undefined") await navigator.clipboard.writeText(await markdown);
    else
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": markdown.then((text) => new Blob([text], { type: "text/plain" })),
        }),
      ]);
    showToast("Conversation copied");
  } catch {
    if (empty) showToast("This conversation is empty");
    else showError("Copy failed");
  }
}
