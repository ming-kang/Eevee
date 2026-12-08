const avatars = import.meta.glob<string>("./assets/avatar/*.svg", {
  eager: true,
  query: "?url",
  import: "default",
});
const logos = import.meta.glob<string>("./assets/logo/*.svg", {
  eager: true,
  query: "?url",
  import: "default",
});

export const characters = Object.entries(avatars).flatMap(([path, avatar]) => {
  const id = path.split("/").at(-1)?.slice(0, -4);
  const logo = logos[path.replace("/avatar/", "/logo/")];
  return id && logo ? [{ id, avatar, logo }] : [];
});

const characterById = new Map(characters.map((item) => [item.id, item]));
const defaultCharacter = characterById.get("eevee");

export function character(id?: string) {
  return (id ? characterById.get(id) : undefined) ?? defaultCharacter;
}
