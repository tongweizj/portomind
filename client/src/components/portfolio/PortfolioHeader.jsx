// src/components/portfolio/PortfolioHeader.jsx
// 对齐 Ardot 设计稿 PortfolioHeader：
//   - 单行：Chip（类型 / 基础币种 / 最近再平衡）+ 右侧操作按钮
//   - 组合名与返回路径由顶栏面包屑承担（3.0 原型），此处不再重复
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { usePortfolio } from '../../hooks/usePortfolio';
import { useDeletePortfolio, usePortfolioOverview } from '../../hooks/usePortfolioMembers';
import { getApiErrorMessage } from '../../services/api.client';
import { useBreadcrumbLabel } from '../layout/breadcrumbContext';
import { ROUTES } from '../../constants/routes';
import { lastRebalanceDateStr } from '../../utils/priceDisplay';
import { Banner, Button, Card, Chip, Modal } from '../ui';

const TYPE_LABELS = {
  LongTerm: '长期',
  long_term: '长期',
  Retirement: '退休',
  retirement: '退休',
  Education: '教育',
  education: '教育',
  Custom: '自定义',
  custom: '自定义',
};

function typeLabel(type) {
  return TYPE_LABELS[type] || type || '长期';
}

function DeletePortfolioModal({ portfolio, onClose }) {
  const navigate = useNavigate();
  const remove = useDeletePortfolio();
  const confirm = async (event) => {
    event.preventDefault();
    try {
      await remove.mutateAsync(portfolio._id);
      navigate(ROUTES.PORTFOLIO_LIST, { replace: true });
    } catch {
      // 失败原因由下方 Banner 展示
    }
  };
  return (
    <Modal
      title="删除组合"
      width={420}
      onClose={onClose}
      onSubmit={confirm}
      dismissible={!remove.isPending}
      footer={(
        <>
          <Button onClick={onClose} disabled={remove.isPending}>取消</Button>
          <Button type="submit" variant="danger" disabled={remove.isPending}>{remove.isPending ? '删除中…' : '删除'}</Button>
        </>
      )}
    >
      <p className="text-sm">
        确定删除「{portfolio.name}」吗？成员账户变为未分配，流水全部保留；组合的目标配置与再平衡记录一并删除，不能恢复。
      </p>
      {remove.isError && <Banner tone="danger" className="mt-3">{getApiErrorMessage(remove.error, '删除组合失败')}</Banner>}
    </Modal>
  );
}

export default function PortfolioHeader({ id }) {
  const navigate = useNavigate();
  const [deleting, setDeleting] = useState(false);
  const { data: portfolio } = usePortfolio(id);
  // 组合名显示在顶栏面包屑末位（3.0：页面内不再放大标题）
  useBreadcrumbLabel(portfolio?.name);

  const type = portfolio?.type;
  const currency = portfolio?.currency || '-';

  // 最近一次「已调仓」时间由服务端给出；没有记录显示「暂无」，尚未读到显示「—」
  const { data: overview } = usePortfolioOverview(id);
  const lastRebalance = overview ? lastRebalanceDateStr(overview.lastExecutedAt) ?? '暂无' : '—';

  return (
    <Card className="mb-4" bodyClassName="flex flex-wrap items-center gap-3">
      {/* Chip 行：类型 / 基础币种 / 最近再平衡 */}
      <div className="flex flex-wrap gap-2">
        <Chip tone="brand">类型 · {typeLabel(type)}</Chip>
        <Chip tone="neutral">基础币种 · {currency}</Chip>
        <Chip tone="neutral">最近再平衡 · {lastRebalance}</Chip>
      </div>

      <div style={{ display: 'flex', gap: 8, marginLeft: 'auto' }}>
        <Button onClick={() => navigate(ROUTES.PORTFOLIO_EDIT(id))}>
          编辑
        </Button>
        <Button variant="primary" onClick={() => navigate(ROUTES.PORTFOLIO_TAB(id, 'transactions'))}>
          交易记录
        </Button>
        <Button variant="danger" disabled={!portfolio} onClick={() => setDeleting(true)}>删除</Button>
      </div>
      {deleting && <DeletePortfolioModal portfolio={portfolio} onClose={() => setDeleting(false)} />}
    </Card>
  );
}
