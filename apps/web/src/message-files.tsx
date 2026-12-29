import { TicketId } from "@eevee/protocol";
import { FileText } from "lucide-react";
import { addressOf, ticketAddress } from "./address.ts";
import { copyText } from "./copy-text.ts";
import { useI18n } from "./i18n.tsx";
import { type FileChip, messageAttachments } from "./message-attachments.ts";
import { AttachmentGallery } from "./message-images.tsx";
import { userReferenceKey } from "./message-references.ts";
import { PlaceLink } from "./place-link.tsx";
import { type RichMarkdownEnv, useRichMarkdown } from "./rich-markdown.tsx";
import { TextPreviewCard } from "./text-preview.tsx";
import type { Prose } from "./transcript.ts";

function FileAction({ chip, rich }: { chip: FileChip; rich: RichMarkdownEnv }) {
  const { t } = useI18n();
  const label = (
    <>
      <FileText aria-hidden="true" />
      <span className="truncate">{chip.name}</span>
      {chip.sizeLabel && (
        <span className="shrink-0 text-subtle" data-find-skip>
          {chip.sizeLabel}
        </span>
      )}
    </>
  );
  switch (chip.action) {
    case "view-text":
      return <TextPreviewCard source={chip} />;
    case "download":
      return (
        <a href={chip.href} download={chip.name} title={`${t("Download file")} · ${chip.name}`}>
          {label}
        </a>
      );
    case "open-file":
      return (
        <PlaceLink
          href={addressOf(chip.ref, rich.projectId)}
          title={`${chip.ref.workspace} · ${chip.ref.path}`}
          open={() => rich.openFileRef(chip.ref)}
        >
          {label}
        </PlaceLink>
      );
    case "copy-path":
      return (
        <button
          type="button"
          title={`${t("Copy path")} · ${chip.path}`}
          aria-label={`${t("Copy path")} · ${chip.name}`}
          onClick={() => void copyText(chip.path, "Copied")}
        >
          {label}
        </button>
      );
  }
}

export function MessageReferences({
  item,
}: {
  item: Pick<Prose, "references" | "images" | "pastes">;
}) {
  const rich = useRichMarkdown();
  const { t } = useI18n();
  const { images, files } = messageAttachments(item, rich?.projectId, (number) =>
    t("Image {number}", { number }),
  );
  const tags = item.references?.filter((reference) => !reference.file || !rich);
  return (
    <>
      {!!tags?.length && (
        <ul className="message-reference-tags">
          {tags.map((tag) => {
            const id = tag.detail;
            return (
              <li key={userReferenceKey(tag)} title={id}>
                {rich && tag.kind === "ticket" && TicketId.is(id) ? (
                  <PlaceLink
                    href={ticketAddress(rich.projectId, { id })}
                    open={() =>
                      rich.openBoardRef({ kind: "ticket", ticketId: id, selection: { id } })
                    }
                  >
                    {tag.label}
                  </PlaceLink>
                ) : (
                  tag.label
                )}
              </li>
            );
          })}
        </ul>
      )}
      <AttachmentGallery images={images} />
      {(!!item.pastes?.length || !!files.length) && (
        <ul className="message-file-chips">
          {item.pastes?.map((paste, index, pastes) => {
            const label = pastes.length > 1 ? `${paste.name} ${index + 1}` : paste.name;
            return (
              <li key={label}>
                <TextPreviewCard source={paste} label={label} />
              </li>
            );
          })}
          {rich &&
            files.map((chip) => (
              <li key={chip.key}>
                <FileAction chip={chip} rich={rich} />
              </li>
            ))}
        </ul>
      )}
    </>
  );
}
