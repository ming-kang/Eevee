import { Button, SegmentedControl } from "@earendil-works/elanor-react";
import type { ProjectSummary } from "@eevee/protocol";
import { useState } from "react";
import { useI18n } from "../lib/i18n.ts";
import { MemoryForestTab } from "./memory/MemoryForestTab.tsx";
import { ProjectNotesTab } from "./memory/ProjectNotesTab.tsx";

type MemoryTab = "forest" | "notes";

export function MemoryPage({
  project,
  onBackToRouter,
  onProjectUpdated,
  onOpenMemorySettings,
}: {
  readonly project: ProjectSummary;
  readonly onBackToRouter: () => void;
  readonly onProjectUpdated: (project: ProjectSummary) => void;
  readonly onOpenMemorySettings: () => void;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<MemoryTab>("forest");

  const headerLead = (
    <div className="ev-stage-header-lead">
      <Button hierarchy="tertiary" density="compact" onClick={onBackToRouter}>
        {t("nav.router")}
      </Button>
      <span className="ev-breadcrumb-sep" aria-hidden="true">
        /
      </span>
      <h1 className="ev-page-title">{t("project.tab.memory")}</h1>
      <SegmentedControl.Root
        className="ev-memory-header-tabs"
        density="compact"
        value={[tab]}
        onValueChange={(values) => {
          const next = values[0];
          if (next === "forest" || next === "notes") setTab(next);
        }}
      >
        <SegmentedControl.Item value="forest">{t("memory.tab.forest")}</SegmentedControl.Item>
        <SegmentedControl.Item value="notes">{t("memory.tab.notes")}</SegmentedControl.Item>
      </SegmentedControl.Root>
    </div>
  );

  return (
    <section className="ev-page">
      {tab === "forest" ? (
        <MemoryForestTab
          projectId={project.id}
          headerLead={headerLead}
          onOpenMemorySettings={onOpenMemorySettings}
        />
      ) : (
        <ProjectNotesTab
          project={project}
          headerLead={headerLead}
          onProjectUpdated={onProjectUpdated}
        />
      )}
    </section>
  );
}
