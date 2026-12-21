// 「清空全部流水」与「删除券商账户」的确认对话框（#190）。
// 打开即向服务端预览确认范围（目标账户、条数、对端流水、阻止原因），确认时带回 scopeToken；
// 范围是否变化由服务端判定，界面不自算。成功回调由页面决定（清空留在原页，删除回列表）。
import { ErrorState, LoadingState } from '../DataState';
import { Banner, Button, Modal } from '../ui';
import { TRANSACTION_ACTION_LABELS } from '../../constants/enums';
import { useAccountScopePreview, useConfirmAccountScope } from '../../hooks/useBrokerageAccounts';
import { getApiErrorMessage } from '../../services/api.client';
import { brokerLabel, maskedAccountNumber, portfolioText } from '../../utils/brokerageAccountDisplay';

const COPY = {
  clear: { title: '清空全部流水', action: '清空全部流水', pending: '清空中…', failure: '清空流水失败' },
  delete: { title: '删除券商账户', action: '删除账户', pending: '删除中…', failure: '删除券商账户失败' },
};

const dayOf = value => (value ? String(value).slice(0, 10) : '—');

/** 阻止原因：对手账户、涉及的流水（日期 / 动作 / 标的 / 数量）与原因；流水明细取自预览的对端清单。 */
function BlockerList({ blockers, counterparts }) {
  const byId = new Map(counterparts.flatMap(item => item.transactions).map(tx => [tx.id, tx]));
  return (
    <Banner tone="danger" title="无法继续">
      <ul className="list-disc space-y-1 pl-5">
        {blockers.map(item => (
          <li key={`${item.accountId}-${item.symbol}-${item.code}-${item.transactionIds.join(',')}`}>
            <div>{item.accountAlias ? `账户「${item.accountAlias}」` : '未归入账户的对端流水'}：{item.reason}</div>
            {item.transactionIds.map((id) => {
              const tx = byId.get(id);
              return (
                <div key={id}>
                  {tx
                    ? `${dayOf(tx.date)} ${TRANSACTION_ACTION_LABELS[tx.action] || tx.action} ${tx.symbol || tx.currency || ''} ${tx.quantity ?? ''}`
                    : `流水 ${id}`}
                </div>
              );
            })}
          </li>
        ))}
      </ul>
    </Banner>
  );
}

export default function AccountScopeDialog({ accountId, mode, onClose, onDone }) {
  const copy = COPY[mode];
  const scopeQuery = useAccountScopePreview(accountId, mode);
  const confirmScope = useConfirmAccountScope(accountId, mode);
  const scope = scopeQuery.data;
  // 清空时没有流水也没有暂存划转则无事可做；删除账户不受此限
  const nothingToClear = mode === 'clear' && scope && scope.transactionCount + scope.stagedTransferCount === 0;
  const refusedBlockers = confirmScope.error?.response?.data?.details?.blockers;

  const confirm = async (event) => {
    event.preventDefault();
    try {
      await confirmScope.mutateAsync({ scopeToken: scope.scopeToken });
      onDone(scope);
    } catch (error) {
      // 失败原因由下方 Banner 按 mutation 状态展示；范围已变化时重新取预览供再次确认
      if (error.code === 'CLEAR_SCOPE_CHANGED') scopeQuery.refetch();
    }
  };

  return (
    <Modal
      title={copy.title}
      width={560}
      onClose={onClose}
      onSubmit={confirm}
      dismissible={!confirmScope.isPending}
      footer={(
        <>
          <Button onClick={onClose} disabled={confirmScope.isPending}>取消</Button>
          <Button type="submit" variant="danger" disabled={!scope?.canConfirm || nothingToClear || confirmScope.isPending}>
            {confirmScope.isPending ? copy.pending : copy.action}
          </Button>
        </>
      )}
    >
      {scopeQuery.isLoading && <LoadingState />}
      {scopeQuery.isError && <ErrorState>{getApiErrorMessage(scopeQuery.error, '加载删除范围失败')}</ErrorState>}
      {scope && (
        <div className="space-y-3 text-sm">
          <p>
            账户：{brokerLabel(scope.account)} · {scope.account.alias} · {maskedAccountNumber(scope.account)}
            （归属组合：{portfolioText(scope.account)}）
          </p>
          {nothingToClear && <p>该账户没有流水，也没有待配对的证券划转，无需清空。</p>}
          <p>
            将删除该账户的全部 <strong>{scope.transactionCount}</strong> 笔流水（所有日期、类型与分页）
            {scope.stagedTransferCount > 0 && `，并作废 ${scope.stagedTransferCount} 条待配对的证券划转`}
            {mode === 'delete' ? '，同时删除账户并移出所属组合；组合及其配置保留。' : '；账户资料与组合归属保留，可重新导入。'}
          </p>
          {scope.counterparts.map(item => (
            <div key={item.account.id}>
              <p>对手账户「{item.account.alias || '未知账户'}」的 {item.transactions.length} 笔对端流水将一并删除：</p>
              <ul className="list-disc pl-5">
                {item.transactions.map(tx => (
                  <li key={tx.id}>
                    {dayOf(tx.date)} {(TRANSACTION_ACTION_LABELS[tx.action] || tx.action)} {tx.symbol || tx.currency || ''} {tx.quantity ?? ''}
                  </li>
                ))}
              </ul>
            </div>
          ))}
          {scope.blockers.length > 0 && <BlockerList blockers={scope.blockers} counterparts={scope.counterparts} />}
          <p className="font-medium">此操作不能恢复。</p>
        </div>
      )}
      {confirmScope.isError && (
        <Banner tone="danger">{getApiErrorMessage(confirmScope.error, copy.failure)}</Banner>
      )}
      {refusedBlockers?.length > 0 && <BlockerList blockers={refusedBlockers} counterparts={scope?.counterparts || []} />}
    </Modal>
  );
}
