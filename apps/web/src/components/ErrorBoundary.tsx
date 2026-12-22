import { Component, type ReactNode } from "react";

interface Props {
  /** Shown instead of the broken part. */
  fallback: ReactNode;
  /** Tries again as soon as this changes, for example when another page is opened. */
  resetKey: string;
  children: ReactNode;
}

/**
 * Keeps a failure in one part of the page. Other servers send data to this dashboard, and
 * one that sends nonsense must not take the rest down.
 */
export class ErrorBoundary extends Component<Props, { failedFor: string | null }> {
  override state = { failedFor: null as string | null };

  static getDerivedStateFromError() {
    return { failedFor: "" };
  }

  static getDerivedStateFromProps(props: Props, state: { failedFor: string | null }) {
    if (state.failedFor === "") return { failedFor: props.resetKey };
    if (state.failedFor !== null && state.failedFor !== props.resetKey) {
      return { failedFor: null };
    }
    return null;
  }

  override render() {
    return this.state.failedFor === null ? this.props.children : this.props.fallback;
  }
}
