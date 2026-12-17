// ✅ 文件：src/pages/AssetForm.jsx
// #111：新建时可由 query 预填 symbol / market / currency。from=import（导入预览「去添加」在新标签页打开）时，
// 保存后不跳转：显示已保存的完整代码与「切回导入页重新预览」提示，并通知导入页（importInstrumentChannel）。
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { createAsset, getAssetById, updateAsset } from '../../services/asset.service';
import { getApiErrorMessage } from '../../services/api.client';
import { ASSET_TYPES, ASSET_CLASSES, ASSET_MARKETS, ASSET_CURRENCIES, MARKET_LABELS } from '../../constants/enums';
import { ROUTES } from '../../constants/routes';
import { launchDateValue } from './launchDate';
import { CRON_STATUS_QUERY_KEY } from '../../hooks/useCronStatus';
import { Banner, Button, Card, Input, Select } from '../../components/ui';
import { notifyInstrumentSaved } from '../../utils/importInstrumentChannel';

const MARKET_VALUES = new Set(ASSET_MARKETS.map(option => option.value));
const CURRENCY_VALUES = new Set(ASSET_CURRENCIES.map(option => option.value));

// 只接受合法枚举值；非法或缺失的预填项回落到默认值（从导入打开时为空、必选，由用户在表单中选择）
function readPrefill(searchParams) {
  const symbol = (searchParams.get('symbol') || '').trim();
  const market = searchParams.get('market');
  const currency = searchParams.get('currency');
  return {
    ...(symbol ? { symbol } : {}),
    ...(MARKET_VALUES.has(market) ? { market } : {}),
    ...(CURRENCY_VALUES.has(currency) ? { currency } : {}),
  };
}

// 导入页的回传上下文：run 区分导入页实例，key 为标的分组键
function readImportContext(searchParams) {
  if (searchParams.get('from') !== 'import') return null;
  const run = searchParams.get('run');
  const key = searchParams.get('key');
  return run && key ? { run, key, rows: searchParams.get('rows') } : null;
}

// #143 本次保存触发了历史价格导入时的提示与任务入口。
function HistoryTaskBanner({ saved }) {
  const queued = saved.historyTask.state === 'QUEUED';
  return (
    <Banner tone={queued ? 'info' : 'warning'} title={queued ? '历史价格已排队' : '历史价格待排队'}>
      {queued ? '后台任务会导入历史价格，期间标的可以正常使用。' : '标的已保存，系统稍后会自动补登记导入任务。'}
      <Link className="ml-2 underline" to={ROUTES.PRICE_HISTORY(saved.symbol)}>查看任务进度</Link>
    </Banner>
  );
}

function ImportSavedPanel({ saved }) {
  const [closeFailed, setCloseFailed] = useState(false);
  const closeTab = () => {
    window.close();
    // 浏览器拒绝关闭时（如本页非脚本打开）留在本页并提示
    setTimeout(() => setCloseFailed(!window.closed), 200);
  };
  return (
    <Card bodyClassName="space-y-3">
      <Banner tone="success" title={`已保存 ${saved.symbol}`}>
        关闭此标签页或切回导入页，点击「重新预览」后该标的才会应用到导入流水。
      </Banner>
      {saved.historyTask && <HistoryTaskBanner saved={saved} />}
      <div className="text-sm text-gray-700">
        {[saved.name, MARKET_LABELS[saved.market] || saved.market, saved.currency].filter(Boolean).join(' · ')}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" onClick={closeTab}>关闭此标签页</Button>
        {saved._id && <Button to={ROUTES.ASSET_DETAIL(saved._id)}>查看标的</Button>}
      </div>
      {closeFailed && <p className="text-sm text-amber-700">浏览器未允许关闭此标签页，可以直接切回原来的导入标签页。</p>}
    </Card>
  );
}

export default function AssetForm() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { id } = useParams();
  const isEdit = !!id;
  const [searchParams] = useSearchParams();
  const importContext = isEdit ? null : readImportContext(searchParams);

  const [form, setForm] = useState(() => ({
    symbol: '',
    name: '',
    // 从导入预览打开时报表未给出的市场 / 币种留空必选，由用户选择，不默认成美国 / USD
    market: importContext ? '' : 'US',
    currency: importContext ? '' : 'USD',
    type: 'stock',
    assetClass: '',
    tags: '',
    active: true,
    watchlist: false,
    ...(isEdit ? {} : readPrefill(searchParams))
  }));
  const [savedForImport, setSavedForImport] = useState(null);
  const [savedWithTask, setSavedWithTask] = useState(null);
  const [launchDate, setLaunchDate] = useState('');
  const [originalLaunchDate, setOriginalLaunchDate] = useState('');
  const [error, setError] = useState(null);
  useEffect(() => {
    if (isEdit) {
      getAssetById(id).then(({ launchDate: storedLaunchDate, ...asset }) => {
        const value = launchDateValue(storedLaunchDate);
        setLaunchDate(value);
        setOriginalLaunchDate(value);
        setForm({
          ...asset,
          tags: asset.tags?.join(', ') || ''
        });
      }).catch(err => setError(getApiErrorMessage(err, '加载标的失败')));
    }
  }, [id, isEdit]);

  const handleChange = (e) => {
    const { name, value, type, checked } = e.target;
    const val = type === 'checkbox' ? checked : value;
    setForm({ ...form, [name]: val });
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError(null);
    const submitData = {
      ...form,
      tags: form.tags.split(',').map(t => t.trim()).filter(Boolean)
    };
    const dateChanged = launchDate !== originalLaunchDate;
    if (dateChanged) submitData.launchDate = launchDate || null;
    try {
      const saved = isEdit ? await updateAsset(id, submitData) : await createAsset(submitData);
      if (isEdit && dateChanged) {
        await queryClient.invalidateQueries({ queryKey: CRON_STATUS_QUERY_KEY, refetchType: 'all' });
      }
      if (importContext) {
        // 从导入预览打开：留在本页提示返回导入页；只通知展示信息，是否匹配仍由重新预览判定
        const { run, key } = importContext;
        notifyInstrumentSaved({ run, key, symbol: saved.symbol, market: saved.market, currency: saved.currency });
        setSavedForImport(saved);
        return;
      }
      if (saved.historyTask) {
        setSavedWithTask(saved);
        return;
      }
      navigate(ROUTES.ASSET_LIST);
    } catch (err) {
      console.error('Error saving asset:', err);
      setError(getApiErrorMessage(err, '保存标的失败'));
    }
  };

  if (savedForImport) {
    return (
      <div className="max-w-xl mx-auto space-y-6">
        <ImportSavedPanel saved={savedForImport} />
      </div>
    );
  }

  if (savedWithTask) {
    return (
      <div className="max-w-xl mx-auto space-y-6">
        <Card bodyClassName="space-y-3">
          <Banner tone="success" title={`已保存 ${savedWithTask.symbol}`} />
          <HistoryTaskBanner saved={savedWithTask} />
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" to={ROUTES.ASSET_LIST}>返回标的列表</Button>
            <Button to={ROUTES.ASSET_DETAIL(savedWithTask._id)}>查看标的</Button>
          </div>
        </Card>
      </div>
    );
  }

  return (
    <div className="max-w-xl mx-auto space-y-6">
      {importContext && (
        <Banner tone="info" title="添加导入报表中的标的">
          已带入报表代码、市场和证券交易币种（报表未提供的需手动选择），请核对并补全其余字段。
          {importContext.rows ? `影响报表第 ${importContext.rows} 行。` : ''}
          保存后切回导入标签页点击「重新预览」；不保存直接关闭本页，该标的仍待添加。
        </Banner>
      )}
      <Card as="form" bodyClassName="space-y-4" onSubmit={handleSubmit}>
        <div>
          <label className="block text-sm text-gray-700 mb-1">代码</label>
          <Input block
            name="symbol"
            value={form.symbol}
            onChange={handleChange}
            placeholder="如 AAPL, 600519.SS"
            required
          />
        </div>

        <div>
          <label className="block text-sm text-gray-700 mb-1">名称</label>
          <Input block
            name="name"
            value={form.name}
            onChange={handleChange}
            placeholder="如 苹果公司"
            required
          />
        </div>

        <div>
          <label className="block text-sm text-gray-700 mb-1">市场</label>
          <Select block
            name="market"
            value={form.market}
            onChange={handleChange}
            required
          >
            {!form.market && <option value="" disabled>请选择市场</option>}
            {ASSET_MARKETS.map(option => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </Select>
        </div>

        <div>
          <label className="block text-sm text-gray-700 mb-1">币种</label>
          <Select block
            name="currency"
            value={form.currency}
            onChange={handleChange}
            required
          >
            {!form.currency && <option value="" disabled>请选择币种</option>}
            {ASSET_CURRENCIES.map(option => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </Select>
        </div>

        <div>
          <label className="block text-sm text-gray-700 mb-1">类型</label>
          <Select block
            name="type"
            value={form.type}
            onChange={handleChange}
          >
            {ASSET_TYPES.map(option => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </Select>
        </div>

        <div>
          <label htmlFor="asset-launch-date" className="block text-sm text-gray-700 mb-1">上市 / 成立日期</label>
          <Input block id="asset-launch-date" type="date" name="launchDate" value={launchDate}
            onChange={event => setLaunchDate(event.target.value)} />
          <p className="text-xs text-gray-500 mt-1">留空表示未知。</p>
        </div>

        <div>
          <label className="block text-sm text-gray-700 mb-1">大类（用于大类配置层）</label>
          <Select block
            name="assetClass"
            value={form.assetClass || ''}
            onChange={handleChange}
          >
            <option value="">未分类</option>
            {ASSET_CLASSES.map(option => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </Select>
          <p className="text-xs text-gray-400 mt-1">与证券类型正交：黄金 ETF 的证券类型是 ETF，大类选「黄金类」。</p>
        </div>

        <div>
          <label className="block text-sm text-gray-700 mb-1">标签（多个用英文逗号分隔）</label>
          <Input block
            name="tags"
            value={form.tags}
            onChange={handleChange}
            placeholder="如 growth, tech"
          />
        </div>

        <div className="space-y-3 rounded border p-3">
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              name="active"
              checked={form.active}
              onChange={handleChange}
              className="mt-1"
            />
            <span className="text-sm text-gray-700">
              <strong>启用</strong>：允许该资产用于交易选择、行情同步等业务流程。
            </span>
          </label>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              name="watchlist"
              checked={form.watchlist}
              onChange={handleChange}
              className="mt-1"
            />
            <span className="text-sm text-gray-700">
              <strong>关注</strong>：仅表示用户希望重点查看，与是否启用相互独立。
            </span>
          </label>
        </div>

        <Button variant="primary"
          type="submit"
        >
          保存
        </Button>
        {error && <div style={{ color: 'red' }}>{error}</div>}
      </Card>
    </div>
  );
}
