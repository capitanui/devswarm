/**
 * A screen that cannot be drawn says so, in its own place: the navigation,
 * the other screens and what the person was doing stay. Without this, an
 * error thrown while a screen renders (a trace of an unexpected shape, a
 * record with a field missing) unmounts the whole application and leaves a
 * blank page.
 *
 * The shell wraps each routed screen in one. "Try again" draws the screen
 * anew; so does going to another address (`resetKey` changes), so an error
 * on one run does not stay on the next.
 */
import { Component, type ErrorInfo, type ReactNode } from "react";

export interface ErrorBoundaryProps {
  /** What the screen is, for the message: "the run", "Settings". */
  name: string;
  /** Changes when the address shows something else: the error is forgotten. */
  resetKey?: string;
  /**
   * The screen is mounted but not the one on show (a module's tab keeps its
   * data live while another screen is open): its failure is not drawn over
   * that other screen. It is shown once the person goes to it.
   */
  quiet?: boolean;
  children?: ReactNode;
}

export interface ErrorBoundaryState {
  error: Error | null;
  /** The `resetKey` the state belongs to. */
  resetKey?: string;
}

/** The message of whatever was thrown: not everything thrown is an Error. */
export function errorText(thrown: unknown): string {
  if (thrown instanceof Error) return thrown.message || thrown.name;
  if (typeof thrown === "string" && thrown) return thrown;
  return "An unexpected error";
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, resetKey: this.props.resetKey };

  static getDerivedStateFromError(thrown: unknown): Partial<ErrorBoundaryState> {
    return { error: thrown instanceof Error ? thrown : new Error(errorText(thrown)) };
  }

  static getDerivedStateFromProps(props: ErrorBoundaryProps, state: ErrorBoundaryState): Partial<ErrorBoundaryState> | null {
    // Another address: what failed to draw is no longer what is asked for.
    return props.resetKey === state.resetKey ? null : { error: null, resetKey: props.resetKey };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // For whoever opens the console: where in the tree it happened.
    console.error(`[${this.props.name}] could not be drawn:`, error, info.componentStack);
  }

  retry = (): void => this.setState({ error: null });

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (this.props.quiet) return null;
    return (
      <div className="screen-error" role="alert">
        <h2>{this.props.name} could not be shown</h2>
        <p>Something in it failed to draw. The rest of the application is still working, and nothing was changed on the server.</p>
        <pre className="screen-error-what">{errorText(error)}</pre>
        <p className="screen-error-actions">
          <button type="button" className="btn btn-primary btn-sm" onClick={this.retry}>
            Try again
          </button>{" "}
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => window.location.reload()}>
            Reload the page
          </button>
        </p>
      </div>
    );
  }
}
