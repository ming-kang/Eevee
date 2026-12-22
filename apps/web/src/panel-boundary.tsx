import { Component, type ErrorInfo, type ReactNode, useSyncExternalStore } from "react";
import { appUpdate, watchAppUpdate } from "./app-update.ts";
import { useI18n } from "./i18n.tsx";
import { resetKeysChanged } from "./panel-reset.ts";
import { Dialog } from "./ui.tsx";

type Props = {
  children: ReactNode;
  resetKeys?: readonly unknown[];
  hidden?: boolean;
  dialog?: { title: string; close: () => void };
};

export class PanelBoundary extends Component<Props, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Panel render failed", error, info.componentStack);
  }

  override componentDidUpdate(previous: Props, previousState: { failed: boolean }) {
    if (
      previousState.failed &&
      this.state.failed &&
      resetKeysChanged(previous.resetKeys, this.props.resetKeys)
    ) {
      this.reload();
    }
  }

  reload = () => this.setState({ failed: false });

  override render() {
    if (!this.state.failed) return this.props.children;
    const { dialog, hidden } = this.props;
    if (hidden) return null;
    const fallback = <PanelFallback reload={this.reload} />;
    return dialog ? (
      <Dialog title={dialog.title} onClose={dialog.close}>
        {fallback}
      </Dialog>
    ) : (
      fallback
    );
  }
}

function PanelFallback({ reload }: { reload: () => void }) {
  const { t } = useI18n();
  const outdated = useSyncExternalStore(watchAppUpdate, appUpdate) !== "none";
  return (
    <div className="empty" role="alert">
      <p>
        {t(
          outdated
            ? "Eevee was updated. Reload the page to use the new version."
            : "This panel encountered an error",
        )}
      </p>
      <button
        className="button"
        type="button"
        onClick={outdated ? () => location.reload() : reload}
      >
        {t(outdated ? "Reload page" : "Reload panel")}
      </button>
    </div>
  );
}
