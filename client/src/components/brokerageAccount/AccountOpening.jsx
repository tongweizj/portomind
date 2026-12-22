// 券商账户详情「期初」（#196，服务端 #185）：用月结单建立期初（份额、剩余成本及币种、分币种原币现金），
// 回查、更正，并核对补齐早期流水后的重叠。覆盖口径、缺项、重放全部来自服务端；留空即缺项，不补 0。
import { useState } from 'react';
import { DataTable } from '../DataTable';
import { ErrorState, LoadingState } from '../DataState';
import { Banner, Button, Card, Chip, Field, Input } from '../ui';
import { colors } from '../../constants/design-tokens';
import { useAccountOpening, useCorrectOpening, useCreateOpening, useReconcileOpening } from '../../hooks/useBrokerageAccounts';
import { getApiErrorMessage } from '../../services/api.client';
import { formatMoney, formatQuantity } from '../../utils/ledgerDisplay';
import { correctionPayload, costBasisText, coverageSummary, isCorrectionDraftStale, openCorrectionDraft, openingFormToPayload, reconcileStatusText } from '../../utils/openingDisplay';
import { maskedAccountNumber } from '../../utils/brokerageAccountDisplay';

const EMPTY_FORM = {
  statementDate: '', accountNumber: '', documentLabel: '', note: '', reason: '',
  positions: [{ symbol: '', quantity: '', costAmount: '', costCurrency: '' }],
  cash: [{ currency: '', amount: '' }], positionsComplete: false, cashComplete: false,
};

const POSITION_COLUMNS = [
  { key: 'symbol', title: '标的' },
  { key: 'quantity', title: '份额', align: 'right', render: row => (row.quantity == null ? '缺失' : formatQuantity(row.quantity)) },
  { key: 'cost', title: '剩余成本', align: 'right', render: row => (row.cost?.amount == null ? '缺失' : `${formatMoney(row.cost.amount)} ${row.cost.currency || ''}`) },
  { key: 'costBasis', title: '成本口径', render: row => costBasisText(row.costBasis) },
  { key: 'missing', title: '缺项', render: row => (row.missing?.length ? row.missing.join('、') : '—') },
];
const CASH_COLUMNS = [
  { key: 'currency', title: '币种' },
  { key: 'amount', title: '原币现金', align: 'right', render: row => (row.amount == null ? '缺失' : formatMoney(row.amount)) },
];

function OpeningForm({ account, initial, correcting, onSubmit, onCancel, busy, error, blocked }) {
  const [form, setForm] = useState(initial);
  const set = (patch) => setForm(current => ({ ...current, ...patch }));
  const setRow = (key, index, patch) => set({ [key]: form[key].map((row, i) => (i === index ? { ...row, ...patch } : row)) });
  const addRow = (key, blank) => set({ [key]: [...form[key], blank] });
  const removeRow = (key, index) => set({ [key]: form[key].filter((_, i) => i !== index) });
  const ready = form.statementDate && (!correcting || form.reason.trim()) && !blocked;
  return (
    <form className="space-y-4 text-sm" onSubmit={(event) => { event.preventDefault(); onSubmit(form); }} aria-label={correcting ? '更正期初' : '建立期初'}>
      <p style={{ color: colors.textSecondary }}>
        目标账户：<strong>{account.alias}</strong>（{maskedAccountNumber(account)}）。期初只写入这个账户；留空的份额、成本或现金金额按「缺失」保存，不按 0 计算。
      </p>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="结单日期" htmlFor="opening-date" required>
          <Input id="opening-date" type="date" value={form.statementDate} onChange={e => set({ statementDate: e.target.value })} />
        </Field>
        <Field label="结单上的账户号（用于核对，只保存末 4 位）" htmlFor="opening-account"
          hint={correcting ? '更正时不回填；不重新填写则账户标识显示为「未核对」' : undefined}>
          <Input id="opening-account" value={form.accountNumber} onChange={e => set({ accountNumber: e.target.value })} />
        </Field>
        <Field label="结单标识" htmlFor="opening-label">
          <Input id="opening-label" value={form.documentLabel} placeholder="如 2021-11 月结单" onChange={e => set({ documentLabel: e.target.value })} />
        </Field>
      </div>
      <Field label="依据备注" htmlFor="opening-note"><Input id="opening-note" value={form.note} onChange={e => set({ note: e.target.value })} /></Field>

      <fieldset className="space-y-2">
        <legend className="font-semibold">持仓（份额与剩余成本）</legend>
        {form.positions.map((row, index) => (
          <div key={index} className="flex flex-wrap items-center gap-2">
            <Input size="sm" className="w-36" placeholder="标的代码（如 VOO.US）" aria-label={`持仓 ${index + 1} 标的`} value={row.symbol} onChange={e => setRow('positions', index, { symbol: e.target.value })} />
            <Input size="sm" className="w-28" type="number" step="any" placeholder="份额" aria-label={`持仓 ${index + 1} 份额`} value={row.quantity} onChange={e => setRow('positions', index, { quantity: e.target.value })} />
            <Input size="sm" className="w-32" type="number" step="any" placeholder="剩余成本" aria-label={`持仓 ${index + 1} 剩余成本`} value={row.costAmount} onChange={e => setRow('positions', index, { costAmount: e.target.value })} />
            <Input size="sm" className="w-24" placeholder="成本币种" aria-label={`持仓 ${index + 1} 成本币种`} value={row.costCurrency} onChange={e => setRow('positions', index, { costCurrency: e.target.value.toUpperCase() })} />
            <Button size="sm" onClick={() => removeRow('positions', index)}>删除</Button>
          </div>
        ))}
        <Button size="sm" onClick={() => addRow('positions', { symbol: '', quantity: '', costAmount: '', costCurrency: '' })}>添加持仓行</Button>
        <label className="flex items-center gap-2"><input type="checkbox" checked={form.positionsComplete} onChange={e => set({ positionsComplete: e.target.checked })} />结单持仓已全部列出（持仓覆盖完整）</label>
      </fieldset>

      <fieldset className="space-y-2">
        <legend className="font-semibold">原币现金（分币种）</legend>
        {form.cash.map((row, index) => (
          <div key={index} className="flex flex-wrap items-center gap-2">
            <Input size="sm" className="w-24" placeholder="币种" aria-label={`现金 ${index + 1} 币种`} value={row.currency} onChange={e => setRow('cash', index, { currency: e.target.value.toUpperCase() })} />
            <Input size="sm" className="w-36" type="number" step="any" placeholder="原币金额" aria-label={`现金 ${index + 1} 金额`} value={row.amount} onChange={e => setRow('cash', index, { amount: e.target.value })} />
            <Button size="sm" onClick={() => removeRow('cash', index)}>删除</Button>
          </div>
        ))}
        <Button size="sm" onClick={() => addRow('cash', { currency: '', amount: '' })}>添加现金行</Button>
        <label className="flex items-center gap-2"><input type="checkbox" checked={form.cashComplete} onChange={e => set({ cashComplete: e.target.checked })} />结单现金已全部列出（现金覆盖完整）</label>
      </fieldset>

      {correcting && (
        <Field label="更正依据（必填）" htmlFor="opening-reason"><Input id="opening-reason" value={form.reason} onChange={e => set({ reason: e.target.value })} /></Field>
      )}
      {error && <Banner tone="danger" title={error} />}
      <div className="flex gap-2">
        <Button type="submit" variant="primary" disabled={!ready || busy}>{busy ? '保存中…' : correcting ? '保存更正' : '建立期初'}</Button>
        {onCancel && <Button onClick={onCancel} disabled={busy}>取消</Button>}
      </div>
    </form>
  );
}

function ReconcileResult({ result }) {
  const cols = [
    { key: 'symbol', title: '标的', render: row => row.symbol || row.currency },
    { key: 'status', title: '核对结果', render: row => reconcileStatusText(row.status) },
    { key: 'statement', title: '结单', align: 'right', render: row => row.statementQuantity ?? row.statementAmount ?? '—' },
    { key: 'history', title: '补齐的流水', align: 'right', render: row => row.historyQuantity ?? row.historyBalance ?? '—' },
    { key: 'diff', title: '差异', align: 'right', render: row => row.quantityDifference ?? row.difference ?? '—' },
  ];
  const rows = [...result.positions, ...result.cash];
  return (
    <div className="space-y-2 text-sm" aria-label="历史接续核对结果">
      <p>重叠流水 {result.overlap.transactionCount} 笔{result.overlap.earliestDay ? `，最早 ${result.overlap.earliestDay}` : ''}。
        {result.state === 'superseded' ? ' 期初已被历史取代，账本只按流水重放。' : result.canSupersede ? ' 期初与补齐的历史逐项一致，可以取代期初。' : ' 尚不能取代期初。'}</p>
      {rows.length > 0 && <DataTable label="历史接续核对" rows={rows} rowKey={row => row.symbol || row.currency} columns={cols} />}
    </div>
  );
}

export default function AccountOpening({ account }) {
  const { data: opening, isLoading, isError, error } = useAccountOpening(account.id);
  const create = useCreateOpening(account.id);
  const correct = useCorrectOpening(account.id);
  const reconcile = useReconcileOpening(account.id);
  const [mode, setMode] = useState(null); // 'create' | 'correct'
  const [draft, setDraft] = useState(null); // 更正草稿：打开时的 baseRevision 与字段（#219）
  const [formError, setFormError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [reconciled, setReconciled] = useState(null);
  const [reconcileError, setReconcileError] = useState(null);
  if (isLoading) return <LoadingState />;
  if (isError) return <ErrorState>{getApiErrorMessage(error, '加载期初失败')}</ErrorState>;

  const submit = async (form) => {
    setFormError(null);
    try {
      const body = openingFormToPayload(form);
      const result = mode === 'correct'
        ? await correct.mutateAsync(correctionPayload(draft, body, form.reason))
        : await create.mutateAsync(body);
      setMode(null);
      setDraft(null);
      setReconciled(null);
      const changed = result.readings && (result.readings.positions.changed || result.readings.cash.changed);
      setNotice(`${result.replayed ? '内容未变化，未产生新版本。' : mode === 'correct' ? '期初已更正。' : '期初已建立。'}${changed ? '账户持仓与现金读数已按新期初重放。' : ''}同账户此前的导入确认已失效，请回到导入页重新核对受影响的行。`);
    } catch (err) {
      setFormError(getApiErrorMessage(err, '保存期初失败'));
    }
  };

  const runReconcile = async (apply) => {
    setReconcileError(null);
    try { setReconciled(await reconcile.mutateAsync(apply)); }
    catch (err) {
      const detail = err.response?.data?.details?.reconciliation;
      if (detail) setReconciled(detail);
      setReconcileError(getApiErrorMessage(err, '核对失败'));
    }
  };

  if (mode) {
    const stale = mode === 'correct' && isCorrectionDraftStale(draft, opening);
    return (
      <Card title={mode === 'correct' ? '更正结单期初' : '建立结单期初'}>
        {stale && (
          <div className="mb-4">
            <Banner tone="warning" title={`期初已在别处更新到第 ${opening.revision} 版，当前草稿基于第 ${draft.baseRevision} 版，已禁止提交`}>
              <p>草稿保留供参考。核对新版本后，点击「加载新版本」以第 {opening.revision} 版重新填写更正。</p>
              <Button size="sm" onClick={() => { setDraft(openCorrectionDraft(opening)); setFormError(null); }}>加载新版本（放弃当前草稿）</Button>
            </Banner>
          </div>
        )}
        <OpeningForm key={mode === 'correct' ? `correct-${draft.baseRevision}` : 'create'} account={account} correcting={mode === 'correct'} busy={create.isPending || correct.isPending} error={formError}
          blocked={stale} initial={mode === 'correct' ? draft.initial : EMPTY_FORM} onSubmit={submit}
          onCancel={() => { setMode(null); setDraft(null); setFormError(null); }} />
      </Card>
    );
  }

  return (
    <div className="space-y-6">
      {notice && <Banner tone="warning" title={notice} />}
      {!opening ? (
        <Card title="结单期初" bodyClassName="space-y-3">
          <p className="text-sm" style={{ color: colors.textMuted }}>该账户还没有期初。早期流水缺失时，可用月结单的份额、剩余成本和原币现金作为起点，再导入之后的流水。</p>
          <Button variant="primary" onClick={() => setMode('create')}>建立期初</Button>
        </Card>
      ) : (
        <Card title="结单期初" subtitle={<Chip tone={opening.state === 'active' ? 'success' : 'gray'}>{opening.state === 'active' ? '生效中' : '已被历史取代'}</Chip>}
          extra={<Button onClick={() => { setDraft(openCorrectionDraft(opening)); setFormError(null); setMode('correct'); }}>更正期初</Button>} bodyClassName="space-y-4">
          <dl className="grid gap-3 text-sm sm:grid-cols-4">
            <div><dt style={{ color: colors.textSecondary }}>目标账户</dt><dd>{account.alias}（{maskedAccountNumber(account)}）</dd></div>
            <div><dt style={{ color: colors.textSecondary }}>结单日期</dt><dd>{opening.statementDate}（流水自 {opening.replayFrom} 起接续）</dd></div>
            <div><dt style={{ color: colors.textSecondary }}>版本</dt><dd>第 {opening.revision} 版</dd></div>
            <div><dt style={{ color: colors.textSecondary }}>覆盖字段</dt><dd>{coverageSummary(opening)}{opening.coverage?.fullyVerified ? ' · 已完整核实' : ''}</dd></div>
          </dl>
          <p className="text-sm" style={{ color: colors.textSecondary }}>
            依据：{opening.evidence?.documentLabel || '未记录结单标识'}
            {opening.evidence?.accountVerified ? `，账户尾号 ${opening.evidence.accountLast4} 已与本账户核对` : '，账户标识未核对'}
            {opening.evidence?.note ? `；${opening.evidence.note}` : ''}
          </p>
          {opening.coverage?.missing?.length > 0 && (
            <Banner tone="warning" title="期初存在缺项，缺项不按 0 计算">
              <ul className="list-disc pl-5">{opening.coverage.missing.map((item, i) => <li key={i}>{item.reason || item.code}</li>)}</ul>
            </Banner>
          )}
          <DataTable label="期初持仓" rows={opening.positions} rowKey={row => `${row.symbol}-${row.currency}`} columns={POSITION_COLUMNS} empty="结单没有列出持仓。" />
          <DataTable label="期初原币现金" rows={opening.cash} rowKey="currency" columns={CASH_COLUMNS} empty="结单没有列出现金。" />
          {opening.corrections?.length > 0 && (
            <details className="text-sm"><summary className="cursor-pointer">更正历史（{opening.corrections.length}）</summary>
              <ul className="mt-2 list-disc pl-5">{opening.corrections.map(item => (
                <li key={item.revision}>第 {item.revision} 版（结单日 {item.statementDate}）于 {new Date(item.replacedAt).toLocaleString('zh-CN')} 被更正：{item.reason}</li>))}</ul>
            </details>
          )}
        </Card>
      )}
      {opening && (
        <Card title="历史接续核对" subtitle="补齐结单日及之前的早期流水后，核对与期初的重叠" bodyClassName="space-y-3">
          <div className="flex gap-2">
            <Button onClick={() => runReconcile(false)} disabled={reconcile.isPending}>核对重叠（只读）</Button>
            {reconciled?.canSupersede && reconciled.state === 'active' && (
              <Button variant="primary" onClick={() => runReconcile(true)} disabled={reconcile.isPending}>以历史取代期初</Button>
            )}
          </div>
          {reconcileError && <Banner tone="warning" title={reconcileError} />}
          {reconciled && <ReconcileResult result={reconciled} />}
        </Card>
      )}
    </div>
  );
}
