import { memo } from "react";
import { character } from "./characters.ts";

export const ProjectAvatar = memo(function ProjectAvatar({
  icon,
  logo = false,
}: {
  icon?: string;
  logo?: boolean;
}) {
  const image = character(icon);
  return image ? (
    <img className="project-avatar" src={logo ? image.logo : image.avatar} alt="" />
  ) : null;
});
