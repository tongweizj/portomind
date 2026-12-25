// 年度资产比较（#245）：金额、实际比较日期与共同账户全部来自服务端；这里只展示并回调日期下钻。
import { ErrorState, LoadingState } from '../DataState';
import { DataTable } from '../DataTable';
import { Banner, Button, Card, Chip, Select } from '../ui';
import { colors } from '../../constants/design-tokens';
import { useAnnualComparison } from '../../hooks/useFamily';
import { getApiErrorMessage } from '../../services/api.client';
import { formatCnyFixed } from '../../utils/householdDisplay';
import {
  annualAccountLabel,
  annualDeltaText,
  annualDeltaTone,
  annualUnavailableText,
  annualYearOptions,
} from '../../utils/annualComparisonDisplay';

function Delta({ value }) {
  const tone = annualDeltaTone(value);
  const color = tone === 'up' ? colors.up : tone === 'down' ? colors.down : colors.textSecondary;
  return <span style={{ color, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{annualDeltaText(value)}</span>;
}

function ChangeList({ title, items, field }) {
  if (!items.length) return null;
  return (
    <Banner tone="warning" title={title}>
      {items.map((item, index) => (
        <span key={item.accountId}>
          {index > 0 ? '、' : ''}
          {annualAccountLabel(item)}（{formatCnyFixed(item[field])}）
        </span>
      ))}
      ，未计入期初、期末和差额。
    </Banner>
  );
}

export default function AnnualComparison({ year, currentYear, onYearChange, onOpenDate }) {
  const { data, isLoading, isError, error, refetch } = useAnnualComparison(year);

  if (isLoading) return <LoadingState />;
  if (isError) {
    return (
      <ErrorState>
        加载失败：{getApiErrorMessage(error, '查询年度比较失败')}{' '}
        <Button variant="link" onClick={() => refetch()}>重试</Button>
      </ErrorState>
    );
  }
  if (!data) return <LoadingState />;

  const unavailable = !data.comparable ? annualUnavailableText(data) : null;
  const columns = [
    {
      key: 'account',
      title: '账户',
      render: row => row.accountId === '__total__'
        ? <strong>合计</strong>
        : <span><strong>{annualAccountLabel(row)}</strong></span>,
    },
    { key: 'startCny', title: '期初', align: 'right', nowrap: true, render: row => formatCnyFixed(row.startCny) },
    { key: 'endCny', title: '期末', align: 'right', nowrap: true, render: row => formatCnyFixed(row.endCny) },
    { key: 'deltaCny', title: '变化', align: 'right', nowrap: true, render: row => <Delta value={row.deltaCny} /> },
  ];
  const rows = data.comparable
    ? [...data.accounts, {
      accountId: '__total__',
      startCny: data.startTotalCny,
      endCny: data.endTotalCny,
      deltaCny: data.deltaCny,
    }]
    : [];

  return (
    <Card
      title="年度资产比较"
      subtitle="沿用人民币日终估值，两端只计共同覆盖的可比账户"
      bodyClassName="space-y-4"
    >
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1 text-sm">
          <span style={{ color: colors.textSecondary }}>选择年份</span>
          <Select value={String(year)} onChange={event => onYearChange(Number(event.target.value))}>
            {annualYearOptions(currentYear).map(item => (
              <option key={item} value={String(item)}>{item} 年</option>
            ))}
          </Select>
        </label>
      </div>

      {unavailable ? (
        <div role="status" className="rounded-lg p-4" style={{ backgroundColor: colors.warnBg, color: colors.warnText }}>
          <h3 className="font-semibold">暂无法比较</h3>
          <p className="mt-1 text-sm">{unavailable.detail}</p>
          <p className="mt-1 text-sm">{unavailable.next}</p>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 text-sm" data-testid="annual-dates">
            <span style={{ color: colors.textMuted }}>实际比较日期</span>
            <Button variant="link" onClick={() => onOpenDate(data.startDate)} title="按日查看这一天">
              {data.startDate}
            </Button>
            <span aria-hidden="true">→</span>
            <Button variant="link" onClick={() => onOpenDate(data.endDate)} title="按日查看这一天">
              {data.endDate}
            </Button>
            {data.isYtd && <Chip tone="brand">本年至今</Chip>}
            <p className="w-full text-xs" style={{ color: colors.textMuted }}>
              按家庭时区，各端取该年度最后一个估值数据齐全的日期
              {data.isYtd ? '；本年尚未结束，终点取当前最近的完整估值日。' : '；所选年份已结束。'}
            </p>
          </div>

          <dl className="grid gap-4 border-y py-4 sm:grid-cols-3" style={{ borderColor: colors.border }}>
            <div>
              <dt className="text-xs" style={{ color: colors.textMuted }}>期初金额</dt>
              <dd className="text-2xl font-bold tabular-nums">{formatCnyFixed(data.startTotalCny)}</dd>
              <small style={{ color: colors.textMuted }}>{data.startDate} · {data.accounts.length} 户可比账户</small>
            </div>
            <div className="sm:border-l sm:pl-4" style={{ borderColor: colors.border }}>
              <dt className="text-xs" style={{ color: colors.textMuted }}>期末金额</dt>
              <dd className="text-2xl font-bold tabular-nums">{formatCnyFixed(data.endTotalCny)}</dd>
              <small style={{ color: colors.textMuted }}>{data.endDate} · {data.accounts.length} 户可比账户</small>
            </div>
            <div className="sm:border-l sm:pl-4" style={{ borderColor: colors.border }}>
              <dt className="text-xs" style={{ color: colors.textMuted }}>差额</dt>
              <dd className="text-2xl"><Delta value={data.deltaCny} /></dd>
              <small style={{ color: colors.textMuted }}>期末 − 期初 · 同一批账户</small>
            </div>
          </dl>

          <div>
            <h3 className="font-semibold">可比账户 · {data.accounts.length} 户</h3>
            <p className="text-xs mb-2" style={{ color: colors.textMuted }}>
              两端共同覆盖的券商账户，每户只计一次{data.accounts.some(row => row.portfolioId == null) ? '，包含未分配账户' : ''}。可逐户复算两端金额与差额。
            </p>
            <DataTable
              variant="plain"
              label="年度可比账户金额"
              rows={rows}
              rowKey={row => row.accountId}
              columns={columns}
              minWidth={430}
            />
          </div>
          <ChangeList title={`本期新增 ${data.addedAccounts.length} 户`} items={data.addedAccounts} field="endCny" />
          <ChangeList title={`本期移出 ${data.removedAccounts.length} 户`} items={data.removedAccounts} field="startCny" />
        </>
      )}

      {unavailable && (
        <>
          <ChangeList title={`本期新增 ${data.addedAccounts.length} 户`} items={data.addedAccounts} field="endCny" />
          <ChangeList title={`本期移出 ${data.removedAccounts.length} 户`} items={data.removedAccounts} field="startCny" />
        </>
      )}

      <p className="text-xs" style={{ color: colors.textMuted }}>
        口径：以家庭时区取估值数据齐全的日终估值；期初、期末和差额使用同一批可比券商账户，每户只计一次，包含未分配账户；新增与移出的账户单列，不计入差额。点实际比较日期可查看当天。
      </p>
    </Card>
  );
}
