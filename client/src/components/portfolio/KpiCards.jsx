// src/components/portfolio/KpiCards.jsx
// 组合概览 4 张 KPI 卡：持仓总市值 / 未实现盈亏 / 现金 / 持有资产。
// 数值由服务端按当前成员账户汇总（TASK-120），各币种分行，不跨币种折算（规则 10）；缺值显示「—」（规则 2）。
import { useParams } from 'react-router';
import { colors, fontStack } from '../../constants/design-tokens';
import { usePortfolioOverview } from '../../hooks/usePortfolioMembers';
import { useBrokerageAccounts } from '../../hooks/useBrokerageAccounts';
import { getApiErrorMessage } from '../../services/api.client';
import { formatMoney } from '../../utils/ledgerDisplay';
import { Banner, Card } from '../ui';

const toneOf = value => (value == null ? colors.textPrimary : value >= 0 ? colors.up : colors.down);

function unrealizedPct({ unrealizedPnl, remainingCost }) {
  if (unrealizedPnl == null || !remainingCost) return '';
  const pct = (unrealizedPnl / remainingCost) * 100;
  return `（${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%）`;
}

export default function KpiCards() {
  const { id: portfolioId } = useParams();
  const { data, isError, error } = usePortfolioOverview(portfolioId);
  const { data: accounts = [] } = useBrokerageAccounts();
  const aliases = new Map(accounts.map(account => [account.id, account.alias]));

  const totals = data?.totals ?? [];
  const cash = data?.cash.currencies ?? [];
  const cards = [
    { label: '持仓总市值', lines: totals.map(row => ({ key: row.currency, text: `${row.currency ?? ''} ${formatMoney(row.marketValue)}` })) },
    {
      label: '未实现盈亏',
      lines: totals.map(row => ({
        key: row.currency, text: `${row.currency ?? ''} ${formatMoney(row.unrealizedPnl)}${unrealizedPct(row)}`, color: toneOf(row.unrealizedPnl),
      })),
    },
    {
      label: '现金',
      lines: cash.map(row => ({ key: row.currency, text: `${row.currency} ${formatMoney(row.balance)}` })),
      note: cash.some(row => row.missing.length > 0) ? '部分流水缺现金金额或结算日，详见成员账户的「现金」' : '',
    },
    { label: '持有资产', lines: data ? [{ key: 'count', text: `${data.positionCount} 项` }] : [] },
  ];

  return (
    <div className="mb-6 space-y-3">
      {isError && <Banner tone="danger">{getApiErrorMessage(error, '加载组合概览失败')}</Banner>}
      {data?.issues.length > 0 && (
        <Banner tone="warning" title="以下标的的流水无法推算出持仓，相关币种合计不给出">
          <ul className="list-disc pl-5">
            {data.issues.map(issue => (
              <li key={`${issue.accountId}-${issue.symbol}`}>{aliases.get(issue.accountId) ?? '成员账户'} · {issue.symbol}：{issue.message}</li>
            ))}
          </ul>
        </Banner>
      )}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {cards.map(card => (
          <Card key={card.label} style={{ minHeight: 96 }}>
            <div style={{ fontSize: 12, color: colors.textMuted, fontWeight: 500 }}>{card.label}</div>
            {(card.lines.length > 0 ? card.lines : [{ key: 'empty', text: '—' }]).map(line => (
              <div
                key={line.key ?? 'unknown'}
                style={{ fontSize: 18, fontWeight: 600, color: line.color ?? colors.textPrimary, fontFamily: fontStack.numeric, marginTop: 6 }}
              >
                {line.text}
              </div>
            ))}
            {card.note && <div style={{ fontSize: 12, color: colors.warn, marginTop: 4 }}>{card.note}</div>}
          </Card>
        ))}
      </div>
    </div>
  );
}
