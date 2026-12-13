import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
}

/**
 * Zero-dependency root ErrorBoundary.
 * Intentionally avoids router, theme, i18n, and icon contexts so it can never crash recursively.
 */
export default class RootErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false };

  static getDerivedStateFromError(): State {
    return { hasError: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error('[RootErrorBoundary]', error, info.componentStack);
  }

  private handleReload = (): void => {
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
    return (
      <main
        role="alert"
        style={{
          minHeight: '100dvh',
          display: 'grid',
          placeItems: 'center',
          padding: '24px',
          background: '#160a13',
          color: '#f5f2f4',
          fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif',
        }}
      >
        <section
          style={{
            width: 'min(440px, 100%)',
            padding: '28px 24px',
            borderRadius: '12px',
            border: '1px solid rgba(255, 255, 255, 0.16)',
            background: '#241421',
            textAlign: 'center',
            boxShadow: '0 20px 50px rgba(0, 0, 0, 0.35)',
          }}
        >
          <h1 style={{ margin: '0 0 10px', fontSize: '1.25rem', fontWeight: 700 }}>
            页面发生意外错误
          </h1>
          <p style={{ margin: '0 0 20px', fontSize: '0.92rem', lineHeight: 1.6, color: '#cfc4cb' }}>
            Something went wrong while rendering the page. Please reload to continue.
          </p>
          <button
            type="button"
            onClick={this.handleReload}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              minHeight: '40px',
              padding: '0 20px',
              border: 0,
              borderRadius: '6px',
              background: '#c9ea16',
              color: '#1b1608',
              fontSize: '0.95rem',
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            刷新页面 / Reload
          </button>
        </section>
      </main>
    );
  }
}
