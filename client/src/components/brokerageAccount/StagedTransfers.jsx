// 暂存待配对的证券划转一端（TASK-099 / TASK-121）：导入页列出全部；账户页列出本账户的，以及没有归属账户的旧记录。
// 能否配对由服务端判定（pairing），这里只说明每一条接下来怎么处理，并提供「放弃暂存」。
import { useState } from 'react';
import { Banner, Button, Card } from '../ui';
import { colors } from '../../constants/design-tokens';
import { useDiscardStagedTransfer, useStagedTransfers } from '../../hooks/useTransactionImport';
import { getApiErrorMessage } from '../../services/api.client';
import { formatQuantity } from '../../utils/ledgerDisplay';

const PAIRING_NOTES = {
  WAITING: '等待另一端：从对方账户导入含这笔划转的报表后自动配对',
  READY: '另一端也已暂存：重新导入任一端的报表即可配对入账',
  ACCOUNT_MISSING: '旧记录没有归属账户，归入账户之前不能配对；也可以放弃它，再从所属账户重新导入该端报表',
};

const ownerText = leg => leg.sourceAccountAlias || (leg.sourceAccountId ? '账户已不存在' : '未归入账户');

/**
 * @param {Object} props
 * @param {string} [props.accountId]        只列该账户与未归入账户的记录；省略则列出全部
 * @param {() => void} [props.onDiscarded]  放弃成功后调用（导入页据此使预览失效）
 */
export default function StagedTransfers({ accountId, onDiscarded }) {
  const { data = [], isError, error } = useStagedTransfers();
  const discard = useDiscardStagedTransfer();
  const [failure, setFailure] = useState(null);
  const legs = accountId ? data.filter(leg => !leg.sourceAccountId || leg.sourceAccountId === accountId) : data;

  if (isError) return <Banner tone="danger">{getApiErrorMessage(error, '加载待配对划转失败')}</Banner>;
  if (legs.length === 0) return null;

  const remove = async (leg) => {
    if (!window.confirm(`放弃暂存的${leg.direction === 'out' ? '转出' : '转入'} ${leg.symbol}（${leg.quantity}）？之后需重新导入该端的报表。`)) return;
    setFailure(null);
    try {
      await discard.mutateAsync(leg.id);
      onDiscarded?.();
    } catch (err) {
      setFailure(getApiErrorMessage(err, '放弃暂存失败'));
    }
  };

  return (
    <Card title={`暂存待配对的证券划转（${legs.length}）`} subtitle="先到的一端不进账本，两端具备后一起入账" bodyClassName="space-y-2 text-sm">
      <ul className="divide-y" aria-label="暂存待配对的证券划转">
        {legs.map(leg => (
          <li key={leg.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <div>
              <div>
                {leg.direction === 'out' ? '转出' : '转入'} {leg.symbol} × {formatQuantity(leg.quantity)} · {String(leg.date).slice(0, 10)}
                {' · '}{ownerText(leg)}
                {leg.rowNumber ? ` · ${leg.fileName || ''} 第 ${leg.rowNumber} 行` : ''}
              </div>
              <div className="text-xs" style={{ color: leg.pairing === 'WAITING' ? colors.textSecondary : colors.warn }}>
                {PAIRING_NOTES[leg.pairing]}
              </div>
            </div>
            <Button variant="danger-link" onClick={() => remove(leg)} disabled={discard.isPending}>放弃暂存</Button>
          </li>
        ))}
      </ul>
      {failure && <Banner tone="danger">{failure}</Banner>}
    </Card>
  );
}
