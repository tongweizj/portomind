// 通用数据状态原语；文案可由调用方覆盖，未传时保持既有默认值。样式见 components/ui/ui.css（.ui-state）。
import '../ui/ui.css';

export function LoadingState({ children }) {
  return (
    <div className="ui-state ui-state-loading" role="status">
      {children || '数据加载中…'}
    </div>
  );
}

export function EmptyState({ children }) {
  return (
    <div className="ui-state ui-state-empty">
      {children || '暂无数据'}
    </div>
  );
}

export function ErrorState({ children }) {
  return (
    <div className="ui-state ui-state-error" role="alert">
      {children || '数据加载失败，请稍后重试'}
    </div>
  );
}
