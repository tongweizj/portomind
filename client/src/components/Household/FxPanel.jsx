// 家庭汇率折叠面板（TASK-050 R12 / AC13）—— 唯一自取数据的家庭组件。
// 数据用独立的 `useFxRates`，与 family-summary 无耦合，故失败只影响本面板。
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { ChevronDown, ChevronRight, RefreshCw, Scale } from 'lucide-react';
import { ErrorState, LoadingState } from '../DataState';
import { useFxRates, useSyncFxRates, useUpsertFxRate } from '../../hooks/useFamily';
import { getApiErrorMessage } from '../../services/api.client';
import { CURRENCY_LABELS } from '../../constants/enums';
import { Button, Card, Input, Select } from '../ui';

// 手动录入只开放外币（人民币是折算基准，不需要汇率）。
const MANUAL_CURRENCIES = ['USD', 'CAD', 'HKD'];

// 汇率列表/表单只在展开后挂载 —— 这样 `useFxRates` 也不会在默认收起时发请求。
// prefill 来自缺项核对入口（#235）：?fxCurrency=CAD&fxDate=YYYY-MM-DD
function FxPanelBody({ prefill }) {
  const { data: rates = [], isLoading, isError } = useFxRates();
  const sync = useSyncFxRates();
  const upsert = useUpsertFxRate();
  const [currency, setCurrency] = useState(MANUAL_CURRENCIES.includes(prefill.currency) ? prefill.currency : 'USD');
  const [date, setDate] = useState(prefill.date);
  const [saved, setSaved] = useState('');
  const [rate, setRate] = useState('');
  const [error, setError] = useState('');
  const [syncError, setSyncError] = useState('');

  // 两个 mutation 的 onSuccess 已失效 `['fx-rates']` 与 `['family-summary']`（hooks/useFamily.js），
  // 因此这里不需要手动 invalidate / refetch —— AC13 的「两个 query 均刷新」由 hook 保证。
  const handleSync = async () => {
    setSyncError('');
    try {
      await sync.mutateAsync();
    } catch (err) {
      setSyncError(getApiErrorMessage(err, '同步失败'));
    }
  };

  const handleSave = async (event) => {
    event.preventDefault();
    const value = Number(rate);
    if (!Number.isFinite(value) || value <= 0) {
      setError('请输入有效汇率');
      return;
    }
    setError('');
    setSaved('');
    try {
      const data = { rateToCny: value, note: 'manual entry', ...(date && { date }) };
      const result = await upsert.mutateAsync({ currency, data });
      setRate('');
      const shadowed = result.shadowedBy?.length ? '；同日已有更高优先级来源，估值不采用手工值' : '';
      setSaved(`已录入 ${currency} ${date || '当日'} 汇率${shadowed}`);
    } catch (err) {
      setError(getApiErrorMessage(err, '保存失败'));
    }
  };

  return (
    <div className="space-y-4 border-t pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm text-gray-500">汇率为「1 外币 = ¥人民币」</span>
        <Button
          onClick={handleSync}
          disabled={sync.isPending}
        >
          <RefreshCw className={`w-4 h-4 ${sync.isPending ? 'animate-spin' : ''}`} />
          同步汇率
        </Button>
      </div>
      {syncError && <p className="text-sm text-red-700">{syncError}</p>}

      {isLoading ? (
        <LoadingState />
      ) : isError ? (
        <ErrorState />
      ) : (
        <ul className="space-y-2 text-sm">
          {MANUAL_CURRENCIES.map(code => rates.find(item => item.currency === code) ?? { currency: code }).map(item => (
            <li key={item.currency} className="flex items-center justify-between">
              <span className="text-gray-600">
                {CURRENCY_LABELS[item.currency] || item.currency}（{item.currency}）
              </span>
              {item.rateToCny == null ? (
                <span className="text-gray-400">—（暂无汇率，可手动录入或一键同步）</span>
              ) : (
                <span className="text-gray-800 font-medium">
                  {Number(item.rateToCny).toFixed(4)}
                  <span className="ml-2 text-xs text-gray-400">
                    {new Date(item.date).toISOString().slice(0, 10)} · {item.source === 'manual' ? '手动' : '自动'}
                  </span>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}

      <form onSubmit={handleSave} className="flex flex-wrap items-end gap-2 border-t pt-4">
        <div>
          <label className="mb-1 block text-xs text-gray-500">币种</label>
          <Select
            value={currency}
            onChange={event => setCurrency(event.target.value)}
          >
            {MANUAL_CURRENCIES.map(code => (
              <option key={code} value={code}>
                {CURRENCY_LABELS[code] || code}（{code}）
              </option>
            ))}
          </Select>
        </div>
        <div>
          <label className="mb-1 block text-xs text-gray-500">对人民币汇率</label>
          <Input
            type="number"
            step="any"
            min="0"
            value={rate}
            placeholder="如 7.20"
            onChange={event => setRate(event.target.value)}
            className="w-36"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs text-gray-500" htmlFor="fx-date">报价日（留空为现在）</label>
          <Input id="fx-date" type="date" value={date} onChange={event => setDate(event.target.value)} />
        </div>
        <Button variant="primary"
          type="submit"
          disabled={upsert.isPending}
        >
          {upsert.isPending ? '保存中…' : '录入'}
        </Button>
        {saved && <p className="text-sm w-full" role="status">{saved}</p>}
        {error && <p className="text-sm text-red-700 w-full">{error}</p>}
      </form>
    </div>
  );
}

export default function FxPanel() {
  // AC13：默认收起；展开态不持久化（FS P1-1 未批准）。
  const [params] = useSearchParams();
  const prefill = { currency: params.get('fxCurrency'), date: params.get('fxDate') || '' };
  const [expanded, setExpanded] = useState(Boolean(prefill.currency));

  return (
    <Card bodyClassName="space-y-4">
      <button
        type="button"
        onClick={() => setExpanded(value => !value)}
        aria-expanded={expanded}
        className="w-full flex items-center justify-between"
      >
        <h2 className="font-semibold text-gray-800 flex items-center gap-2">
          <Scale className="w-4 h-4 text-gray-500" />
          家庭汇率（1 外币 = ¥人民币）
        </h2>
        {expanded ? (
          <ChevronDown className="w-4 h-4 text-gray-500" />
        ) : (
          <ChevronRight className="w-4 h-4 text-gray-500" />
        )}
      </button>

      {expanded && <FxPanelBody prefill={prefill} />}
    </Card>
  );
}
