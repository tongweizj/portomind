// src/pages/Transaction/ImportInstrumentIssues.jsx
// #110（Spec #109）：预览中集中处理缺失标的。分组、候选、缺失判定全部来自服务端 instrumentIssues，
// 页面只展示并收集「本批手动选择」（写入 symbolMap[group.key]，重新预览时由服务端应用）。
//   - 待添加标的（kind=missing）：目录中缺少，添加入口由 renderMissingAction 提供（#111）；
//   - 待匹配已有标的（kind=match）：从候选中选择，或搜索候选之外的已有标的。
import { useState } from 'react';
import { Search } from 'lucide-react';
import { MARKET_LABELS } from '../../constants/enums';
import { useAssetSearch } from '../../hooks/useAssets';
import { Button, Input, Select } from '../../components/ui';
import { canDeclareCrossCurrency, EVIDENCE_SOURCE_LABELS } from '../../utils/importSession';

function describeAsset(asset) {
  if (!asset) return '';
  return [asset.symbol, asset.name, MARKET_LABELS[asset.market] || asset.market, asset.currency].filter(Boolean).join(' · ');
}

// 交互稿 .asset-row：说明在左、操作在右，窄屏换行；行间以上边框分隔
const ROW_CLASS = 'flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-gray-200 py-3';

function GroupHeading({ group, children }) {
  return (
    <div className="min-w-0 flex-1 space-y-0.5">
      <div>
        <strong>{group.rawSymbol}</strong>
        <span className="text-gray-600"> · {group.rowCount} 行</span>
      </div>
      <div className="text-xs text-gray-600">
        市场 {group.market ? (MARKET_LABELS[group.market] || group.market) : '未提供'}
        {' · '}证券交易币种 {group.currency || '未提供'}
        {' · '}报表第 {group.rowNumbers.join('、')} 行
      </div>
      {group.reason && <div className="text-xs text-amber-800">{group.reason}</div>}
      {children}
    </div>
  );
}

function AssetSearch({ onPick, disabled }) {
  const [keyword, setKeyword] = useState('');
  const { data: results = [], isFetching, isError } = useAssetSearch(keyword);
  return (
    <div className="w-80 max-w-full space-y-1">
      <div className="flex items-center gap-2">
        <Search className="h-4 w-4 text-gray-500" aria-hidden="true" />
        <Input size="sm" value={keyword} disabled={disabled} placeholder="搜索已有标的（代码或名称）"
          aria-label="搜索已有标的" className="min-w-0 flex-1" onChange={e => setKeyword(e.target.value)} />
        {isFetching && <span className="text-xs text-gray-500">搜索中…</span>}
      </div>
      {isError && <div className="text-xs text-red-700">搜索失败，请重试</div>}
      {keyword.trim() && !isFetching && !isError && results.length === 0 && (
        <div className="text-xs text-gray-500">没有找到匹配的已有标的</div>
      )}
      {keyword.trim() && results.length > 0 && (
        <ul className="max-h-40 overflow-auto rounded border text-sm">
          {results.map(asset => (
            <li key={asset.symbol}>
              <button type="button" disabled={disabled}
                className="w-full px-2 py-1 text-left hover:bg-gray-50"
                onClick={() => { onPick(asset); setKeyword(''); }}>
                {describeAsset(asset)}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// #195：把本批选择保存为已核实映射——依据（来源 + 凭据说明）必填，保存后同券商同格式的后续批次自动复用
function SaveMappingForm({ group, assetSymbol, assetCurrency, onSave, saved, disabled }) {
  const [source, setSource] = useState('statement');
  const [reference, setReference] = useState('');
  const [note, setNote] = useState('');
  const [crossCurrency, setCrossCurrency] = useState(false);
  const declarable = canDeclareCrossCurrency(group.key, assetCurrency);
  const [state, setState] = useState({ busy: false, error: null });
  const submit = async () => {
    setState({ busy: true, error: null });
    try { await onSave(group, { assetSymbol, source, reference, note, crossCurrency: declarable && crossCurrency }); setState({ busy: false, error: null }); }
    catch (err) { setState({ busy: false, error: err.message || '保存失败' }); }
  };
  return (
    <details className="w-full text-sm" open={Boolean(saved)}>
      <summary className="cursor-pointer text-blue-700">保存为已核实映射（后续同券商同格式报表复用）</summary>
      <div className="mt-2 space-y-2 rounded border p-3">
        <p className="text-xs text-gray-600">
          {group.rawSymbol}{group.currency ? `（${group.currency}）` : ''} → {assetSymbol}。请核对资产币种、市场与证券身份，并写明依据。
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Select size="sm" value={source} disabled={disabled || state.busy} aria-label={`${group.rawSymbol} 依据来源`} onChange={e => setSource(e.target.value)}>
            {Object.entries(EVIDENCE_SOURCE_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </Select>
          <Input size="sm" value={reference} disabled={disabled || state.busy} placeholder="凭据说明（如 2021-11 月结单第 3 页）" aria-label={`${group.rawSymbol} 依据凭据`}
            className="w-72 max-w-full" onChange={e => setReference(e.target.value)} />
          <Input size="sm" value={note} disabled={disabled || state.busy} placeholder="备注（可选）" aria-label={`${group.rawSymbol} 依据备注`}
            className="w-48 max-w-full" onChange={e => setNote(e.target.value)} />
          <Button size="sm" variant="primary" disabled={disabled || state.busy || !reference.trim()} onClick={submit}>
            {state.busy ? '保存中…' : '保存映射'}
          </Button>
        </div>
        {declarable && (
          <label className="flex items-start gap-2 text-xs text-gray-700">
            <input type="checkbox" className="mt-0.5" checked={crossCurrency} disabled={disabled || state.busy}
              onChange={e => setCrossCurrency(e.target.checked)} />
            <span>跨币种持有：报表按另一币种记账持有这只 {assetCurrency} 标的。勾选后股息与划转行按此映射入账；没有汇率的买卖行仍待核对。请在依据中写明。</span>
          </label>
        )}
        {state.error && <div className="text-xs text-red-700" role="alert">{state.error}</div>}
        {saved && <div className="text-xs text-emerald-700">已保存为已核实映射：{saved}</div>}
      </div>
    </details>
  );
}

function MatchGroup({ group, resolved, selected, applied, selectedAsset, onSelect, onSaveMapping, savedMapping, disabled }) {
  const options = [...group.candidates];
  if (selectedAsset && !options.some(item => item.symbol === selectedAsset.symbol)) options.push(selectedAsset);
  const pending = (selected || '') !== (applied || '');
  return (
    <li className={ROW_CLASS}>
      <GroupHeading group={group}>
        {selected && (
          <div className="text-sm">
            已选择 <strong>{describeAsset(selectedAsset) || selected}</strong>
            {pending && <span className="ml-2 text-amber-700">已修改标的选择，请重新预览。</span>}
            {!pending && resolved && <span className="ml-2 text-emerald-700">已匹配</span>}
          </div>
        )}
        {!selected && applied && <div className="text-sm text-amber-700">已清除标的选择，请重新预览。</div>}
      </GroupHeading>
      <div className="flex w-full flex-col items-end gap-2 sm:w-auto">
        <Select size="sm" value={selected || ''} disabled={disabled} aria-label={`为 ${group.rawSymbol} 选择已有标的`}
          className="w-80 max-w-full"
          onChange={e => onSelect(group.key, options.find(item => item.symbol === e.target.value) || null)}>
          <option value="">选择已有标的…</option>
          {options.map(item => <option key={item.symbol} value={item.symbol}>{describeAsset(item)}</option>)}
        </Select>
        <AssetSearch disabled={disabled} onPick={asset => onSelect(group.key, asset)} />
      </div>
      {selected && onSaveMapping && (
        <SaveMappingForm key={`${group.key}-${selected}`} group={group} assetSymbol={selected} assetCurrency={selectedAsset?.currency ?? group.candidates.find(item => item.symbol === selected)?.currency} onSave={onSaveMapping} saved={savedMapping?.assetSymbol === selected ? savedMapping.text : null} disabled={disabled} />
      )}
    </li>
  );
}

/**
 * @param {{
 *   issues: Array, matchedGroups: Array, symbolMap: Object, appliedSymbolMap: Object,
 *   selectedAssets: Object, savedInstruments?: Object, onSelect: (key:string, asset:Object|null)=>void,
 *   renderMissingAction?: (group:Object)=>import('react').ReactNode, disabled?: boolean
 * }} props
 * matchedGroups：此前出现过、已按本批选择匹配成功（不在当前 issues 中）的组，保留以便核对或改选。
 */
export default function ImportInstrumentIssues({
  issues, matchedGroups = [], symbolMap, appliedSymbolMap, selectedAssets, savedInstruments = {}, onSelect, onSaveMapping, savedMappings = {}, renderMissingAction, disabled,
}) {
  const missing = issues.filter(group => group.kind === 'missing');
  const matching = [
    ...issues.filter(group => group.kind === 'match').map(group => ({ group, resolved: false })),
    ...matchedGroups.map(group => ({ group, resolved: true })),
  ];
  if (!missing.length && !matching.length) return null;
  const missingRows = missing.reduce((sum, group) => sum + group.rowCount, 0);
  // 交互稿：两块各自整宽、上下排列；「待添加标的」为琥珀色提示面板
  return (
    <div className="space-y-4">
      {missing.length > 0 && (
        <section className="space-y-3 rounded-[14px] border border-amber-200 bg-[#fffbf2] p-5 shadow-sm text-sm" aria-label="待添加标的">
          <div>
            <h3 className="text-[17px] font-bold text-gray-900">待添加标的 · {missing.length} 个，涉及 {missingRows} 行</h3>
            <p className="mt-0.5 text-sm text-gray-500">每个标的只添加一次。可先添加多个，回到这里统一点「重新预览」。</p>
          </div>
          <ul>
            {missing.map(group => (
              <li key={group.key} className={ROW_CLASS}>
                <GroupHeading group={group}>
                  {savedInstruments[group.key] && (
                    <div className="text-sm text-emerald-700">已保存 {savedInstruments[group.key].symbol} · 待重新预览</div>
                  )}
                </GroupHeading>
                <div className="flex shrink-0 items-center gap-2">{renderMissingAction?.(group)}</div>
              </li>
            ))}
          </ul>
        </section>
      )}
      {matching.length > 0 && (
        <section className="space-y-3 rounded-[14px] border border-gray-200 bg-white p-5 shadow-sm text-sm" aria-label="待匹配已有标的">
          <div>
            <h3 className="text-[17px] font-bold text-gray-900">待匹配已有标的（{matching.filter(item => !item.resolved).length}）</h3>
            <p className="mt-0.5 text-sm text-gray-500">按券商记录选择对应标的，或搜索候选之外的已有标的，再重新预览。一次选择作用于整组流水，仅限本批。</p>
          </div>
          <ul>
            {matching.map(({ group, resolved }) => (
              <MatchGroup key={group.key} group={group} resolved={resolved} disabled={disabled}
                selected={symbolMap[group.key]} applied={appliedSymbolMap[group.key]}
                selectedAsset={selectedAssets[group.key]} onSelect={onSelect}
                onSaveMapping={onSaveMapping} savedMapping={savedMappings[group.key]} />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
