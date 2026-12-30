import type { Annotation, ProjectId } from "@eevee/protocol";
import { annotationLink } from "../lib/annotation-route.ts";
import { useProjects } from "../store/projects-store.ts";

export function useAnnotationLink(projectId: ProjectId, item?: Annotation) {
  const { projects } = useProjects();
  if (!item) return;
  const roots =
    item.source?.kind === "file"
      ? projects.find((project) => project.id === projectId)?.workspaces
      : undefined;
  return annotationLink(projectId, item, roots);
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
