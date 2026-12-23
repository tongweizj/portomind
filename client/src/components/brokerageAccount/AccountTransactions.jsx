// 券商账户详情「流水」（TASK-118）：在当前账户内新增、编辑、删除；写校验与成对删除全部由服务端完成。
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import FundingReasonModal from './FundingReasonModal';
import StagedTransfers from './StagedTransfers';
import { TablePager } from '../DataTable';
import { ErrorState, LoadingState } from '../DataState';
import { TransactionTable } from '../TransactionTable';
import { Banner, Button, Card, Modal } from '../ui';
import { PAIRED_LEG_ACTIONS, TRANSACTION_ACTION_LABELS } from '../../constants/enums';
import { colors } from '../../constants/design-tokens';
import { ROUTES } from '../../constants/routes';
import { useAccountTransactions, useBrokerageAccounts, useDeleteAccountTransaction } from '../../hooks/useBrokerageAccounts';
import { getApiErrorMessage } from '../../services/api.client';
import { isProfilePending } from '../../utils/brokerageAccountDisplay';

const COLUMNS = ['date', 'symbol', 'action', 'quantity', 'price', 'fee', 'cashAmount', 'fundingReason', 'source'];
const PAGE_SIZE = 20;
// 只看待补充时一页放得更多，便于批量补录
const PENDING_PAGE_SIZE = 100;
const NONE = new Set();

function DeleteTransactionModal({ account, transaction, onClose }) {
  const remove = useDeleteAccountTransaction(account.id);
  const label = TRANSACTION_ACTION_LABELS[transaction.action] || transaction.action;
  const paired = PAIRED_LEG_ACTIONS.includes(transaction.action) && transaction.pairGroupId;

  const confirm = async (event) => {
    event.preventDefault();
    try {
      await remove.mutateAsync(transaction._id);
      onClose();
    } catch {
      // 失败原因由下方 Banner 按 mutation 状态展示
    }
  };

  return (
    <Modal
      title="删除流水"
      width={440}
      onClose={onClose}
      onSubmit={confirm}
      dismissible={!remove.isPending}
      footer={(
        <>
          <Button onClick={onClose} disabled={remove.isPending}>取消</Button>
          <Button type="submit" variant="danger" disabled={remove.isPending}>{remove.isPending ? '删除中…' : '删除'}</Button>
        </>
      )}
    >
      <p className="text-sm">
        确定从「{account.alias}」删除 {String(transaction.date).slice(0, 10)} 的{label}{transaction.symbol ? `（${transaction.symbol}）` : ''}吗？删除后不能恢复。
      </p>
      {paired && (
        <Banner tone="warning">这是一笔{label}的一端，另一端会同时删除；另一端可能在其他券商账户，该账户的持仓或现金也会随之改变。</Banner>
      )}
      {remove.isError && <Banner tone="danger">{getApiErrorMessage(remove.error, '删除流水失败')}</Banner>}
    </Modal>
  );
}

export default function AccountTransactions({ account }) {
  const navigate = useNavigate();
  const [page, setPage] = useState(1);
  const [deleting, setDeleting] = useState(null);
  const [pendingOnly, setPendingOnly] = useState(false);
  const [selected, setSelected] = useState(NONE);
  const [recording, setRecording] = useState(false);
  const { data: sourceAccounts = [] } = useBrokerageAccounts();
  const pageSize = pendingOnly ? PENDING_PAGE_SIZE : PAGE_SIZE;
  const { data: result, isLoading, isError, error } = useAccountTransactions(account.id, {
    page, pageSize, ...(pendingOnly && { fundingReason: 'unconfirmed' })
  });
  const rows = result?.data || [];
  const totalPages = Math.max(1, Math.ceil((result?.pagination?.total || 0) / pageSize));
  // 只提交当前页仍可见的勾选：翻页、切换筛选或删除后不带上看不见的流水
  const selectedRows = rows.filter(row => selected.has(row._id));
  // 翻页即清空勾选
  const changePage = (next) => { setPage(next); setSelected(NONE); };

  // 删除末页最后一条后回退一页，避免停留在空页
  useEffect(() => {
    if (result && page > totalPages) setPage(totalPages);
  }, [result, page, totalPages]);

  return (
    <div className="space-y-6">
      <Card
        title="流水"
        extra={(
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1 text-sm">
              <input type="checkbox" checked={pendingOnly}
                onChange={e => { setPendingOnly(e.target.checked); setPage(1); setSelected(NONE); }} />
              只看资金原因待补充
            </label>
            {selectedRows.length > 0 && (
              <Button onClick={() => setRecording(true)}>补录资金原因（{selectedRows.length}）</Button>
            )}
            <Button
              to={ROUTES.BROKERAGE_ACCOUNT_TX_IMPORT(account.id)}
              title={isProfilePending(account) ? '补齐账户资料后才能导入' : undefined}
            >
              导入报表
            </Button>
            <Button to={ROUTES.BROKERAGE_ACCOUNT_TRANSFER_NEW(account.id)}>证券划转</Button>
            <Button variant="primary" to={ROUTES.BROKERAGE_ACCOUNT_TX_NEW(account.id)}>新增流水</Button>
          </div>
        )}
      >
        {isLoading ? <LoadingState /> : isError ? (
          <ErrorState>{getApiErrorMessage(error, '加载流水失败')}</ErrorState>
        ) : rows.length === 0 ? (
          <p className="text-sm" style={{ color: colors.textMuted }}>{pendingOnly ? '没有资金原因待补充的流水。' : '该账户还没有流水。'}</p>
        ) : (
          <TransactionTable
            transactions={rows}
            columns={COLUMNS}
            sourceAccounts={sourceAccounts}
            onEdit={tx => navigate(ROUTES.BROKERAGE_ACCOUNT_TX_EDIT(account.id, tx._id))}
            onDelete={setDeleting}
            selection={{ ids: selected, onChange: setSelected }}
            footer={totalPages > 1 ? <TablePager page={page} totalPages={totalPages} onPageChange={changePage} /> : null}
          />
        )}
        {recording && (
          <FundingReasonModal account={account} transactions={selectedRows} onClose={() => setRecording(false)}
            onSaved={() => { setRecording(false); setSelected(NONE); }} />
        )}
        {deleting && <DeleteTransactionModal account={account} transaction={deleting} onClose={() => setDeleting(null)} />}
      </Card>
      <StagedTransfers accountId={account.id} />
    </div>
  );
}
