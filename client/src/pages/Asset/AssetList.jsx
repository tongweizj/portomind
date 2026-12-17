// 标的列表（原「资产管理」，FS-asset-price-consolidation R2）
// 从「今日行情」屏底「查看所有标的 →」进入，不占顶层导航。
// 变更：新增全选/多选（为 P2 批量分类预留）、单一「状态」列、移除原「价格」动作。
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { Link, useNavigate } from 'react-router';
import { deleteAsset, getAssets } from '../../services/asset.service';
import { getApiErrorMessage } from '../../services/api.client';
import { ASSET_TYPES, ASSET_CLASSES } from '../../constants/enums';
import { colors } from '../../constants/design-tokens';
import { DataTable, TablePager } from '../../components/DataTable';
import { launchDateValue } from './launchDate';
import { Banner, Button, Card, Chip, Input, Select } from '../../components/ui';
import { ROUTES } from '../../constants/routes';

const typeLabels = Object.fromEntries(ASSET_TYPES.map(option => [option.value, option.label]));
const assetClassLabels = Object.fromEntries(ASSET_CLASSES.map(option => [option.value, option.label]));

function StatusBadge({ asset }) {
  const status = !asset.active
    ? { label: '已停用', color: colors.borderStrong }
    : asset.watchlist
      ? { label: '关注', color: colors.warn }
      : { label: '启用', color: colors.down };
  return (
    <span className="inline-flex items-center gap-1.5 text-xs" style={{ color: colors.textSecondary }}>
      <span style={{ width: 7, height: 7, borderRadius: '50%', backgroundColor: status.color }} />
      {status.label}
    </span>
  );
}

function AssetClassChip({ value }) {
  if (!value) return <span className="text-gray-400">未分类</span>;
  return <Chip tone="neutral">{assetClassLabels[value] || value}</Chip>;
}

export default function AssetList() {
  const navigate = useNavigate();
  const [assets, setAssets] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [total, setTotal] = useState(0);
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState('symbol');
  const [sortOrder, setSortOrder] = useState('asc');
  const [assetClassFilter, setAssetClassFilter] = useState('');
  const [selected, setSelected] = useState(() => new Set());

  const totalPages = useMemo(() => Math.max(Math.ceil(total / pageSize), 1), [total, pageSize]);

  const loadAssets = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const result = await getAssets({
        page, pageSize, search, sortBy, sortOrder,
        assetClass: assetClassFilter || undefined
      });
      setAssets(result.data);
      setTotal(result.pagination.total);
    } catch (err) {
      setError(getApiErrorMessage(err, '获取标的列表失败'));
    } finally {
      setLoading(false);
    }
  }, [page, pageSize, search, sortBy, sortOrder, assetClassFilter]);

  useEffect(() => {
    loadAssets();
  }, [loadAssets]);

  const submitSearch = (event) => {
    event.preventDefault();
    setPage(1);
    setSearch(searchInput.trim());
  };

  const clearSearch = () => {
    setSearchInput('');
    setSearch('');
    setPage(1);
  };

  const allSelected = assets.length > 0 && assets.every(asset => selected.has(asset._id));

  const toggleAll = () => {
    setSelected(prev => {
      const next = new Set(prev);
      if (allSelected) assets.forEach(asset => next.delete(asset._id));
      else assets.forEach(asset => next.add(asset._id));
      return next;
    });
  };

  const toggleOne = (id) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleDelete = async (asset) => {
    if (!window.confirm(`确定要删除标的 ${asset.symbol} 吗？`)) return;
    try {
      await deleteAsset(asset._id);
      setSelected(prev => {
        const next = new Set(prev);
        next.delete(asset._id);
        return next;
      });
      if (assets.length === 1 && page > 1) setPage(value => value - 1);
      else await loadAssets();
    } catch (err) {
      setError(getApiErrorMessage(err, '删除标的失败'));
    }
  };

  return (
    <div className="space-y-6 relative">
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="text-sm" style={{ color: colors.textSecondary }}>
            全部投资标的的主数据，共 {total} 个标的。支持增删改与多选（为批量分类预留）。
          </p>
        </div>
        <Button variant="primary" onClick={() => navigate(ROUTES.ASSET_NEW())}>
          <Plus className="w-4 h-4" /> 添加标的
        </Button>
      </div>

      <Card bodyClassName="flex flex-wrap items-end gap-3">
        <form onSubmit={submitSearch} className="flex items-end gap-2">
          <label className="text-sm">
            <span className="block mb-1" style={{ color: colors.textSecondary }}>搜索代码、名称或标签</span>
            <Input
              value={searchInput}
              onChange={event => setSearchInput(event.target.value)}
              placeholder="例如 VTI 或 基金"
              maxLength={100}
            />
          </label>
          <Button type="submit" variant="primary">搜索</Button>
          {search && <Button onClick={clearSearch}>清除</Button>}
        </form>

        <label className="text-sm">
          <span className="block mb-1" style={{ color: colors.textSecondary }}>大类</span>
          <Select
            value={assetClassFilter}
            onChange={event => { setAssetClassFilter(event.target.value); setPage(1); }}
          >
            <option value="">全部</option>
            {ASSET_CLASSES.map(option => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
            <option value="unclassified">未分类</option>
          </Select>
        </label>
        <label className="text-sm">
          <span className="block mb-1" style={{ color: colors.textSecondary }}>排序字段</span>
          <Select
            value={sortBy}
            onChange={event => { setSortBy(event.target.value); setPage(1); }}
          >
            <option value="symbol">代码</option>
            <option value="name">名称</option>
            <option value="market">市场</option>
            <option value="type">类型</option>
            <option value="assetClass">大类</option>
            <option value="active">启用状态</option>
            <option value="watchlist">关注状态</option>
            <option value="createdAt">创建时间</option>
          </Select>
        </label>
        <label className="text-sm">
          <span className="block mb-1" style={{ color: colors.textSecondary }}>顺序</span>
          <Select
            value={sortOrder}
            onChange={event => { setSortOrder(event.target.value); setPage(1); }}
          >
            <option value="asc">升序</option>
            <option value="desc">降序</option>
          </Select>
        </label>
      </Card>

      {error && <Banner tone="danger">{error}</Banner>}
      {selected.size > 0 && (
        <div className="text-sm" style={{ color: colors.textSecondary }}>
          已选择 {selected.size} 个标的 · 批量分类将于 P2 提供
        </div>
      )}
      {loading ? (
        <p style={{ color: colors.textSecondary }}>加载中…</p>
      ) : (
        <DataTable
          label="标的列表"
          rows={assets}
          rowKey="_id"
          empty="没有匹配的标的记录。"
          columns={[
            {
              key: 'select',
              width: 36,
              title: (
                <input
                  type="checkbox"
                  checked={allSelected}
                  onChange={toggleAll}
                  title="全选本页"
                  aria-label="全选本页"
                  style={{ accentColor: colors.brand }}
                />
              ),
              render: asset => (
                <input
                  type="checkbox"
                  checked={selected.has(asset._id)}
                  onChange={() => toggleOne(asset._id)}
                  aria-label={`选择 ${asset.symbol}`}
                  style={{ accentColor: colors.brand }}
                />
              ),
            },
            {
              key: 'symbol', title: '代码', nowrap: true,
              render: asset => (
                <Link to={ROUTES.ASSET_DETAIL(asset._id)} style={{ color: colors.brand }} className="font-semibold hover:underline">
                  {asset.symbol}
                </Link>
              ),
            },
            { key: 'name', title: '名称' },
            { key: 'market', title: '市场', nowrap: true },
            { key: 'currency', title: '币种', nowrap: true },
            { key: 'type', title: '类型', nowrap: true, render: asset => typeLabels[asset.type] || asset.type },
            { key: 'launchDate', title: '上市 / 成立日期', nowrap: true, render: asset => launchDateValue(asset.launchDate) || '未知' },
            { key: 'assetClass', title: '大类', nowrap: true, render: asset => <AssetClassChip value={asset.assetClass} /> },
            { key: 'tags', title: '标签', render: asset => asset.tags?.join('、') || '—' },
            { key: 'status', title: '状态', nowrap: true, render: asset => <StatusBadge asset={asset} /> },
            {
              key: 'actions', title: '操作', nowrap: true,
              render: asset => (
                <span className="space-x-3">
                  <Link to={ROUTES.ASSET_EDIT(asset._id)} style={{ color: colors.brand }} className="hover:underline">编辑</Link>
                  <Button variant="danger-link" onClick={() => handleDelete(asset)}>
                    <Trash2 className="w-4 h-4" /> 删除
                  </Button>
                </span>
              ),
            },
          ]}
          footer={(
            <TablePager
              page={page}
              totalPages={totalPages}
              onPageChange={setPage}
              summary={(
                <label>
                  每页
                  <Select
                    value={pageSize}
                    onChange={event => { setPageSize(Number(event.target.value)); setPage(1); }}
                    className="mx-2"
                  >
                    {[10, 20, 50].map(size => <option key={size} value={size}>{size}</option>)}
                  </Select>
                  条
                </label>
              )}
            />
          )}
        />
      )}
    </div>
  );
}
