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

export function character(id?: string) {
  return (
    characters.find((item) => item.id === id) ?? characters.find((item) => item.id === "eevee")
  );
}
