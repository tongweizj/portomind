// 交易日历（行情数据 → 交易日历）：一天一行，四市场开休市 + 美元/加元/港币兑人民币同日汇率。
// 只做呈现：状态合并、同日取值、今天与可选年月边界全部来自 /api/trading-calendar，页面不自算。
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { useTradingCalendar } from '../../hooks/useTradingCalendar';
import { getApiErrorMessage } from '../../services/api.client';
import { DataTable } from '../../components/DataTable';
import { Button, Card, Chip, Select } from '../../components/ui';
import { ErrorState, LoadingState } from '../../components/DataState';
import { colors } from '../../constants/design-tokens';

const STATUS_LABELS = { OPEN: '交易日', CLOSED: '休市', PENDING: '待核对' };
const STATUS_TONES = { OPEN: 'success', CLOSED: 'gray', PENDING: 'warning' };
const EARLIEST_YEAR_FALLBACK = 1980; // 仅首载失败时兜底；正常以服务端 earliestYear 为准
const CURRENCY_LABELS = { USD: '美元', CAD: '加元', HKD: '港币' };

function StatusChip({ status, prefix }) {
  return <Chip tone={STATUS_TONES[status]}>{prefix ? `${prefix} ` : ''}{STATUS_LABELS[status]}</Chip>;
}

// A 股：沪深一致显示一次；不一致时同格分别标明沪市、深市。
function ChinaCell({ cell }) {
  if (!cell.split) return <StatusChip status={cell.status} />;
  return (
    <div style={{ display: 'grid', gap: 4, justifyItems: 'start' }}>
      <StatusChip status={cell.sh} prefix="沪市" />
      <StatusChip status={cell.sz} prefix="深市" />
    </div>
  );
}

function RateCell({ rate }) {
  if (!rate) return <span style={{ color: colors.textMuted, fontSize: 12, whiteSpace: 'nowrap' }}>无当日报价</span>;
  return (
    <div>
      <strong>{Number(rate.rateToCny).toFixed(4)}</strong>
      <div style={{ color: colors.textMuted, fontSize: 12 }}>{rate.date} · {rate.sourceLabel}</div>
    </div>
  );
}

function ColumnTitle({ label, sub }) {
  return <span>{label}<small style={{ display: 'block', fontSize: 10, fontWeight: 400, color: colors.textMuted }}>{sub}</small></span>;
}

export default function TradingCalendar() {
  // ?year=&month= 只作进入时的初值（资产日历缺项入口，#235）
  const [params] = useSearchParams();
  const [year, setYear] = useState(params.get('year') || '');
  const [month, setMonth] = useState(params.get('month') || '');
  const filtered = Boolean(year && month);
  const { data, isLoading, isError, error, refetch } = useTradingCalendar({ year, month });

  // 可选年月的边界来自服务端（today / earliestYear），客户端只做枚举
  // 首载失败时无 today：年份用本机当年兜底，保证选择器仍可操作（重试成功后以服务端为准）
  const todayYear = data ? Number(data.today.slice(0, 4)) : new Date().getFullYear();
  const todayMonth = data ? Number(data.today.slice(5, 7)) : 12;
  const earliestYear = data ? data.earliestYear : EARLIEST_YEAR_FALLBACK;
  const years = Array.from({ length: todayYear - earliestYear + 1 }, (_, i) => todayYear - i);
  const months = Array.from({ length: Number(year) === todayYear ? todayMonth : 12 }, (_, i) => i + 1);

  const onYear = (value) => {
    setYear(value);
    // 切到当年后原选中的月份可能已是未来月
    if (Number(value) === todayYear && Number(month) > todayMonth) setMonth('');
  };

  const columns = [
    { key: 'date', title: '日期', nowrap: true, render: row => <time dateTime={row.date}>{row.date}</time> },
    ...(data?.markets || []).map(market => ({
      key: market.key,
      title: <ColumnTitle label={market.label} sub={market.timezone} />,
      render: row => (market.key === 'CN'
        ? <ChinaCell cell={row.markets.CN} />
        : <StatusChip status={row.markets[market.key].status} />),
    })),
    ...(data?.currencies || []).map(currency => ({
      key: currency,
      title: `${CURRENCY_LABELS[currency]}兑人民币`,
      render: row => <RateCell rate={row.rates[currency]} />,
    })),
  ];

  const title = data?.mode === 'month' ? `${data.year} 年 ${data.month} 月` : '最近 100 天';
  const extra = (
    <div className="flex items-center gap-2">
      <label htmlFor="calendar-year" style={{ fontSize: 13, color: colors.textSecondary }}>年份</label>
      <Select id="calendar-year" size="sm" value={year} onChange={e => onYear(e.target.value)}>
        <option value="">选择年份</option>
        {years.map(y => <option key={y} value={y}>{y} 年</option>)}
      </Select>
      <label htmlFor="calendar-month" style={{ fontSize: 13, color: colors.textSecondary }}>月份</label>
      <Select id="calendar-month" size="sm" value={month} onChange={e => setMonth(e.target.value)} disabled={!year}>
        <option value="">选择月份</option>
        {months.map(m => <option key={m} value={m}>{m} 月</option>)}
      </Select>
      <Button size="sm" onClick={() => { setYear(''); setMonth(''); }} disabled={!year && !month}>清除筛选</Button>
    </div>
  );

  return (
    <div className="space-y-4">
      <Card
        title={title}
        subtitle={data ? `${data.from} 至 ${data.to}${filtered ? ` · ${data.rows.length} 天` : ''}` : undefined}
        extra={extra}
        bodyPadding={false}
        aria-live="polite"
      >
        {isLoading && <LoadingState />}
        {isError && (
          <div className="flex items-center gap-3">
            <ErrorState>{getApiErrorMessage(error, '交易日历加载失败，请稍后重试')}</ErrorState>
            <Button size="sm" onClick={() => refetch()}>重试</Button>
          </div>
        )}
        {data && (
          <DataTable
            variant="plain"
            label="交易日历"
            columns={columns}
            rows={data.rows}
            rowKey="date"
            minWidth={1000}
            empty="暂无数据"
          />
        )}
      </Card>
      <p style={{ color: colors.textMuted, fontSize: 12, margin: 0 }}>
        每行日期按各市场当地日历解释；汇率为该日实际报价日期的同日报价，缺报价显示「无当日报价」，不借用前后日期。
      </p>
    </div>
  );
}
