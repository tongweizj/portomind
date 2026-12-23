// #175：给所选流水补录资金原因（自由文本）。校验与写入全部由服务端完成。
import { useState } from 'react';
import { Banner, Button, Field, Input, Modal } from '../ui';
import { useRecordFundingReason } from '../../hooks/useBrokerageAccounts';
import { getApiErrorMessage } from '../../services/api.client';

export default function FundingReasonModal({ account, transactionIds, onClose, onSaved }) {
  const record = useRecordFundingReason(account.id);
  const [reason, setReason] = useState('');

  const submit = async (event) => {
    event.preventDefault();
    try {
      await record.mutateAsync({ transactionIds, reason });
      onSaved();
    } catch {
      // 失败原因由下方 Banner 按 mutation 状态展示
    }
  };

  return (
    <Modal
      title="补录资金原因"
      width={440}
      onClose={onClose}
      onSubmit={submit}
      dismissible={!record.isPending}
      footer={(
        <>
          <Button onClick={onClose} disabled={record.isPending}>取消</Button>
          <Button type="submit" variant="primary" disabled={record.isPending || !reason.trim()}>
            {record.isPending ? '保存中…' : '保存'}
          </Button>
        </>
      )}
    >
      <Field label="资金原因" htmlFor="funding-reason" hint={`应用到所选 ${transactionIds.length} 笔流水；金额与持仓不变。`}>
        <Input id="funding-reason" block maxLength={200} value={reason} autoFocus onChange={e => setReason(e.target.value)} />
      </Field>
      {record.isError && <Banner tone="danger">{getApiErrorMessage(record.error, '保存资金原因失败')}</Banner>}
    </Modal>
  );
}
