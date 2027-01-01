import { Component, Fragment, type ReactNode } from 'react';

interface Props {
  area: 'tab' | 'sidebar' | 'window';
  children: ReactNode;
  /** Replaces the default, which renders this area afresh. */
  onReload?: () => void;
  onClose?: () => void;
}

/** Without it, one error while rendering empties the whole window. */
export class ErrorBoundary extends Component<Props, { failed: boolean; revision: number }> {
  override state = { failed: false, revision: 0 };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  private reload = () => this.setState(({ revision }) => ({ failed: false, revision: revision + 1 }));

  override render() {
    const { area, children, onReload, onClose } = this.props;
    if (!this.state.failed) return <Fragment key={this.state.revision}>{children}</Fragment>;
    return (
      <div className="area-error" data-area={area}>
        <p role="alert">Could not display this {area}.</p>
        <div>
          <button type="button" className="btn" onClick={onReload ?? this.reload}>Reload</button>
          {onClose && <button type="button" className="btn" onClick={onClose}>Close tab</button>}
        </div>
      </div>
    );
  }
}
