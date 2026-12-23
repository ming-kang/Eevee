import { Component, type ReactNode } from "react";

type PreviewBoundaryProps = {
  resetOn: unknown;
  fallback: ReactNode;
  children: ReactNode;
};

export class PreviewBoundary extends Component<PreviewBoundaryProps> {
  override state = { failed: false, source: this.props.resetOn };

  static getDerivedStateFromProps(props: PreviewBoundaryProps, state: PreviewBoundary["state"]) {
    return state.source === props.resetOn ? null : { failed: false, source: props.resetOn };
  }

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
