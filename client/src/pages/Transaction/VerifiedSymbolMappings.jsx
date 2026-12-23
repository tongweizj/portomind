// #195：当前券商 + 报表格式下已核实的标的映射清单：回查「原代码 → 标的」及核实依据，可删除。
// 映射数据与依据全部来自服务端（#184）；复用与冲突判定在预览时由服务端完成。
import { Button } from '../../components/ui';
import { evidenceText } from '../../utils/importSession';
import { useRemoveSymbolMapping, useSymbolMappings } from '../../hooks/useTransactionImport';

export default function VerifiedSymbolMappings({ accountId, format, formatLabel, onRemoved, disabled }) {
  const { data: mappings = [], isLoading, isError } = useSymbolMappings(accountId, format);
  const remove = useRemoveSymbolMapping(accountId);
  if (isLoading || isError || mappings.length === 0) return null;
  const handleRemove = async (mapping) => {
    await remove.mutateAsync(mapping.id);
    onRemoved?.(mapping);
  };
  return (
    <details className="rounded-[14px] border border-gray-200 bg-white p-4 text-sm shadow-sm" aria-label="已核实的标的映射">
      <summary className="cursor-pointer font-semibold text-gray-800">已核实的标的映射（{formatLabel}，{mappings.length}）</summary>
      <p className="mt-2 text-xs text-gray-500">同券商同格式的报表遇到这些代码时自动采用；多个候选或币种冲突的行仍留待核对。</p>
      <ul className="mt-2 divide-y divide-gray-100">
        {mappings.map(mapping => (
          <li key={mapping.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <div>
              <strong>{mapping.key}</strong> → <strong>{mapping.assetSymbol}</strong>
              {mapping.crossCurrency && <span className="ml-2 text-xs text-gray-600">跨币种持有</span>}
              <div className="text-xs text-gray-600">依据：{evidenceText(mapping.evidence)}
                {mapping.verifiedAt ? ` · 核实于 ${new Date(mapping.verifiedAt).toLocaleDateString('zh-CN')}` : ''}</div>
            </div>
            <Button size="sm" variant="danger" disabled={disabled || remove.isPending} onClick={() => handleRemove(mapping)}
              aria-label={`删除映射 ${mapping.key}`}>删除</Button>
          </li>
        ))}
      </ul>
    </details>
  );
}
