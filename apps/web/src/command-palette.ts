type SearchableCommand = {
  label: string;
  group: string;
  keywords?: string;
};

function fuzzyWord(haystack: string, word: string) {
  let position = 0;
  for (const char of word) {
    const index = haystack.indexOf(char, position);
    if (index < 0) return false;
    position = index + char.length;
  }
  return true;
}

export function filterCommands<T extends SearchableCommand>(items: readonly T[], query: string) {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return items.filter(({ label, group, keywords }) => {
    const fields = [label.toLowerCase(), group.toLowerCase(), keywords?.toLowerCase() ?? ""];
    return words.every((word) => fields.some((field) => fuzzyWord(field, word)));
  });
}
