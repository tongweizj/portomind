import { Input } from '../../components/ui';
import { TRANSFER_COST_SOURCE_LABELS } from '../../constants/enums';
// src/pages/Transaction/ImportTransferResolution.jsx
// TASK-099：证券划转行的配对与承接成本展示 / 决议。
//   - 只展示服务端给出的配对对端、转出成本与承接成本（含来源），不自行计算成本或换算币种；
//   - 多个可配对对象时由用户指定（pairWith）；跨币种缺成本与换算依据时补充其中一项（transferCost / fxRate）；
//   - 与账户内直接录入的划转相符时（TASK-121），由用户确认是同一笔（跳过）还是另一笔（新增）；
//   - 决议随下一次预览提交给服务端。

function formatAmount(value) {
  if (value === null || value === undefined) return '—';
  return Number(value).toLocaleString(undefined, { maximumFractionDigits: 6 });
}

function describeLeg(leg) {
  if (!leg) return '—';
  const where = leg.kind === 'row' ? `本文件第 ${leg.rowNumber} 行` : `已暂存（${leg.sourceAccountAlias || leg.sourceAccountId}${leg.rowNumber ? ` · 原行 ${leg.rowNumber}` : ''}）`;
  return `${leg.direction === 'out' ? '转出' : '转入'} ${leg.symbol} × ${formatAmount(leg.quantity)} · ${String(leg.date || '').slice(0, 10)} · ${where}`;
}

export default function ImportTransferResolution({ row, resolution, onChange }) {
  const transfer = row.transfer;
  if (!transfer) return null;
  const needsCost = row.options.includes('transferCost');
  const needsPair = row.options.includes('pairWith');
  // #224：转出成本未知时可选补填转入成本（不补也能入账）
  const optionalCost = !needsCost && transfer.direction === 'in' && !transfer.cash && transfer.removedCost === null &&
    ['unconverted', 'user'].includes(transfer.carryCostSource);
  const recorded = transfer.recorded || [];
  // 「确为另一笔」的确认须随后续的配对、成本决议一起带上，否则下次预览会重新询问
  const resolve = value => onChange(value && resolution.action === 'add' ? { action: 'add', ...value } : value);

  return (
    <div className="mt-1 space-y-1 rounded border border-indigo-200 bg-white p-2">
      {transfer.partner ? (
        <div className="text-gray-700">对端：{describeLeg(transfer.partner)}</div>
      ) : (!needsPair && !recorded.length && !transfer.stagedLegId && <div className="text-gray-500">尚无对端：确认后暂存，两边账本均不变</div>)}
      {transfer.removedCost !== undefined && (
        <div className="text-gray-600">
          转出成本 {formatAmount(transfer.removedCost)} {transfer.removedCostCurrency}
          {transfer.carryCost !== null && transfer.carryCost !== undefined && (
            <> → 承接成本 <strong>{formatAmount(transfer.carryCost)} {transfer.carryCostCurrency}</strong>
              （{TRANSFER_COST_SOURCE_LABELS[transfer.carryCostSource] || transfer.carryCostSource}
              {transfer.fxRate ? `，1 ${transfer.removedCostCurrency} = ${transfer.fxRate} ${transfer.carryCostCurrency}` : ''}）</>
          )}
          ；划转本身不产生买卖盈亏
        </div>
      )}
      {transfer.carryCostSource === 'unconverted' && (
        <div className="text-amber-700">承接成本未换算：转出账户成本未知，转入后成本与相关已实现盈亏显示「—」</div>
      )}
      {recorded.length > 0 && (
        <div className="space-y-1">
          {recorded.map(item => (
            <div key={item.id} className="text-gray-700">
              已录入：{item.symbol} × {formatAmount(item.quantity)} · {String(item.date).slice(0, 10)}
            </div>
          ))}
          <div className="flex flex-wrap gap-3">
            {[['skip', '是同一笔，跳过'], ['add', '是另一笔，新增']].map(([action, label]) => (
              <label key={action} className="flex items-center gap-1">
                <input type="radio" name={`recorded-${row.rowKey}`} checked={resolution.action === action}
                  onChange={() => onChange({ action })} />
                {label}
              </label>
            ))}
          </div>
        </div>
      )}
      {needsPair && (
        <div className="space-y-1">
          {(transfer.candidates || []).map(candidate => (
            <label key={candidate.id} className="flex items-center gap-1">
              <input type="radio" name={`pair-${row.rowKey}`} checked={resolution.pairWith === candidate.id}
                onChange={() => resolve({ pairWith: candidate.id })} />
              {describeLeg(candidate)}
            </label>
          ))}
        </div>
      )}
      {optionalCost && (
        <Input size="sm" type="number" min="0" step="any" placeholder={`转入成本（${transfer.carryCostCurrency}，可选）`}
          aria-label="补填转入成本（可选）" value={resolution.transferCost ?? ''} className="w-48"
          onChange={e => resolve(e.target.value === '' ? null : { transferCost: Number(e.target.value) })} />
      )}
      {needsCost && (
        <div className="flex flex-wrap items-center gap-2">
          <Input size="sm" type="number" min="0" step="any" placeholder={`转入成本（${transfer.carryCostCurrency}）`}
            value={resolution.transferCost ?? ''} className="w-36"
            onChange={e => resolve(e.target.value === '' ? null : { transferCost: Number(e.target.value) })} />
          <span className="text-gray-500">或</span>
          <Input size="sm" type="number" min="0" step="any"
            placeholder={`1 ${transfer.removedCostCurrency} = ? ${transfer.carryCostCurrency}`}
            value={resolution.fxRate ?? ''} className="w-36"
            onChange={e => resolve(e.target.value === '' ? null : { fxRate: Number(e.target.value) })} />
        </div>
      )}
      {(needsPair || needsCost) && (
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={resolution.action === 'skip'}
            onChange={e => onChange(e.target.checked ? { action: 'skip' } : null)} />
          跳过此行
        </label>
      )}
    </div>
  );
}
