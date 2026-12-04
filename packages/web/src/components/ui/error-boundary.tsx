import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button } from './button';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[harness-bus-web] uncaught render error:', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="grid h-screen place-items-center bg-bg p-6 text-ink">
        <div className="surface grid max-w-[480px] gap-3 p-6">
          <h1 className="m-0 text-[16px] font-semibold">仪表盘渲染遇到异常</h1>
          <p className="m-0 text-[13px] leading-relaxed text-muted">
            页面遇到了未预期的渲染错误，后端守护进程与正在运行的任务不受影响。你可以尝试恢复界面或刷新页面。
          </p>
          <pre className="m-0 max-h-32 overflow-auto rounded-md border border-line bg-side p-2.5 text-[12px] whitespace-pre-wrap text-danger">
            {this.state.error.message || '未知错误'}
          </pre>
          <div className="flex items-center gap-2 pt-1">
            <Button size="sm" variant="primary" onClick={() => this.setState({ error: null })}>
              尝试恢复
            </Button>
            <Button size="sm" onClick={() => window.location.reload()}>
              刷新页面
            </Button>
          </div>
        </div>
      </div>
    );
  }
}
