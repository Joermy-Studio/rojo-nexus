import { Component, type ErrorInfo, type ReactNode } from "react";
import { EmptyState } from "./ui";

export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Page render failed", error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="page">
          <EmptyState
            title="This page failed to render"
            body={<span className="mono small">{this.state.error.message}</span>}
            action={
              <button className="btn btn-secondary btn-md" onClick={() => this.setState({ error: null })}>
                Try again
              </button>
            }
          />
        </div>
      );
    }
    return this.props.children;
  }
}
