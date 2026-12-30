import { McpPanel } from "./McpPanel.tsx";
import { SkillsPanel } from "./SkillsPanel.tsx";
import "./extensions.css";

export function ExtensionsPanel({
  active,
  section,
}: {
  active: boolean;
  section: "skills" | "mcp";
}) {
  if (!active) return null;
  return section === "skills" ? <SkillsPanel /> : <McpPanel />;
}
