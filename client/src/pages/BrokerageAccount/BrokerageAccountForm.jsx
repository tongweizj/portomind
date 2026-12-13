// 新建 / 编辑 / 补齐券商账户（TASK-117）。
// - 新建：券商、名称、账户标识必填，类型可后补；
// - 编辑：完整标识从不回显，留空表示不修改；标识按券商识别，换券商须重填；
// - 待补账户允许分次补齐，未确认的临时名称只作占位提示，不预填成正式名称；
// - 撞上已有账户时给出打开入口。
import { useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { ErrorState, LoadingState } from '../../components/DataState';
import { useBreadcrumbLabel } from '../../components/layout/breadcrumbContext';
import { Banner, Button, Card, Field, Input, Select } from '../../components/ui';
import { SOURCE_BROKERS } from '../../constants/enums';
import { ROUTES } from '../../constants/routes';
import { useBrokerageAccount, useSaveBrokerageAccount } from '../../hooks/useBrokerageAccounts';
import { getApiErrorMessage } from '../../services/api.client';
import { maskedAccountNumber } from '../../utils/brokerageAccountDisplay';

/** 只提交有变化的字段；空的待补字段不提交 */
function buildPatch(form, initial) {
  const patch = {};
  for (const key of ['broker', 'alias', 'accountNumber', 'accountType']) {
    const value = form[key].trim();
    if (value !== initial[key]) patch[key] = value;
  }
  return patch;
}

function AccountForm({ account }) {
  const navigate = useNavigate();
  const save = useSaveBrokerageAccount(account?.id);
  const isEdit = Boolean(account);
  const missing = account ? account.missingFields : [];
  const initial = {
    broker: account?.broker || '',
    alias: isEdit && !missing.includes('alias') ? account.alias : '',
    accountNumber: '',
    accountType: account?.accountType || '',
  };
  const [form, setForm] = useState(initial);
  const [notice, setNotice] = useState('');

  const bind = key => ({
    value: form[key],
    onChange: event => setForm(current => ({ ...current, [key]: event.target.value })),
  });
  const required = field => !isEdit || !missing.includes(field);
  const hasNumber = isEdit && !missing.includes('accountNumber');
  const numberRequired = !isEdit || (hasNumber && form.broker !== initial.broker);
  const back = isEdit ? ROUTES.BROKERAGE_ACCOUNT_DETAIL(account.id) : ROUTES.BROKERAGE_ACCOUNT_LIST;

  const submit = async (event) => {
    event.preventDefault();
    const payload = buildPatch(form, initial);
    if (isEdit && Object.keys(payload).length === 0) {
      setNotice('没有修改任何内容');
      return;
    }
    setNotice('');
    try {
      const saved = await save.mutateAsync(payload);
      navigate(ROUTES.BROKERAGE_ACCOUNT_DETAIL(saved.id), { replace: isEdit });
    } catch {
      // 失败原因由下方 Banner 按 mutation 状态展示
    }
  };

  const duplicate = save.error?.code === 'SOURCE_ACCOUNT_EXISTS' ? save.error.response?.data?.details?.account : null;
  const numberHint = hasNumber
    ? `当前 ${maskedAccountNumber(account)}，不修改请留空；更换券商时须重新填写`
    : '填写券商给出的完整账户号；系统只保存用于核对的摘要和末 4 位';

  return (
    <Card className="mx-auto max-w-xl">
      <form onSubmit={submit} className="space-y-4">
        {missing.length > 0 && (
          <Banner tone="warning" title="资料待补">可以分次补齐；券商、账户名称和账户标识都完整后才能导入流水。</Banner>
        )}
        <Field label="券商" required={required('broker')}>
          {id => (
            <Select id={id} block required={required('broker')} {...bind('broker')}>
              <option value="" disabled={required('broker')}>请选择券商</option>
              {SOURCE_BROKERS.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
            </Select>
          )}
        </Field>
        <Field
          label="账户名称"
          required={required('alias')}
          hint={missing.includes('alias') ? `当前显示的「${account.alias}」是临时名称` : undefined}
        >
          {id => (
            <Input
              id={id} block maxLength={60} required={required('alias')}
              placeholder={missing.includes('alias') ? account.alias : undefined} {...bind('alias')}
            />
          )}
        </Field>
        <Field label="账户标识" required={numberRequired} hint={numberHint}>
          {id => (
            <Input
              id={id} block maxLength={80} required={numberRequired} autoComplete="off" spellCheck={false} {...bind('accountNumber')}
            />
          )}
        </Field>
        <Field label="账户类型" hint="可后补，例如 TFSA、RRSP、应税账户">
          {id => <Input id={id} block maxLength={60} {...bind('accountType')} />}
        </Field>

        {notice && <Banner>{notice}</Banner>}
        {duplicate ? (
          <Banner
            tone="warning"
            title="该账户已存在"
            action={<Button size="sm" to={ROUTES.BROKERAGE_ACCOUNT_DETAIL(duplicate.id)}>打开已有账户</Button>}
          >
            「{duplicate.alias}」（{maskedAccountNumber(duplicate)}）使用了相同的券商和账户标识。
          </Banner>
        ) : save.isError && (
          <Banner tone="danger">{getApiErrorMessage(save.error, '保存券商账户失败')}</Banner>
        )}

        <div className="flex gap-3">
          <Button variant="primary" type="submit" disabled={save.isPending}>
            {save.isPending ? '保存中…' : isEdit ? '保存' : '创建账户'}
          </Button>
          <Button onClick={() => navigate(back)} disabled={save.isPending}>取消</Button>
        </div>
      </form>
    </Card>
  );
}

export default function BrokerageAccountForm() {
  const { id } = useParams();
  const { data: account, isLoading, isError, error } = useBrokerageAccount(id);
  useBreadcrumbLabel(account?.alias);

  if (id && isLoading) return <LoadingState />;
  if (id && isError) return <ErrorState>{getApiErrorMessage(error, '加载券商账户失败')}</ErrorState>;
  // key：从一个账户的编辑页切到另一个（或切到新建）时重置表单
  return <AccountForm key={id || 'new'} account={id ? account : undefined} />;
}
