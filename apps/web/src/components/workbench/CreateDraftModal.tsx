import { Button, Field, Input, Modal, TextArea } from "@earendil-works/elanor-react";
import type { ProjectId, TicketView } from "@eevee/protocol";
import { type FormEvent, useEffect, useState } from "react";
import { api } from "../../lib/api.ts";
import { useI18n } from "../../lib/i18n.ts";
import { showToast } from "../../lib/toasts.ts";

export function CreateDraftModal({
  open,
  projectId,
  onOpenChange,
  onCreated,
}: {
  readonly open: boolean;
  readonly projectId: ProjectId | undefined;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCreated: (ticket: TicketView) => void;
}) {
  const { t } = useI18n();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (!open) {
      setTitle("");
      setBody("");
      setError(undefined);
    }
  }, [open]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!projectId) return;
    const trimmed = title.trim();
    if (!trimmed) {
      setError(t("ticket.draft.titleRequired"));
      return;
    }
    setSubmitting(true);
    setError(undefined);
    try {
      const res = await api.createTicket(projectId, {
        title: trimmed,
        ...(body.trim() ? { body } : {}),
      });
      showToast(t("ticket.createdToast", { ticketId: res.ticket.ticket.id }));
      onCreated(res.ticket);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal.Root open={open} onOpenChange={onOpenChange}>
      <Modal.Portal>
        <Modal.Backdrop />
        <Modal.Viewport>
          <Modal.Popup className="ev-project-create-dialog">
            <Modal.Title>{t("ticket.newDraft")}</Modal.Title>
            <form onSubmit={(event) => void handleSubmit(event)} className="ev-form-stack">
              <Modal.Body className="ev-editor-body">
                <div className="ev-form-stack">
                  {error && <div className="ev-error-banner">{error}</div>}
                  <Field.Root>
                    <Field.Label>{t("ticket.field.title")}</Field.Label>
                    <Input
                      type="text"
                      value={title}
                      onValueChange={(next) => {
                        setTitle(next);
                        if (error) setError(undefined);
                      }}
                      placeholder={t("ticket.field.titlePlaceholder")}
                      autoFocus
                    />
                  </Field.Root>
                  <Field.Root>
                    <Field.Label>{t("ticket.field.body")}</Field.Label>
                    <TextArea
                      rows={6}
                      value={body}
                      onValueChange={setBody}
                      placeholder={t("ticket.field.bodyPlaceholder")}
                    />
                  </Field.Root>
                </div>
              </Modal.Body>
              <Modal.Actions className="ev-editor-actions">
                <Modal.Close
                  render={
                    <Button type="button" hierarchy="secondary">
                      {t("common.cancel")}
                    </Button>
                  }
                />
                <Button
                  type="submit"
                  hierarchy="primary"
                  disabled={!title.trim()}
                  pending={submitting}
                >
                  {t("common.create")}
                </Button>
              </Modal.Actions>
            </form>
          </Modal.Popup>
        </Modal.Viewport>
      </Modal.Portal>
    </Modal.Root>
  );
}
