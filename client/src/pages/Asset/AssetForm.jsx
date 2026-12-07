// ✅ 文件：src/pages/AssetForm.jsx
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { createAsset, getAssetById, updateAsset } from '../../services/asset.service';
import { getApiErrorMessage } from '../../services/api.client';
import { ASSET_TYPES, ASSET_CLASSES, ASSET_MARKETS, ASSET_CURRENCIES } from '../../constants/enums';
import { launchDateValue } from './launchDate';
import { CRON_STATUS_QUERY_KEY } from '../../hooks/useCronStatus';
import { Button, Card, Input, Select } from '../../components/ui';

export default function AssetForm() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { id } = useParams();
  const isEdit = !!id;

  const [form, setForm] = useState({
    symbol: '',
    name: '',
    market: 'US',
    currency: 'USD',
    type: 'stock',
    assetClass: '',
    tags: '',
    active: true,
    watchlist: false
  });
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
      if (isEdit) await updateAsset(id, submitData);
      else await createAsset(submitData);
      if (isEdit && dateChanged) {
        await queryClient.invalidateQueries({ queryKey: CRON_STATUS_QUERY_KEY, refetchType: 'all' });
      }
      navigate('/instruments');
    } catch (err) {
      console.error('Error saving asset:', err);
      setError(getApiErrorMessage(err, '保存标的失败'));
    }
  };

  return (
    <div className="max-w-xl mx-auto space-y-6">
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
          >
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
          >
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
