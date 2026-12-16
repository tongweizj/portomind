// 历史价格页的管理员补录 / 更正表单（#141）。
import { useEffect, useState } from 'react';
import { findAssetBySymbol, saveManualPrice } from '../../services/manualPrice.service';
import { getPriceHistory } from '../../services/price.service';
import { getApiErrorMessage } from '../../services/api.client';
import { colors } from '../../constants/design-tokens';
import { Button, Card, Field, Input } from '../../components/ui';
import { priceSourceLabel } from './priceSource';

/**
 * correcting：待更正的历史行（null 表示补录）。
 * onChanged(date)：该业务日价格已变化（本次写入或他人先写入），页面应刷新到该日。
 */
export default function ManualPricePanel({ symbol, initialDate = '', correcting, onCancelCorrect, onChanged }) {
  const [asset, setAsset] = useState();
  const [date, setDate] = useState(initialDate);
  const [price, setPrice] = useState('');
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState(null); // { ok, text }

  useEffect(() => {
    let cancelled = false;
    findAssetBySymbol(symbol)
      .then(found => { if (!cancelled) setAsset(found); })
      .catch(error => { if (!cancelled) setMessage({ ok: false, text: getApiErrorMessage(error, '资产信息加载失败') }); });
    return () => { cancelled = true; };
  }, [symbol]);

  // 进入或退出更正时重置表单。
  const [target, setTarget] = useState(correcting);
  if (target !== correcting) {
    setTarget(correcting);
    setDate(correcting ? correcting.date : '');
    setPrice(correcting ? String(correcting.price) : '');
    if (correcting) setMessage(null);
  }

  const describeExisting = async () => {
    try {
      const { data } = await getPriceHistory(symbol, { from: date, to: date });
      return data[0] ? `：${data[0].price}（${priceSourceLabel(data[0].source)}）` : '';
    } catch {
      return '';
    }
  };

  const submit = async (event) => {
    event.preventDefault();
    const value = Number(price);
    if (!date) return setMessage({ ok: false, text: '请选择业务日' });
    if (!Number.isFinite(value) || value <= 0) return setMessage({ ok: false, text: '价格必须大于 0' });

    setPending(true);
    setMessage(null);
    try {
      await saveManualPrice(asset._id, { date, price: value, expectedPrice: correcting ? correcting.price : null });
      setMessage({ ok: true, text: `已保存 ${date} 的手工价格 ${value}` });
      setPrice('');
      onCancelCorrect();
      onChanged(date);
    } catch (error) {
      if (error.code === 'PRICE_CHANGED') {
        const existing = await describeExisting();
        setMessage({
          ok: false,
          text: correcting
            ? `${date} 的价格已被其他写入更新${existing}，本次更正未保存，已刷新该日。`
            : `${date} 当日已有价格${existing}，本次补录未保存，已刷新该日。`
        });
        onCancelCorrect();
        onChanged(date);
      } else {
        setMessage({ ok: false, text: getApiErrorMessage(error, '保存失败') });
      }
    } finally {
      setPending(false);
    }
  };

  return (
    <Card data-testid="manual-price-panel">
      <h2 className="mb-2 font-semibold">{correcting ? `更正手工价格（原价 ${correcting.price}）` : '补录价格'}</h2>
      {asset === null ? (
        <p style={{ color: colors.textMuted }}>资产库中没有标识 {symbol}，无法补录。</p>
      ) : (
        <form onSubmit={submit} noValidate className="flex flex-wrap items-end gap-3">
          <Field label="业务日">
            {id => (
              <Input id={id} type="date" data-testid="manual-price-date" value={date}
                disabled={Boolean(correcting)} onChange={event => setDate(event.target.value)} />
            )}
          </Field>
          <Field label={`收盘价 / 单位净值${asset ? `（${asset.currency}）` : ''}`}>
            {id => (
              <Input id={id} type="number" min="0" step="any" inputMode="decimal" data-testid="manual-price-value"
                value={price} onChange={event => setPrice(event.target.value)} />
            )}
          </Field>
          <Button type="submit" variant="primary" data-testid="manual-price-submit" disabled={pending || !asset}>
            {pending ? '保存中…' : '保存'}
          </Button>
          {correcting && <Button onClick={onCancelCorrect}>取消更正</Button>}
        </form>
      )}
      {message && (
        <p role={message.ok ? 'status' : 'alert'} data-testid="manual-price-message" className="mt-2 text-sm"
          style={{ color: message.ok ? colors.statusOk : colors.statusWarn }}>
          {message.text}
        </p>
      )}
    </Card>
  );
}
