// 「组合与券商账户」概要（#179）：家庭总额下的逐户资产概要。
// 数据全部来自 /api/family/summary 的 portfolioContributions（逐户结果由服务端一次生成，每户只计一次）；
// 本组件不折算、不舍入。各组合默认收起，账户行进入券商账户详情。
import { useState } from 'react';
import { Link } from 'react-router';
import { ChevronRight } from 'lucide-react';
import { ROUTES } from '../../constants/routes';
import { colors } from '../../constants/design-tokens';
import { brokerLabel } from '../../utils/brokerageAccountDisplay';
import { accountAmountText, groupSubtotalText, groupTitle, splitGroups } from '../../utils/householdDisplay';
import { EmptyState } from '../DataState';
import { Card } from '../ui';

function GroupRow({ group }) {
  const [open, setOpen] = useState(false);
  return (
    <li style={{ borderTop: `1px solid ${colors.border}` }}>
      <button
        type="button"
        onClick={() => setOpen(value => !value)}
        aria-expanded={open}
        aria-label={`${open ? '收起' : '展开'}${groupTitle(group)}`}
        className="w-full flex items-center gap-3 py-3 text-left"
      >
        <ChevronRight size={16} color={colors.textMuted} style={{ transform: open ? 'rotate(90deg)' : 'none', transition: 'transform .15s' }} />
        <span className="flex-1 font-medium">{groupTitle(group)}</span>
        <span className="text-sm" style={{ color: colors.textSecondary }}>{group.accountCount} 户</span>
        <span className="w-44 text-right font-semibold tabular-nums">{groupSubtotalText(group)}</span>
      </button>
      {open && (
        <table className="w-full text-sm mb-3" aria-label={`${groupTitle(group)}的券商账户`}>
          <thead>
            <tr style={{ color: colors.textSecondary }}>
              <th className="text-left font-normal pl-8 py-1">券商</th>
              <th className="text-left font-normal py-1">账户名</th>
              <th className="text-right font-normal py-1 w-44">人民币市值</th>
            </tr>
          </thead>
          <tbody>
            {group.accounts.map(row => (
              <tr key={row.accountId}>
                <td className="pl-8 py-1">{brokerLabel(row)}</td>
                <td className="py-1"><Link to={ROUTES.BROKERAGE_ACCOUNT_DETAIL(row.accountId)} className="underline">{row.accountName}</Link></td>
                <td className="py-1 text-right tabular-nums">{accountAmountText(row)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </li>
  );
}

export default function AccountSummary({ contributions }) {
  const { portfolios, unassigned, portfolioCount } = splitGroups(contributions);
  return (
    <Card title="组合与券商账户" subtitle={`共 ${portfolioCount} 个组合`}>
      {portfolios.length === 0 && !unassigned ? <EmptyState /> : (
        <ul>
          {portfolios.map(group => <GroupRow key={group.portfolioId} group={group} />)}
          {unassigned && <GroupRow group={unassigned} />}
        </ul>
      )}
    </Card>
  );
}
