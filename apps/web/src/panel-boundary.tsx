import { Component, type ErrorInfo, type ReactNode } from "react";
import { useI18n } from "./i18n.tsx";
import { resetKeysChanged } from "./panel-reset.ts";

type Props = { children: ReactNode; resetKeys?: readonly unknown[]; hidden?: boolean };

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
    return this.props.hidden ? null : <PanelFallback reload={this.reload} />;
  }
}

function PanelFallback({ reload }: { reload: () => void }) {
  const { t } = useI18n();
  return (
    <div className="empty" role="alert">
      <p>{t("This panel encountered an error")}</p>
      <button className="button" type="button" onClick={reload}>
        {t("Reload panel")}
      </button>
    </div>
  );
}
