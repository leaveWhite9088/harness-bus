import { Component, type ErrorInfo, type ReactNode } from 'react';
import { useUi } from '@/store';
import { Button } from './primitives';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

const CHUNK_ERR_RE = /Failed to fetch dynamically imported module|Importing a module script failed|Loading chunk/i;

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[harness-bus-web] uncaught render error:', error, info.componentStack);
  }

  private recover = () => {
    useUi.getState().setDrawer(false);
    this.setState({ error: null });
  };

  render() {
    if (!this.state.error) return this.props.children;
    const isChunkMismatch = CHUNK_ERR_RE.test(this.state.error.message || '');
    return (
      <div className="bg-graph-paper grid h-screen place-items-center p-6 text-ink">
        <div className="surface grid max-w-[480px] gap-3 p-6">
          <h1 className="m-0 text-[16px] font-semibold">
            {isChunkMismatch ? '仪表盘已更新到新版本' : '仪表盘渲染遇到异常'}
          </h1>
          <p className="m-0 text-[13px] leading-relaxed text-muted">
            {isChunkMismatch
              ? '本地静态页面在升级或重建后产生了新文件，当前标签页仍指向旧版本。刷新页面即可加载最新界面，后台任务不受影响。'
              : '页面遇到了未预期的渲染错误，后端守护进程与正在运行的任务不受影响。你可以尝试恢复界面或刷新页面。'}
          </p>
          <pre className="m-0 max-h-32 overflow-auto rounded-md border border-line bg-side p-2.5 text-[12px] whitespace-pre-wrap text-danger">
            {this.state.error.message || '未知错误'}
          </pre>
          <div className="flex items-center gap-2 pt-1">
            {isChunkMismatch ? (
              <Button size="sm" variant="primary" onClick={() => window.location.reload()}>
                立即刷新
              </Button>
            ) : (
              <>
                <Button size="sm" variant="primary" onClick={this.recover}>
                  尝试恢复
                </Button>
                <Button size="sm" onClick={() => window.location.reload()}>
                  刷新页面
                </Button>
              </>
            )}
          </div>
        </div>
      </div>
    );
  }
}
