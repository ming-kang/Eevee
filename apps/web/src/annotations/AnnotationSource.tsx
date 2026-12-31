import type { Annotation, ProjectId } from "@eevee/protocol";
import { projectFileRoots } from "@eevee/protocol";
import { annotationLink } from "../lib/annotation-route.ts";
import { useProjects } from "../store/projects-store.ts";
import { useLabels } from "../surfaces/files/labels.ts";

export function useAnnotationLink(projectId: ProjectId, item?: Annotation) {
  const { projects } = useProjects();
  const t = useLabels();
  if (!item) return;
  const project =
    item.source?.kind === "file" ? projects.find((p) => p.id === projectId) : undefined;
  const roots = project ? projectFileRoots(project) : undefined;
  return annotationLink(projectId, item, roots, t.projectFiles);
}

type Source = NonNullable<ReturnType<typeof annotationLink>>;

export function AnnotationSource({ link }: { link: Source }) {
  const { file } = link;
  if (!file) return <span>{link.label}</span>;
  return (
    <span className="an-source">
      {file.prefix && <bdi>{file.prefix}</bdi>}
      {file.directory && <bdi className="an-dir">{file.directory}</bdi>}
      <bdi>{file.name}</bdi>
      {file.position && <bdi className="an-position">{file.position}</bdi>}
    </span>
  );
}
