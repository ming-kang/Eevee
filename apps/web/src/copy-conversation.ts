import { conversationMarkdown, readConversation } from "./conversation-export.ts";
import { loadReplyReader, plainReply } from "./genui/readable.ts";
import type { Locale, Translate } from "./i18n-core.ts";
import { showError, showToast } from "./toast.ts";
import type { ReadEntries } from "./transcript-history.ts";

export async function copyConversation(
  read: ReadEntries,
  t: Translate,
  { locale, genui }: { readonly locale: Locale; readonly genui: boolean },
) {
  let empty = false;
  const markdown = readConversation(read).then(async (items) => {
    const replies = items.flatMap((item) => (item.kind === "assistant" ? [item.text] : []));
    const reader = genui ? await loadReplyReader(replies, locale, t) : plainReply;
    const text = conversationMarkdown(items, t, reader);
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
