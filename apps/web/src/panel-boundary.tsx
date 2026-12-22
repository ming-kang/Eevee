import { Component, type ErrorInfo, type ReactNode, useSyncExternalStore } from "react";
import { appUpdate, watchAppUpdate } from "./app-update.ts";
import { useI18n } from "./i18n.tsx";
import { crashDetail, resetKeysChanged } from "./panel-reset.ts";
import { ProblemDetails } from "./problem-details.tsx";
import { Dialog } from "./ui.tsx";

type Props = {
  children: ReactNode;
  resetKeys?: readonly unknown[];
  hidden?: boolean;
  dialog?: { title: string; close: () => void };
};

type State = { failed: boolean; detail?: string };

export class PanelBoundary extends Component<Props, State> {
  override state: State = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error("Panel render failed", error, info.componentStack);
    this.setState({ detail: crashDetail(error, info.componentStack) });
  }

  override componentDidUpdate(previous: Props, previousState: State) {
    if (
      previousState.failed &&
      this.state.failed &&
      resetKeysChanged(previous.resetKeys, this.props.resetKeys)
    ) {
      this.reload();
    }
  }

  reload = () => this.setState({ failed: false, detail: undefined });

  override render() {
    if (!this.state.failed) return this.props.children;
    const { dialog, hidden } = this.props;
    if (hidden) return null;
    const fallback = <PanelFallback reload={this.reload} detail={this.state.detail} />;
    return dialog ? (
      <Dialog title={dialog.title} onClose={dialog.close}>
        {fallback}
      </Dialog>
    ) : (
      fallback
    );
  }
}

function PanelFallback({ reload, detail }: { reload: () => void; detail?: string }) {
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
      <div className="mt-3 flex flex-wrap justify-center gap-2">
        {!outdated && (
          <button className="button" type="button" onClick={reload}>
            {t("Reload panel")}
          </button>
        )}
        <button className="button" type="button" onClick={() => location.reload()}>
          {t("Reload page")}
        </button>
      </div>
      {!outdated && <ProblemDetails detail={detail} />}
    </div>
  );
}
