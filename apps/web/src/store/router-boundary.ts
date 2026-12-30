import type { TreePage, TreeQuery } from "@eevee/protocol";

export async function earlierDialogue(
  read: (query: TreeQuery) => Promise<TreePage>,
  conversationId: number,
  before: number,
) {
  const sources = ["user", "assistant", "worker"] as const;
  const pages = await Promise.all(
    sources.map((source) => read({ mode: "all", source, before, limit: 1 })),
  );
  let latest: number | undefined;
  for (const page of pages) {
    if (page.conversationId !== conversationId) continue;
    for (const row of page.rows) {
      if (row.entryId < before && row.entryId > (latest ?? 0)) latest = row.entryId;
    }
  }
  return latest;
}
