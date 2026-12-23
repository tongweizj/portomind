// 家庭资产日历里某账户的估值依据（#234）：份额、采用单价、现金、参考汇率全部取自同一次按日查询的响应，
// 页面只做文案与布局，复用账户详情的「估值依据」面板。
import ValuationBasisDialog from '../brokerageAccount/ValuationBasisDialog';
import { priceSourceText, priceStatusText, rateStatusText, rateText, readingText, numberText, amountText, gapKey } from '../../utils/familyCalendarDisplay';
import { formatCnyFixed, rateSourceText } from '../../utils/householdDisplay';
import { fmtPriceExact } from '../../utils/priceDisplay';
import { formatMoney } from '../../utils/ledgerDisplay';

const HOLDING_COLUMNS = [
  { key: 'symbol', title: '标的' },
  { key: 'quantity', title: '份额', align: 'right', render: row => numberText(row.quantity) },
  { key: 'price', title: '采用单价', align: 'right', render: row => fmtPriceExact(row.price, row.currency) },
  { key: 'priceDate', title: '实际报价日', nowrap: true, render: row => row.priceDate || '—' },
  { key: 'priceStatus', title: '价格依据', render: priceStatusText },
  { key: 'priceSource', title: '价格来源', render: row => priceSourceText(row.priceSource) },
  { key: 'marketValue', title: '原币市值', align: 'right', nowrap: true, render: row => (row.marketValue == null ? '—' : `${formatMoney(row.marketValue)} ${row.currency}`) },
];

const money = value => (value == null ? '待核对' : amountText(value));

const CURRENCY_COLUMNS = [
  { key: 'currency', title: '币种' },
  { key: 'holdingsValue', title: '持仓市值', align: 'right', render: row => money(row.holdingsValue) },
  { key: 'cash', title: '现金', align: 'right', render: row => money(row.cash) },
  { key: 'amount', title: '原币合计', align: 'right', render: row => money(row.amount) },
  { key: 'rate', title: '参考汇率', nowrap: true, render: rateText },
  { key: 'rateDate', title: '汇率报价日', nowrap: true, render: row => row.rateDate || '—' },
  { key: 'rateSource', title: '汇率来源', render: row => rateSourceText(row.rateSource) },
  { key: 'rateStatus', title: '汇率依据', render: rateStatusText },
  { key: 'cnyValue', title: '折算人民币', align: 'right', render: row => (row.cnyValue == null ? '—' : formatCnyFixed(row.cnyValue)) },
];

export default function DayValuationBasis({ accountName, reading, valuation, gaps, onClose }) {
  return (
    <ValuationBasisDialog
      title={`估值依据 · ${accountName} · ${reading.date}`}
      width={1100}
      valuation={valuation}
      onClose={onClose}
      note={`${reading.finished ? '' : '盘中参考。'}${readingText(reading)}；份额与现金为该日账本读数，与页面金额来自同一次计算。原币合计 =（份额 × 采用单价之和）+ 现金，再乘参考汇率。`}
      missingTitle="估值缺项与待核对事项"
      missingLines={gaps.map(gap => ({ key: gapKey(gap), text: [gap.symbol, gap.currency, gap.message].filter(Boolean).join(' · ') }))}
      holdingColumns={HOLDING_COLUMNS}
      currencyColumns={CURRENCY_COLUMNS}
    />
  );
}
