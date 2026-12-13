// 券商账户列表（TASK-117）：标识只显示掩码；资料待补的账户显示临时名称并标注。
import { Link, useNavigate } from 'react-router';
import { DataTable } from '../../components/DataTable';
import { ErrorState, LoadingState } from '../../components/DataState';
import { Button, Chip } from '../../components/ui';
import { colors } from '../../constants/design-tokens';
import { ROUTES } from '../../constants/routes';
import { useBrokerageAccounts } from '../../hooks/useBrokerageAccounts';
import { getApiErrorMessage } from '../../services/api.client';
import {
  brokerLabel, isProfilePending, maskedAccountNumber, missingFieldsText, portfolioText,
} from '../../utils/brokerageAccountDisplay';

const columns = [
  {
    key: 'alias',
    title: '账户名称',
    render: account => (
      <span className="inline-flex items-center gap-2">
        <Link to={ROUTES.BROKERAGE_ACCOUNT_DETAIL(account.id)} className="font-semibold hover:underline" style={{ color: colors.brand }}>
          {account.alias}
        </Link>
        {isProfilePending(account) && (
          <Chip tone="warning" title={`待补：${missingFieldsText(account)}`}>资料待补</Chip>
        )}
      </span>
    ),
  },
  { key: 'broker', title: '券商', nowrap: true, render: brokerLabel },
  { key: 'accountKeyLast4', title: '账户标识', nowrap: true, render: maskedAccountNumber },
  { key: 'accountType', title: '账户类型', render: account => account.accountType || '—' },
  { key: 'portfolioId', title: '归属组合', render: portfolioText },
  {
    key: 'actions',
    title: '操作',
    align: 'right',
    nowrap: true,
    render: account => (
      <Button variant="link" to={ROUTES.BROKERAGE_ACCOUNT_EDIT(account.id)}>
        {isProfilePending(account) ? '补齐资料' : '编辑'}
      </Button>
    ),
  },
];

export default function BrokerageAccountList() {
  const navigate = useNavigate();
  const { data: accounts = [], isLoading, isError, error } = useBrokerageAccounts();

  return (
    <div className="space-y-6">
      <div className="flex justify-end">
        <Button variant="primary" onClick={() => navigate(ROUTES.BROKERAGE_ACCOUNT_NEW)}>新建券商账户</Button>
      </div>
      {isLoading ? (
        <LoadingState />
      ) : isError ? (
        <ErrorState>{getApiErrorMessage(error, '加载券商账户失败')}</ErrorState>
      ) : (
        <DataTable label="券商账户" columns={columns} rows={accounts} rowKey="id" empty="还没有券商账户，点击「新建券商账户」添加。" />
      )}
    </div>
  );
}
