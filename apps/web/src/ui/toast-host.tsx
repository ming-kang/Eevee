import { X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button, IconButton } from "./button.tsx";
import { useUiLabels } from "./labels.ts";
import { dismissToast, getToasts, subscribeToasts, type Toast } from "./toast.tsx";

function Notification({ item }: { item: Toast }) {
  const labels = useUiLabels();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const remaining = useRef(item.durationMs ?? (item.action ? 5000 : 3000));
  const paused = hovered || focused;
  const focusEvents = { onFocus: () => setFocused(true), onBlur: () => setFocused(false) };
  useEffect(() => {
    if (paused || item.durationMs === 0) return;
    const start = performance.now();
    const timer = setTimeout(() => dismissToast(item.id), remaining.current);
    return () => {
      clearTimeout(timer);
      remaining.current -= performance.now() - start;
    };
  }, [item.id, item.durationMs, paused]);
  return (
    <div
      className="ui-toast"
      role={item.tone === "error" ? "alert" : "status"}
      data-tone={item.tone}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
    >
      <div>
        <strong>{item.title}</strong>
        {item.detail && <p>{item.detail}</p>}
        {item.action && (
          <Button
            {...focusEvents}
            size="sm"
            variant="subtle"
            onClick={() => {
              dismissToast(item.id);
              item.onDismiss?.();
              item.action?.run();
            }}
          >
            {item.action.label}
          </Button>
        )}
      </div>
      <IconButton
        {...focusEvents}
        size="sm"
        aria-label={labels.close}
        onClick={() => {
          dismissToast(item.id);
          item.onDismiss?.();
        }}
      >
        <X size={14} />
      </IconButton>
    </div>
  );
}

export function ToastHost() {
  const items = useSyncExternalStore(subscribeToasts, getToasts);
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (items.length && !host.current?.matches(":popover-open")) host.current?.showPopover();
    else if (!items.length) host.current?.hidePopover();
  }, [items]);
  return (
    <div ref={host} className="ui-toasts" popover="manual">
      {items.map((item) => (
        <Notification key={item.id} item={item} />
      ))}
    </div>
  );
}
