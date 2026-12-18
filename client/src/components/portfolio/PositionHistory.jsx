// client/src/components/portfolio/PositionHistory.jsx
import { useMemo, useState, useEffect } from 'react';
import { useParams } from 'react-router';
import {
  getPositionHistory,
  getPositions,
} from '../../services/portfolio.service';
import {
  ResponsiveContainer,
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  Legend,
  CartesianGrid,
} from 'recharts';
import { EmptyState, ErrorState, LoadingState } from '../../components/DataState';
import { chartColor } from '../../constants/design-tokens';
import { DataTable } from '../DataTable';
import { Select } from '../ui';

export default function PositionHistory() {
  const { id: portfolioId } = useParams();
  const [symbolOptions, setSymbolOptions] = useState([]);
  const [selectedSymbol, setSelectedSymbol] = useState('all');
  const [interval, setInterval] = useState('day');
  const [historyData, setHistoryData] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const currencies = useMemo(
    () => Array.from(new Set(historyData.map(item => item.currency))),
    [historyData]
  );
  const chartData = useMemo(() => {
    const byDate = new Map();
    historyData.forEach(item => {
      const point = byDate.get(item.date) || { date: item.date };
      point[`marketValue_${item.currency}`] = item.marketValue;
      point[`costBaseline_${item.currency}`] = item.costBaseline;
      byDate.set(item.date, point);
    });
    return [...byDate.values()];
  }, [historyData]);

  // 获取 symbol 列表
  useEffect(() => {
    async function fetchSymbols() {
      try {
        const { data } = await getPositions(portfolioId, { page: 1, pageSize: 100 });
        const symbols = data.map((pos) => pos.symbol);
        setSymbolOptions(['all', ...Array.from(new Set(symbols))]);
      } catch (e) {
        console.error(e);
      }
    }
    fetchSymbols();
  }, [portfolioId]);

  // 获取历史数据
  useEffect(() => {
    async function fetchHistory() {
      setLoading(true);
      setError('');
      try {
        const data = await getPositionHistory(portfolioId, {
          symbol: selectedSymbol,
          interval,
        });
        setHistoryData(data);
      } catch (e) {
        console.error(e);
        setError('获取历史数据失败');
      } finally {
        setLoading(false);
      }
    }
    fetchHistory();
  }, [portfolioId, selectedSymbol, interval]);

  return (
    <div className="p-4">
      <h2 className="text-base font-semibold mb-4">持仓趋势</h2>
      <p className="mb-4 text-sm text-gray-500">按当前成员账户的全部流水汇总，成员变化后整段重算；金额按资产原币种分别展示，未进行汇率换算。</p>

      <div className="flex items-center mb-4 space-x-4">
        <div>
          <label className="mr-2">资产:</label>
          <Select
            value={selectedSymbol}
            onChange={(e) => setSelectedSymbol(e.target.value)}
          >
            {symbolOptions.map((sym) => (
              <option key={sym} value={sym}>
                {sym === 'all' ? '所有持仓' : sym}
              </option>
            ))}
          </Select>
        </div>

        <div>
          <label className="mr-2">时间粒度:</label>
          <Select
            value={interval}
            onChange={(e) => setInterval(e.target.value)}
          >
            <option value="day">日</option>
            <option value="week">周</option>
            <option value="month">月</option>
          </Select>
        </div>
      </div>

      {error ? <ErrorState /> : loading ? <LoadingState /> : historyData.length === 0 ? <EmptyState /> : (
        <ResponsiveContainer width="100%" height={400}>
          <LineChart data={chartData} accessibilityLayer={false} margin={{ top: 20, right: 30, left: 0, bottom: 5 }}>
            <CartesianGrid strokeDasharray="3 3" />
            <XAxis dataKey="date" />
            <YAxis />
            <Tooltip itemSorter={null} />
            <Legend itemSorter={null} />
            {currencies.map((currency, index) => (
              <Line key={`value-${currency}`} type="monotone" dataKey={`marketValue_${currency}`}
                name={`市值 (${currency})`} stroke={chartColor(index * 2)} dot={false} />
            ))}
            {currencies.map((currency, index) => (
              <Line key={`cost-${currency}`} type="monotone" dataKey={`costBaseline_${currency}`}
                name={`剩余成本 (${currency})`} stroke={chartColor(index * 2 + 1)}
                strokeDasharray="5 5" dot={false} />
            ))}
          </LineChart>
        </ResponsiveContainer>
      )}

      {!loading && historyData.length > 0 && (
        <div className="mt-6">
          <DataTable
            rows={historyData}
            rowKey={item => `${item.date}-${item.currency}`}
            columns={[
              { key: 'date', title: '日期', nowrap: true },
              { key: 'currency', title: '币种' },
              { key: 'quantity', title: '数量', align: 'right', render: item => item.quantity ?? '-' },
              { key: 'remainingCost', title: '剩余成本', align: 'right', render: item => (item.remainingCost == null ? '-' : item.remainingCost.toFixed(2)) },
              { key: 'marketValue', title: '市值', align: 'right', render: item => (item.marketValue == null ? '-' : item.marketValue.toFixed(2)) },
              { key: 'unrealizedPnl', title: '未实现盈亏', align: 'right', render: item => (item.unrealizedPnl == null ? '-' : item.unrealizedPnl.toFixed(2)) },
            ]}
          />
        </div>
      )}
    </div>
  );
}
