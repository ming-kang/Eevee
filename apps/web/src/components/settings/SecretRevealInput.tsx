import { Button, Input } from "@earendil-works/elanor-react";
import { type ClipboardEvent, type ReactNode, useState } from "react";
import { useI18n } from "../../lib/i18n.ts";
import { buildSecretInputAttrs } from "./provider-utils.ts";

export type SecretRevealInputProps = {
  readonly id?: string;
  readonly value: string;
  readonly onValueChange: (value: string) => void;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly revealed?: boolean;
  readonly onRevealedChange?: (revealed: boolean) => void;
  readonly extraActions?: ReactNode;
  readonly "aria-label"?: string;
};

export function SecretRevealInput({
  id,
  value,
  onValueChange,
  placeholder,
  disabled = false,
  revealed,
  onRevealedChange,
  extraActions,
  "aria-label": ariaLabel,
}: SecretRevealInputProps) {
  const { t } = useI18n();
  const [internalRevealed, setInternalRevealed] = useState(false);
  const isRevealed = revealed ?? internalRevealed;

  const toggleReveal = () => {
    const next = !isRevealed;
    if (revealed === undefined) {
      setInternalRevealed(next);
    }
    onRevealedChange?.(next);
  };

  const blockMaskedCopy = !isRevealed
    ? (event: ClipboardEvent<HTMLInputElement>) => {
        event.preventDefault();
      }
    : undefined;

  return (
    <div className="ev-key-input-row">
      <Input
        id={id}
        {...buildSecretInputAttrs(isRevealed, value)}
        value={value}
        disabled={disabled}
        onValueChange={onValueChange}
        onCopy={blockMaskedCopy}
        onCut={blockMaskedCopy}
        placeholder={placeholder}
        aria-label={ariaLabel}
      />
      <Button type="button" hierarchy="secondary" density="compact" onClick={toggleReveal}>
        {isRevealed ? t("secret.hide") : t("secret.show")}
      </Button>
      {extraActions}
    </div>
  );
}
