// 券商账户详情（TASK-117）：账户资料、资料待补提示、编辑与删除入口。
// 删除规则由服务端判定；界面按已知流水数提前禁用按钮，仍展示服务端拒绝原因。
import { useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { ErrorState, LoadingState } from '../../components/DataState';
import { useBreadcrumbLabel } from '../../components/layout/breadcrumbContext';
import { Banner, Button, Card, Chip, Modal } from '../../components/ui';
import { colors } from '../../constants/design-tokens';
import { ROUTES } from '../../constants/routes';
import { useBrokerageAccount, useDeleteBrokerageAccount } from '../../hooks/useBrokerageAccounts';
import { getApiErrorMessage } from '../../services/api.client';
import {
  brokerLabel, isProfilePending, maskedAccountNumber, missingFieldsText, portfolioText,
} from '../../utils/brokerageAccountDisplay';

function DeleteModal({ account, onClose }) {
  const navigate = useNavigate();
  const deleteAccount = useDeleteBrokerageAccount();

  const confirm = async (event) => {
    event.preventDefault();
    try {
      await deleteAccount.mutateAsync(account.id);
      navigate(ROUTES.BROKERAGE_ACCOUNT_LIST, { replace: true });
    } catch {
      // 失败原因由下方 Banner 按 mutation 状态展示
    }
  };

  return (
    <Modal
      title="删除券商账户"
      width={420}
      onClose={onClose}
      onSubmit={confirm}
      dismissible={!deleteAccount.isPending}
      footer={(
        <>
          <Button onClick={onClose} disabled={deleteAccount.isPending}>取消</Button>
          <Button type="submit" variant="danger" disabled={deleteAccount.isPending}>
            {deleteAccount.isPending ? '删除中…' : '删除'}
          </Button>
        </>
      )}
    >
      <p className="text-sm">确定删除「{account.alias}」吗？删除后不能恢复。</p>
      {deleteAccount.isError && <Banner tone="danger">{getApiErrorMessage(deleteAccount.error, '删除券商账户失败')}</Banner>}
    </Modal>
  );
}

export default function BrokerageAccountDetail() {
  const { id } = useParams();
  const { data: account, isLoading, isError, error } = useBrokerageAccount(id);
  const [deleting, setDeleting] = useState(false);
  useBreadcrumbLabel(account?.alias);

  if (isLoading) return <LoadingState />;
  if (isError) return <ErrorState>{getApiErrorMessage(error, '加载券商账户失败')}</ErrorState>;

  const pending = isProfilePending(account);
  const hasTransactions = account.transactionCount > 0;
  const fields = [
    ['券商', brokerLabel(account)],
    ['账户标识', maskedAccountNumber(account)],
    ['账户类型', account.accountType || '—'],
    ['归属组合', portfolioText(account)],
    ['流水笔数', account.transactionCount],
  ];

  return (
    <div className="space-y-6">
      {pending && (
        <Banner
          tone="warning"
          title={`资料待补：${missingFieldsText(account)}`}
          action={<Button size="sm" to={ROUTES.BROKERAGE_ACCOUNT_EDIT(id)}>补齐资料</Button>}
        >
          {account.missingFields.includes('alias') && `「${account.alias}」是临时名称。`}
          账户流水照常保留，补齐资料后才能导入流水。
        </Banner>
      )}
      <Card
        title={account.alias}
        subtitle={pending ? <Chip tone="warning">资料待补</Chip> : undefined}
        extra={(
          <div className="flex gap-2">
            <Button to={ROUTES.BROKERAGE_ACCOUNT_EDIT(id)}>编辑</Button>
            <Button
              variant="danger"
              disabled={hasTransactions}
              title={hasTransactions ? '该账户已有流水，不能删除' : undefined}
              onClick={() => setDeleting(true)}
            >
              删除
            </Button>
          </div>
        )}
      >
        <dl className="grid gap-4 sm:grid-cols-3 text-sm">
          {fields.map(([label, value]) => (
            <div key={label}>
              <dt style={{ color: colors.textSecondary }}>{label}</dt>
              <dd className="mt-1">{value}</dd>
            </div>
          ))}
        </dl>
      </Card>
      {deleting && <DeleteModal account={account} onClose={() => setDeleting(false)} />}
    </div>
  );
}
