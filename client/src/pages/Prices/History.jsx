// client/src/pages/Prices/History.jsx
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams, useSearchParams } from 'react-router';
import { getPriceHistory } from '../../services/price.service';
import { getApiErrorMessage } from '../../services/api.client';
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
} from 'recharts';
import { colors } from '../../constants/design-tokens';
import { DataTable, TablePager } from '../../components/DataTable';
import { Card, Input } from '../../components/ui';
import HistoryRefetchPanel from './HistoryRefetchPanel';

export default function History() {
  const { symbol } = useParams();
  const [searchParams] = useSearchParams();
  const today = new Date();
  const requestedYear = Number(searchParams.get('year'));
  const requestedMonth = searchParams.get('month');
  const [year, setYear] = useState(
    Number.isInteger(requestedYear) && requestedYear > 0 ? requestedYear : today.getFullYear()
  );
  const [month, setMonth] = useState(
    requestedMonth || String(today.getMonth() + 1).padStart(2, '0')
  );
  const [page, setPage] = useState(1);
  const [pageSize] = useState(50);
  const [total, setTotal] = useState(0);
  const [data, setData] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const reload = useCallback(() => setReloadKey(key => key + 1), []);

  // Fetch history whenever filters change
  useEffect(() => {
    async function fetchHistory() {
      setLoading(true);
      setError('');
      try {
        const res = await getPriceHistory(symbol, {
          year,
          month,
          page,
          pageSize,
        });
        setData(res.data.map(row => ({
          ...row,
          date: row.timestamp.slice(0, 10)
        })));
        setTotal(res.pagination.total);
      } catch (err) {
        console.error(err);
        setError(getApiErrorMessage(err, '加载历史价格失败'));
      } finally {
        setLoading(false);
      }
    }
    fetchHistory();
  }, [symbol, year, month, page, pageSize, reloadKey]);

  const totalPages = Math.max(Math.ceil(total / pageSize), 1);
  const chartData = useMemo(() => [...data].reverse(), [data]);

  return (
    <div className="space-y-6">
      <HistoryRefetchPanel symbol={symbol} onPricesChanged={reload} />

      {/* Filters */}
      <div className="flex items-center space-x-4">
        <label className="flex items-center">
          <span className="mr-2">选择年月：</span>
          <Input
            type="month"
            value={`${year}-${month}`}
            onChange={(e) => {
              const [y, m] = e.target.value.split('-');
              setYear(Number(y));
              setMonth(m);
              setPage(1);
            }}
          />
        </label>
      </div>

      {/* Loading / Error */}
      {loading && <p className="text-gray-500">加载中…</p>}
      {error && <p className="text-red-500">{error}</p>}

      {!loading && !error && data.length > 0 && (
        <>
          {/* Chart */}
          <Card className="w-full" bodyClassName="h-64">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={chartData}>
                <XAxis dataKey="date" tick={{ fontSize: 12 }} />
                <YAxis tick={{ fontSize: 12 }} />
                <Tooltip />
                <Line
                  type="monotone"
                  dataKey="price"
                  dot={false}
                  stroke={colors.brand}
                  strokeWidth={2}
                />
              </LineChart>
            </ResponsiveContainer>
          </Card>

          <DataTable
            columns={[
              { key: 'date', title: '日期', nowrap: true },
              { key: 'price', title: '价格', align: 'right' },
            ]}
            rows={data}
            rowKey="timestamp"
            footer={<TablePager page={page} totalPages={totalPages} onPageChange={setPage} />}
          />
        </>
      )}

      {/* No data */}
      {!loading && !error && data.length === 0 && (
        <p className="text-gray-500">该月暂无价格记录。</p>
      )}
    </div>
  );
}
