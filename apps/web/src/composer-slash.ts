export type SlashCommand = {
  token: string;
  description: string;
  argumentHint?: string;
};

export function slashQuery(text: string, cursor: number): string | undefined {
  return cursor === text.length ? /^[/／、]([^\s/]*)$/.exec(text)?.[1] : undefined;
}

export function filterSlashCommands(
  commands: readonly SlashCommand[],
  query: string,
): SlashCommand[] {
  const needle = query.toLowerCase();
  if (!needle) return commands.slice(0, 20);
  return commands
    .flatMap((command) => {
      const name = command.token.slice(1).toLowerCase();
      const skillName = name.startsWith("skill:") ? name.slice(6) : name;
      const rank =
        name === needle
          ? 0
          : name.startsWith(needle)
            ? 1
            : skillName.startsWith(needle)
              ? 2
              : name.includes(needle)
                ? 3
                : command.description.toLowerCase().includes(needle)
                  ? 4
                  : undefined;
      return rank === undefined ? [] : [{ command, rank }];
    })
    .sort((a, b) => a.rank - b.rank)
    .slice(0, 20)
    .map(({ command }) => command);
}

export function compactInvocation(text: string): { instructions?: string } | undefined {
  const match = /^\/compact(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return undefined;
  return match[1] ? { instructions: match[1] } : {};
}
