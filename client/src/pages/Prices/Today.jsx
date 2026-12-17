// 今日行情（FS-asset-price-consolidation R3/R6/R7）
//
// 独立审查 B-1/B-2 修复：本页底座由「当日价格行」改为「标的全集」。
// 原实现的致命问题：以 getTodayPrices（仅返回 [今日00:00, 明日00:00) 的记录）作为行来源，
// 于是「最近更新」恒为 0 天、缺口永远看不出来；
// 且今天没有价格的标的会直接从列表消失，与「让过期标的可见」的设计意图相反。
// 现改为：行 = 全部标的，价格与新鲜度按 symbol 合并而来。
//
// #46：最新价、市场日期、来源与过期标记取自 /prices/latest；日价格窗口只用来算涨跌幅。
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { Search } from 'lucide-react';
import { getLatestPriceStatus, getPricesByDate } from '../../services/price.service';
import { getAssets } from '../../services/asset.service';
import { getApiErrorMessage } from '../../services/api.client';
import { ASSET_CLASSES } from '../../constants/enums';
import { colors, radii } from '../../constants/design-tokens';
import { DataTable } from '../../components/DataTable';
import {
  CHANGE_LOOKBACK_DAYS,
  assetClassLabels,
  daysSince,
  describeAge,
  fmtChange,
  fmtPrice,
  localDateStr,
  NEW_ASSET_GRACE_DAYS,
} from '../../utils/priceDisplay';
import { Banner, Button, Chip, Input, Select } from '../../components/ui';
import { ROUTES } from '../../constants/routes';
import { describeFreshness } from '../../utils/priceFreshness';
import { priceSourceLabel } from './priceSource';

const PAGE_SIZE = 200;

/**
 * 拉取最近 days 个日历日的价格，按 symbol 算出涨跌幅（末两个有价日）。
 *
 * 按**查询日**归组，而不是解析每行的 timestamp 再切日：请求本身按日发起，查询日即市场日。
 */
async function loadChanges(days) {
  const dates = Array.from({ length: days }, (_, i) => localDateStr(i));
  const settled = await Promise.allSettled(
    dates.map(date => getPricesByDate(date, { page: 1, pageSize: PAGE_SIZE }))
  );

  const failedCount = settled.filter(r => r.status === 'rejected').length;
  const bySymbol = new Map();

  settled.forEach((res, i) => {
    if (res.status !== 'fulfilled') return;
    const date = dates[i];
    (res.value?.data || []).forEach(row => {
      if (row.price == null || !row.symbol) return;
      const tsMs = new Date(row.timestamp).getTime();
      if (!Number.isFinite(tsMs)) return;

      if (!bySymbol.has(row.symbol)) bySymbol.set(row.symbol, new Map());
      const byDay = bySymbol.get(row.symbol);
      // 同一天可能有多条（重复同步），保留当天最后一条
      const day = byDay.get(date);
      if (!day || tsMs > day.tsMs) byDay.set(date, { price: Number(row.price), tsMs });
    });
  });

  const changeBySymbol = new Map();
  bySymbol.forEach((byDay, symbol) => {
    const series = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, v]) => v.price);
    if (series.length < 2) return;
    const last = series[series.length - 1];
    const prev = series[series.length - 2];
    if (prev) changeBySymbol.set(symbol, ((last - prev) / prev) * 100);
  });

  return { changeBySymbol, failedCount };
}

export default function Today() {
  const navigate = useNavigate();
  const [items, setItems] = useState([]);
  const [assetTotal, setAssetTotal] = useState(0);
  const [partialFailure, setPartialFailure] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [watchFilter, setWatchFilter] = useState('');
  const [classFilter, setClassFilter] = useState('');

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      setError('');
      setPartialFailure(false);
      try {
        // 一次并行发出：资产、最新价状态与 N 次日价格，仅 1 个 RTT
        const [assetRes, latest, changes] = await Promise.all([
          getAssets({ page: 1, pageSize: 100 }),
          getLatestPriceStatus(),
          loadChanges(CHANGE_LOOKBACK_DAYS),
        ]);
        const latestBySymbol = new Map(latest.map(row => [row.symbol, row]));
        if (cancelled) return;

        const assets = assetRes.data || [];
        const mapped = assets.map(asset => {
          const px = latestBySymbol.get(asset.symbol);
          const createdDays = daysSince(asset.createdAt);
          return {
            key: asset._id,
            assetId: asset._id,
            symbol: asset.symbol,
            name: asset.name || asset.symbol,
            market: asset.market,
            currency: asset.currency,
            price: px?.price ?? null,
            priceDate: px?.priceDate ?? null,
            stale: px?.stale ?? null,
            source: px?.source ?? null,
            change: changes.changeBySymbol.get(asset.symbol) ?? null,
            isNew: createdDays != null && createdDays < NEW_ASSET_GRACE_DAYS,
            assetClass: asset.assetClass,
            watchlist: !!asset.watchlist,
            active: asset.active !== false,
          };
        });

        setItems(mapped);
        // 用服务端返回的总数而非本页条数，否则标的多于 100 时「共 N 个」会少报
        setAssetTotal(assetRes.pagination?.total ?? assets.length);
        setPartialFailure(changes.failedCount > 0);
      } catch (err) {
        if (!cancelled) setError(getApiErrorMessage(err, '获取今日行情失败'));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => { cancelled = true; };
  }, []);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter(item => {
      if (q && !(item.name.toLowerCase().includes(q) || item.symbol.toLowerCase().includes(q))) return false;
      if (watchFilter === 'watch' && !item.watchlist) return false;
      if (classFilter && item.assetClass !== classFilter) return false;
      return true;
    });
  }, [items, search, watchFilter, classFilter]);

  // 仅当「一个标的都没有」时才是真正的空态；有标的但无价格不属于空态（审查 B-2）
  const isTrulyEmpty = !loading && !error && assetTotal === 0;

  return (
    <div className="space-y-4">
      <div>
        <p style={{ color: colors.textSecondary, fontSize: 13, margin: 0 }}>
          跨资产每日监控 · 只读快视图。一眼扫完全部持仓的最新价与涨跌幅，点击任一行下钻到「标的详情」。
          {' '}价格是否过期按各市场交易日历判断。
        </p>
      </div>

      {/* 工具栏 */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative" style={{ flex: 1, minWidth: 220 }}>
          <Search
            size={15}
            color={colors.textMuted}
            style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none' }}
          />
          <Input
            block
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="按名称 / 代码搜索…"
            aria-label="按名称或代码搜索"
            style={{ paddingLeft: 34 }}
          />
        </div>
        <Select value={watchFilter} onChange={e => setWatchFilter(e.target.value)} aria-label="关注筛选">
          <option value="">全部标的</option>
          <option value="watch">仅关注</option>
        </Select>
        <Select value={classFilter} onChange={e => setClassFilter(e.target.value)} aria-label="大类筛选">
          <option value="">全部大类</option>
          {ASSET_CLASSES.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        </Select>
        <span style={{ fontSize: 12, color: colors.textMuted }}>
          共 {filtered.length} 个标的
          {assetTotal > items.length && `（服务端共 ${assetTotal} 个，当前仅加载前 ${items.length} 个）`}
        </span>
      </div>

      {error && <Banner tone="danger">{error}</Banner>}

      {partialFailure && (
        <div
          style={{
            fontSize: 12,
            color: colors.textSecondary,
            backgroundColor: colors.bgPage,
            border: `1px solid ${colors.border}`,
            borderRadius: radii.md,
            padding: '8px 12px',
          }}
        >
          部分日期的行情加载失败，相关标的的涨跌幅可能不准或显示为「—」。可稍后刷新重试。
        </div>
      )}

      {loading ? (
        <p style={{ color: colors.textSecondary }}>加载中…</p>
      ) : isTrulyEmpty ? (
        <div style={{ textAlign: 'center', color: colors.textMuted, padding: '40px 20px', fontSize: 13 }}>
          <div style={{ fontSize: 30, marginBottom: 8, opacity: 0.5 }}>📭</div>
          还没有任何标的
          <div style={{ marginTop: 10 }}>
            <Button size="sm" variant="primary" onClick={() => navigate(ROUTES.ASSET_NEW())}>
              去添加标的
            </Button>
          </div>
        </div>
      ) : (
        <DataTable
          label="今日行情"
          rows={filtered}
          rowKey="key"
          empty="没有匹配的标的"
          onRowClick={item => navigate(ROUTES.ASSET_DETAIL(item.assetId))}
          rowProps={item => (item.active ? undefined : { style: { opacity: 0.55 } })}
          columns={[
            {
              key: 'name', title: '名称 / 代码',
              render: item => (
                <>
                  <div className="font-semibold">
                    {item.name}
                    {!item.active && (
                      <span style={{ marginLeft: 8, fontSize: 11, color: colors.textMuted }}>· 已停用</span>
                    )}
                  </div>
                  <div style={{ color: colors.textSecondary, fontSize: 12 }}>{item.symbol} · {item.market}</div>
                </>
              ),
            },
            { key: 'price', title: '最新价', align: 'right', nowrap: true, render: item => fmtPrice(item.price, item.currency) },
            {
              key: 'change', title: '涨跌幅', align: 'right', nowrap: true,
              render: item => {
                const change = fmtChange(item.change);
                return <span className="font-semibold" style={{ color: change.color }}>{change.text}</span>;
              },
            },
            {
              key: 'assetClass', title: '大类',
              render: item => (
                <Chip tone={item.assetClass ? 'neutral' : 'gray'}>
                  {item.assetClass ? (assetClassLabels[item.assetClass] || item.assetClass) : '未分类'}
                </Chip>
              ),
            },
            {
              key: 'priceDate', title: '市场日期', nowrap: true,
              render: item => (item.priceDate ? (
                <>
                  <div>{item.priceDate}</div>
                  <div style={{ color: colors.textMuted, fontSize: 12 }}>
                    {describeAge({ days: daysSince(`${item.priceDate}T00:00:00`) }).text}
                  </div>
                </>
              ) : '—'),
            },
            { key: 'source', title: '数据源', nowrap: true, render: item => (item.price == null ? '—' : priceSourceLabel(item.source)) },
            {
              key: 'freshness', title: '状态', nowrap: true,
              render: item => {
                const state = describeFreshness({
                  hasPrice: item.price != null, stale: item.stale, active: item.active, isNew: item.isNew,
                });
                return <Chip tone={state.tone}>{state.text}</Chip>;
              },
            },
            {
              key: 'link', title: '', align: 'right',
              // 用真实 Link 保证键盘可达（审查 N-8），并阻止冒泡避免二次跳转
              render: item => (
                <Link
                  to={ROUTES.ASSET_DETAIL(item.assetId)}
                  onClick={e => e.stopPropagation()}
                  style={{ fontSize: 12, color: colors.brand }}
                >
                  详情 →
                </Link>
              ),
            },
          ]}
        />
      )}

      <div className="flex justify-end">
        <Button onClick={() => navigate(ROUTES.ASSET_LIST)}>
          查看所有标的 →
        </Button>
      </div>
    </div>
  );
}
