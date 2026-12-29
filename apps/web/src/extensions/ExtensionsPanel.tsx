import type { ProjectId } from "@eevee/protocol";
import { McpPanel } from "./McpPanel.tsx";
import { SkillsPanel } from "./SkillsPanel.tsx";
import "./extensions.css";

export function ExtensionsPanel({
  active,
  section,
  projectId,
}: {
  active: boolean;
  section: "skills" | "mcp";
  projectId?: ProjectId;
}) {
  if (!active) return null;
  return section === "skills" ? (
    <SkillsPanel inProject={!!projectId} />
  ) : (
    <McpPanel inProject={!!projectId} />
  );
}
