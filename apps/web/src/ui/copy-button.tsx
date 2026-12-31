import { Check, Copy, TriangleAlert } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { errorDetail } from "../lib/errors.ts";
import { Button, type ButtonProps, IconButton } from "./button.tsx";
import { type CopyStatus, copyButtonLabels, copySrOnlyStyle, copyStateStyle } from "./copy.ts";
import { useUiLabels } from "./labels.ts";
import { dismissToast, getToasts, pushToast } from "./toast.tsx";

type CopyBox = {
  gen: number;
  text: string;
  timer?: ReturnType<typeof setTimeout>;
  toast?: number;
};

function clearTimer(box: CopyBox) {
  if (box.timer !== undefined) {
    clearTimeout(box.timer);
    box.timer = undefined;
  }
}

function clearOwnToast(box: CopyBox) {
  if (box.toast !== undefined) {
    if (getToasts().some((t) => t.id === box.toast)) dismissToast(box.toast);
    box.toast = undefined;
  }
}

function CopyGlyph({ status }: { status: CopyStatus }) {
  if (status === "copied") return <Check size={14} aria-hidden="true" />;
  if (status === "error") return <TriangleAlert size={14} aria-hidden="true" />;
  return <Copy size={14} aria-hidden="true" />;
}

export function InlineCopyButton({
  text,
  label,
  copiedLabel,
  errorLabel,
  iconOnly = true,
  variant = "ghost",
  size = "sm",
  disabled,
  className,
  durationMs = 1600,
}: {
  text: string;
  label: string;
  copiedLabel: string;
  errorLabel: string;
  iconOnly?: boolean;
  variant?: ButtonProps["variant"];
  size?: "sm" | "md";
  disabled?: boolean;
  className?: string;
  durationMs?: number;
}) {
  const { retry } = useUiLabels();
  const [status, setStatus] = useState<CopyStatus>("idle");
  const box = useRef<CopyBox>({ gen: 0, text });

  useLayoutEffect(() => {
    box.current.gen += 1;
    box.current.text = text;
    clearTimer(box.current);
    clearOwnToast(box.current);
    setStatus("idle");
    return () => {
      box.current.gen += 1;
      clearTimer(box.current);
      clearOwnToast(box.current);
    };
  }, [text]);

  function startCopy(value: string) {
    const gen = ++box.current.gen;
    clearTimer(box.current);
    clearOwnToast(box.current);
    setStatus("idle");
    void (async () => {
      try {
        const clipboard: Clipboard | undefined = navigator.clipboard;
        if (!clipboard) throw new Error("Clipboard API unavailable");
        await clipboard.writeText(value);
        if (box.current.gen !== gen || box.current.text !== value) return;
        setStatus("copied");
        box.current.timer = setTimeout(() => {
          if (box.current.gen !== gen || box.current.text !== value) return;
          box.current.timer = undefined;
          setStatus("idle");
        }, durationMs);
      } catch (error) {
        if (box.current.gen !== gen || box.current.text !== value) return;
        setStatus("error");
        clearOwnToast(box.current);
        let id = 0;
        id = pushToast({
          title: errorLabel,
          detail: errorDetail(error),
          tone: "error",
          durationMs: 0,
          action: {
            label: retry,
            run: () => {
              if (box.current.toast === id) box.current.toast = undefined;
              if (box.current.text === value) startCopy(value);
            },
          },
          onDismiss: () => {
            if (box.current.toast === id) box.current.toast = undefined;
          },
        });
        box.current.toast = id;
      }
    })();
  }

  const attrs = copyButtonLabels(status, { label, copiedLabel, errorLabel, iconOnly });
  const solid = !iconOnly && variant === "solid";
  const common = {
    size,
    disabled,
    className,
    "data-copy-state": status,
    style: copyStateStyle(status, solid),
    title: attrs.title,
    onClick: () => startCopy(text),
  };

  return (
    <>
      {iconOnly ? (
        <IconButton {...common} aria-label={attrs.ariaLabel ?? label}>
          <CopyGlyph status={status} />
        </IconButton>
      ) : (
        <Button {...common} aria-label={attrs.ariaLabel} variant={variant}>
          <CopyGlyph status={status} />
          <span>{label}</span>
        </Button>
      )}
      <span role="status" style={copySrOnlyStyle}>
        {attrs.statusText}
      </span>
    </>
  );
}
