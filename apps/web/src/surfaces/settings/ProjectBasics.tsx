import type { UpdateProjectRequest } from "@eevee/protocol";
import { Pencil } from "lucide-react";
import { useRef, useState } from "react";
import { Button, Dialog, ErrorBanner, pushToast } from "../../ui/index.ts";
import { useTask } from "./forms.tsx";
import { useLabels } from "./labels.ts";
import { type BasicField, basicPatch, type ProjectForm } from "./project.ts";
import { useProjectLabels } from "./project-labels.ts";

type Commit = (base: ProjectForm, patch: UpdateProjectRequest) => Promise<void>;

function BasicDialog({
  field,
  saved,
  onClose,
  commit,
}: {
  field: BasicField;
  saved: ProjectForm;
  onClose: () => void;
  commit: Commit;
}) {
  const t = useLabels();
  const p = useProjectLabels();
  const task = useTask();
  const [base] = useState(saved);
  const [text, setText] = useState(base[field]);
  const input = useRef<HTMLInputElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const isTitle = field === "title";
  const title = isTitle ? p.name : p.instructions;
  const patch = basicPatch(base, field, text);
  const changed = Object.keys(patch).length > 0;
  function save() {
    if (!changed) return;
    void task.run(async () => {
      await commit(base, patch);
      pushToast({ tone: "success", title: t.saved });
      onClose();
    });
  }
  const props = { className: "st-field", "aria-label": title, value: text, disabled: task.busy };
  return (
    <Dialog
      open
      title={title}
      className="st-project-dialog"
      initialFocusRef={isTitle ? input : textarea}
      onClose={() => {
        if (!task.busy) onClose();
      }}
      footer={
        <>
          <Button disabled={task.busy} onClick={onClose}>
            {t.cancel}
          </Button>
          <Button variant="solid" disabled={!changed} loading={task.busy} onClick={save}>
            {t.save}
          </Button>
        </>
      }
    >
      {isTitle ? (
        <>
          <input
            {...props}
            required
            ref={input}
            name="projectTitle"
            onChange={(event) => setText(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) save();
            }}
          />
          {!text.trim() && (
            <p role="alert" className="st-warning">
              {p.required}
            </p>
          )}
        </>
      ) : (
        <textarea
          {...props}
          rows={9}
          name="sharedInstructions"
          ref={textarea}
          onChange={(event) => setText(event.currentTarget.value)}
        />
      )}
      {task.error != null && <ErrorBanner title={t.saveFailed} error={task.error} />}
    </Dialog>
  );
}

export function ProjectBasics({
  saved,
  commit,
  disabled,
}: {
  saved: ProjectForm;
  commit: Commit;
  disabled: boolean;
}) {
  const p = useProjectLabels();
  const [field, setField] = useState<BasicField>();
  return (
    <>
      {(["title", "instructions"] as const).map((key) => {
        const label = key === "title" ? p.name : p.instructions;
        return (
          <button
            key={key}
            className="st-project-basic"
            type="button"
            aria-label={`${p.edit} ${label}`}
            aria-haspopup="dialog"
            aria-disabled={disabled || undefined}
            onClick={(event) => {
              if (disabled) return;
              event.currentTarget.focus({ preventScroll: true });
              setField(key);
            }}
          >
            <span>{label}</span>
            <bdi>{saved[key] || p.empty}</bdi>
            <Pencil size={15} />
          </button>
        );
      })}
      {field && (
        <BasicDialog
          field={field}
          saved={saved}
          commit={commit}
          onClose={() => setField(undefined)}
        />
      )}
    </>
  );
}
