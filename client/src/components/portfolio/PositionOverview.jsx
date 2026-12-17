// src/components/portfolio/PositionOverview.jsx
// 对齐 Ardot 设计稿 TableCard + Toolbar + Pagination：
//   9 列：资产 / 代码 / 类型 / 数量 / 平均成本 / 现价 / 市值 / 日收益 / 持有收益
//   Toolbar：搜索 + 排序下拉 + 刷新按钮
//   分页：「显示 X-Y / 共 N 项」+ 页码按钮
import { useCallback, useState, useEffect } from 'react';
import { useParams } from 'react-router';
import { Search, RefreshCw } from 'lucide-react';
import { getPositions } from '../../services/portfolio.service';
import { EmptyState, ErrorState, LoadingState } from '../../components/DataState';
import { colors, fontStack } from '../../constants/design-tokens';
import { formatQuantity } from '../../utils/ledgerDisplay';
import { DataTable, TablePager } from '../DataTable';
import KpiCards from './KpiCards';
import PriceCell from '../PriceCell';
import StalePriceBanner from '../StalePriceBanner';
import { usePortfolioOverview } from '../../hooks/usePortfolioMembers';
import { Button, Card, Input, Select } from '../ui';

const TYPE_COLORS = {
  ETF: colors.brand,
  etf: colors.brand,
  股票: colors.stock,
  stock: colors.stock,
  'ETF-场内': colors.etfOnshore,
  etf_onshore: colors.etfOnshore,
};

function typeColor(assetType) {
  return TYPE_COLORS[assetType] || colors.textSecondary;
}

function formatNum(value, digits = 2) {
  if (value == null || Number.isNaN(Number(value))) return '-';
  return Number(value).toFixed(digits);
}

function signedPct(value) {
  if (value == null || Number.isNaN(Number(value))) return '-';
  const n = Number(value);
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;
}

const POSITION_COLUMNS = [
  {
    key: 'asset', title: '资产',
    render: pos => (
      <>
        <div style={{ fontWeight: 600, color: colors.textPrimary }}>{pos.symbol}</div>
        <div style={{ fontSize: 11, color: colors.textMuted }}>
          {[pos.market, pos.currency, pos.assetType].filter(Boolean).join(' · ')}
        </div>
      </>
    ),
  },
  { key: 'symbol', title: '代码', render: pos => <span style={{ color: colors.brand, fontWeight: 600 }}>{pos.symbol}</span> },
  { key: 'assetType', title: '类型', render: pos => <span style={{ color: typeColor(pos.assetType), fontWeight: 600 }}>{pos.assetType || '-'}</span> },
  { key: 'quantity', title: '数量', align: 'right', render: pos => formatQuantity(pos.quantity) },
  { key: 'avgCost', title: '平均成本', align: 'right', render: pos => (pos.avgCost != null ? pos.avgCost.toFixed(2) : '-') },
  { key: 'latestPrice', title: '现价', align: 'right', render: pos => <PriceCell position={pos} text={formatNum(pos.latestPrice, 2)} /> },
  { key: 'marketValue', title: '市值', align: 'right', sortKey: 'marketValue', render: pos => <b>{formatNum(pos.marketValue, 2)}</b> },
  { key: 'dayPnl', title: '日收益', align: 'right', render: () => <span style={{ color: colors.textMuted }}>-</span> },
  {
    key: 'pnlPct', title: '持有收益', align: 'right', sortKey: 'pnlPct',
    render: pos => <b style={{ color: pos.pnlPct == null ? colors.textMuted : pos.pnlPct >= 0 ? colors.up : colors.down }}>{signedPct(pos.pnlPct)}</b>,
  },
];

export default function PositionOverview() {
  const { id: portfolioId } = useParams();
  const { data: overview, refetch: refetchOverview } = usePortfolioOverview(portfolioId);
  const [positions, setPositions] = useState([]);
  const [page, setPage] = useState(1);
  const [pageSize] = useState(20);
  const [total, setTotal] = useState(0);
  const [symbolFilter, setSymbolFilter] = useState('');
  const [sortBy, setSortBy] = useState('');
  const [sortOrder, setSortOrder] = useState('asc');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const totalPages = Math.ceil(total / pageSize);

  const fetchData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const { pagination, data } = await getPositions(portfolioId, {
        page,
        pageSize,
        symbol: symbolFilter || undefined,
        sortBy: sortBy || undefined,
        sortOrder: sortBy ? sortOrder : undefined,
      });
      setPositions(data);
      setTotal(pagination.total);
    } catch (e) {
      console.error(e);
      setError('获取持仓数据失败');
    } finally {
      setLoading(false);
    }
  }, [portfolioId, page, pageSize, symbolFilter, sortBy, sortOrder]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const handleSort = (field) => {
    if (sortBy === field) {
      setSortOrder(sortOrder === 'asc' ? 'desc' : 'asc');
    } else {
      setSortBy(field);
      setSortOrder('asc');
    }
  };

  const startItem = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const endItem = Math.min(page * pageSize, total);

  return (
    <div style={{ fontFamily: fontStack.sans, color: colors.textPrimary }}>
      {/* KPI 卡 */}
      <KpiCards />

      <StalePriceBanner items={overview?.stalePrices} className="mb-4" />

      {/* 工具栏：搜索 + 排序 + 刷新 */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 16 }}>
        <div style={{ position: 'relative', flex: 1 }}>
          <Search
            size={16}
            style={{ position: 'absolute', left: 14, top: '50%', transform: 'translateY(-50%)', color: colors.textMuted }}
          />
          <Input
            type="text"
            block
            value={symbolFilter}
            onChange={(e) => { setSymbolFilter(e.target.value); setPage(1); }}
            placeholder="搜索资产代码或名称…"
            aria-label="搜索资产代码或名称"
            style={{ paddingLeft: 40 }}
          />
        </div>

        <div style={{ position: 'relative' }}>
          <Select
            value={sortBy}
            aria-label="排序方式"
            onChange={(e) => { setSortBy(e.target.value); setPage(1); }}
          >
            <option value="">按市值排序</option>
            <option value="marketValue">按市值排序</option>
            <option value="pnlPct">按持有收益排序</option>
            <option value="symbol">按代码排序</option>
            <option value="avgCost">按平均成本排序</option>
          </Select>
        </div>

        <Button onClick={() => { fetchData(); refetchOverview(); }} title="刷新" aria-label="刷新" icon={<RefreshCw size={16} />}>
        </Button>
      </div>

      {/* 表格：加载 / 出错 / 空态时用同尺寸卡片占位 */}
      {error || loading || positions.length === 0 ? (
        <Card bodyPadding={false}>
          {error ? <ErrorState /> : loading ? <LoadingState /> : <EmptyState />}
        </Card>
      ) : (
        <DataTable
          label="持仓概览"
          rows={positions}
          rowKey={(pos, idx) => `${pos.symbol}-${idx}`}
          sort={sortBy ? { key: sortBy, order: sortOrder } : undefined}
          onSortChange={handleSort}
          columns={POSITION_COLUMNS}
          footer={(
            <TablePager
              page={page}
              totalPages={totalPages}
              onPageChange={setPage}
              summary={`显示 ${startItem}-${endItem} / 共 ${total} 项`}
            />
          )}
        />
      )}
    </div>
  );
}
