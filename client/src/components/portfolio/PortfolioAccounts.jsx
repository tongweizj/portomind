// 组合的成员账户（TASK-120）：加入、转入、移出。账户至多属于一个组合，由服务端按确认时的原组合条件更新。
import { useState } from 'react';
import { Link } from 'react-router';
import { DataTable } from '../DataTable';
import { Banner, Button, Card, Field, Modal, Select } from '../ui';
import { colors } from '../../constants/design-tokens';
import { ROUTES } from '../../constants/routes';
import { useAssignAccount, usePortfolioMembers, useRemoveAccount } from '../../hooks/usePortfolioMembers';
import { getApiErrorMessage } from '../../services/api.client';
import { brokerLabel, maskedAccountNumber, portfolioText } from '../../utils/brokerageAccountDisplay';

function AddAccountModal({ portfolio, accounts, onClose }) {
  const assign = useAssignAccount(portfolio._id);
  // 保存选中那一刻的账户：确认提交的原组合必须就是界面展示的原组合，不随后台刷新悄悄改变
  const [selected, setSelected] = useState(null);
  const candidates = accounts.filter(account => account.portfolioId !== portfolio._id);
  const transferring = Boolean(selected?.portfolioId);

  const confirm = async (event) => {
    event.preventDefault();
    try {
      await assign.mutateAsync({ accountId: selected.id, fromPortfolioId: selected.portfolioId ?? null });
      onClose();
    } catch {
      // 归属可能已变：清空选择，用户须按刷新后的归属重新选择并确认；原因由下方 Banner 展示
      setSelected(null);
    }
  };

  return (
    <Modal
      title="添加账户"
      width={480}
      onClose={onClose}
      onSubmit={confirm}
      dismissible={!assign.isPending}
      footer={(
        <>
          <Button onClick={onClose} disabled={assign.isPending}>取消</Button>
          <Button type="submit" variant="primary" disabled={!selected || assign.isPending}>
            {assign.isPending ? '提交中…' : transferring ? '确认转入' : '确认加入'}
          </Button>
        </>
      )}
    >
      <div className="space-y-4">
        {assign.isError && <Banner tone="danger">{getApiErrorMessage(assign.error, '添加账户失败')}</Banner>}
        {candidates.length === 0 ? (
          <p className="text-sm">
            没有可添加的账户。<Link to={ROUTES.BROKERAGE_ACCOUNT_NEW} style={{ color: colors.brand }}>新建券商账户</Link>
          </p>
        ) : (
          <Field label="券商账户" required>
            {fieldId => (
              <Select
                id={fieldId}
                block
                value={selected?.id ?? ''}
                disabled={assign.isPending}
                onChange={event => setSelected(candidates.find(account => account.id === event.target.value) ?? null)}
              >
                <option value="">请选择</option>
                {candidates.map(account => (
                  <option key={account.id} value={account.id}>
                    {account.alias}（{maskedAccountNumber(account)}）· {portfolioText(account)}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        )}
        {selected && (
          <dl className="grid grid-cols-2 gap-3 text-sm" aria-label="归属变化">
            <div>
              <dt style={{ color: colors.textSecondary }}>原组合</dt>
              <dd className="mt-1 font-semibold">{portfolioText(selected)}</dd>
            </div>
            <div>
              <dt style={{ color: colors.textSecondary }}>目标组合</dt>
              <dd className="mt-1 font-semibold">{portfolio.name}</dd>
            </div>
          </dl>
        )}
        {transferring && (
          <Banner tone="warning">
            转入后，该账户的全部流水、持仓、现金与历史只计入目标组合，原组合不再包含它。
          </Banner>
        )}
      </div>
    </Modal>
  );
}

function RemoveAccountModal({ portfolio, account, onClose }) {
  const remove = useRemoveAccount(portfolio._id);
  const confirm = async (event) => {
    event.preventDefault();
    try {
      await remove.mutateAsync(account.id);
      onClose();
    } catch {
      // 失败原因由下方 Banner 展示
    }
  };
  return (
    <Modal
      title="移出账户"
      width={420}
      onClose={onClose}
      onSubmit={confirm}
      dismissible={!remove.isPending}
      footer={(
        <>
          <Button onClick={onClose} disabled={remove.isPending}>取消</Button>
          <Button type="submit" variant="danger" disabled={remove.isPending}>{remove.isPending ? '移出中…' : '移出'}</Button>
        </>
      )}
    >
      <p className="text-sm">
        把「{account.alias}」移出「{portfolio.name}」？账户变为未分配，流水全部保留；本组合的持仓与历史按剩余账户重新计算。
      </p>
      {remove.isError && <Banner tone="danger" className="mt-3">{getApiErrorMessage(remove.error, '移出账户失败')}</Banner>}
    </Modal>
  );
}

/** @param {{ portfolio: { _id: string, name: string } }} props */
export default function PortfolioAccounts({ portfolio }) {
  const { accounts, members, isSuccess, isError, error } = usePortfolioMembers(portfolio._id);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState(null);

  const columns = [
    {
      key: 'alias', title: '账户',
      render: account => <Link to={ROUTES.BROKERAGE_ACCOUNT_DETAIL(account.id)} style={{ color: colors.brand }}>{account.alias}</Link>,
    },
    { key: 'broker', title: '券商', render: brokerLabel },
    { key: 'number', title: '账户标识', render: maskedAccountNumber },
    { key: 'accountType', title: '账户类型', render: account => account.accountType || '—' },
    {
      key: 'operations', title: '操作', align: 'right', nowrap: true,
      render: account => <Button variant="danger-link" onClick={() => setRemoving(account)}>移出</Button>,
    },
  ];
  const addButton = <Button size="sm" variant="primary" disabled={!isSuccess} onClick={() => setAdding(true)}>添加账户</Button>;

  return (
    <Card title="成员账户" extra={members.length > 0 ? addButton : undefined} className="mb-4">
      {isError && <Banner tone="danger">{getApiErrorMessage(error, '加载券商账户失败')}</Banner>}
      {isSuccess && members.length === 0 && (
        <div className="space-y-3 py-4 text-center text-sm" style={{ color: colors.textMuted }}>
          <p>暂无成员账户，暂无表现数据。</p>
          {addButton}
        </div>
      )}
      {members.length > 0 && <DataTable label="成员账户" rows={members} rowKey="id" columns={columns} />}
      {adding && <AddAccountModal portfolio={portfolio} accounts={accounts} onClose={() => setAdding(false)} />}
      {removing && <RemoveAccountModal portfolio={portfolio} account={removing} onClose={() => setRemoving(null)} />}
    </Card>
  );
}
