import { Component, type ReactNode } from "react";
import { ErrorBanner } from "../ui/index.ts";

type State = { error?: unknown };
export class Boundary extends Component<{ children: ReactNode; title: string }, State> {
  override state: State = {};
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  override render() {
    if (this.state.error !== undefined)
      return (
        <div className="panel-scroll panel-inset">
          <ErrorBanner
            title={this.props.title}
            error={this.state.error}
            onRetry={() => this.setState({ error: undefined })}
          />
        </div>
      );
    return this.props.children;
  }
}
