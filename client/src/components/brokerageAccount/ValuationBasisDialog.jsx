// 券商账户「估值依据」（#201）：与详情摘要同一份 /valuation 响应，面板自己不取数、不折算。
// 价格、汇率、报价日、来源与缺项全部来自服务端；这里只做文案与布局。
import { DataTable } from '../DataTable';
import { Banner, Button, Modal } from '../ui';
import { colors } from '../../constants/design-tokens';
import { fmtPriceExact } from '../../utils/priceDisplay';
import { formatMoney, formatQuantity } from '../../utils/ledgerDisplay';
import { formatCnyFixed, missingReasonText, priceBasisText, rateSourceText, rateStatusText, referenceQuoteText } from '../../utils/householdDisplay';

const HOLDING_COLUMNS = [
  { key: 'symbol', title: '标的' },
  { key: 'quantity', title: '数量', align: 'right', render: row => formatQuantity(row.quantity) },
  { key: 'price', title: '采用价格', align: 'right', render: row => fmtPriceExact(row.price, row.currency) },
  { key: 'priceDate', title: '实际报价日', render: row => row.priceDate || '—' },
  { key: 'priceBasis', title: '价格依据', render: row => priceBasisText(row) },
  { key: 'marketValue', title: '原币市值', align: 'right', render: row => (row.marketValue == null ? '—' : `${formatMoney(row.marketValue)} ${row.currency}`) },
];

const CURRENCY_COLUMNS = [
  { key: 'currency', title: '币种' },
  { key: 'amount', title: '原币金额', align: 'right', render: row => (row.amount == null ? '—' : formatMoney(row.amount)) },
  { key: 'rate', title: '参考汇率（对人民币）', align: 'right', render: row => (row.currency === 'CNY' ? '1' : row.rate ?? '—') },
  { key: 'rateDate', title: '实际报价日', render: row => (row.currency === 'CNY' ? '—' : row.rateDate || '—') },
  { key: 'rateSource', title: '汇率来源', render: row => (row.currency === 'CNY' ? '—' : rateSourceText(row.rateSource)) },
  { key: 'rateStatus', title: '汇率状态', render: row => rateStatusText(row) },
  { key: 'referenceQuote', title: '仅供参考', render: row => (row.currency === 'CNY' ? '—' : referenceQuoteText(row.referenceQuote)) },
  { key: 'cnyValue', title: '折算人民币', align: 'right', render: row => (row.cnyValue == null ? '—' : formatCnyFixed(row.cnyValue)) },
];

const latestNote = valuation => (
  <>
    计算时点 <span data-testid="basis-as-of">{new Date(valuation.asOf).toLocaleString('zh-CN')}</span>
    （与账户摘要同一次估值，ISO：{new Date(valuation.asOf).toISOString()}）
  </>
);

const latestMissingLines = missing => missing.map(item => ({
  key: `${item.currency}-${item.code}`,
  text: `${item.currency}：${missingReasonText(item).join('；')}`
}));

// 家庭资产日历（#234）复用本面板：传入按日估值的列、说明与缺项文案
export default function ValuationBasisDialog({
  valuation, onClose, title = '估值依据', width = 860, note = latestNote(valuation),
  missingTitle = '估值不完整，以下项目未计入最新人民币市值',
  missingLines = latestMissingLines(valuation.missing || []),
  holdingColumns = HOLDING_COLUMNS, currencyColumns = CURRENCY_COLUMNS
}) {
  return (
    <Modal title={title} onClose={onClose} width={width} footer={<Button onClick={onClose}>关闭</Button>}>
      <div className="space-y-4 text-sm">
        <p style={{ color: colors.textSecondary }}>{note}</p>
        {valuation.incomplete && valuation.asOf && (
          <p data-testid="basis-known-cny" className="rounded-lg border px-4 py-2" style={{ backgroundColor: colors.warnBg, borderColor: colors.warn, color: colors.warnText }}>
            估值不完整：最新人民币市值 —，已保留可核对的人民币部分 {formatCnyFixed(valuation.valuedCnyValue)}（缺项币种折算待补齐，原币金额见下表）
          </p>
        )}
        {missingLines.length > 0 && (
          <Banner tone="warning" title={missingTitle}>
            <ul className="list-disc pl-5">
              {missingLines.map(line => <li key={line.key}>{line.text}</li>)}
            </ul>
          </Banner>
        )}
        <section aria-label="标的取价依据">
          <h3 className="font-semibold mb-2">各标的采用的价格</h3>
          {valuation.holdings?.length > 0
            ? <DataTable label="标的取价依据" rows={valuation.holdings} rowKey={row => `${row.symbol}:${row.currency}`} columns={holdingColumns} />
            : <p style={{ color: colors.textMuted }}>该账户当前没有持仓。</p>}
        </section>
        <section aria-label="币种折算依据">
          <h3 className="font-semibold mb-2">各币种折算依据</h3>
          {valuation.byCurrency?.length > 0
            ? <DataTable label="币种折算依据" rows={valuation.byCurrency} rowKey="currency" columns={currencyColumns} />
            : <p style={{ color: colors.textMuted }}>该账户没有持仓或现金。</p>}
        </section>
      </div>
    </Modal>
  );
}
