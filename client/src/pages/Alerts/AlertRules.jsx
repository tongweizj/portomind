import { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { EmptyState, ErrorState, LoadingState } from '../../components/DataState';
import { DataTable } from '../../components/DataTable';
import { usePortfolios } from '../../hooks/usePortfolios';
import {
  useAlertRules,
  useCreateAlertRule,
  useUpdateAlertRule,
  useDeleteAlertRule,
  useAlertEvents,
  useEvaluateAlerts
} from '../../hooks/useAlerts';
import { getApiErrorMessage } from '../../services/api.client';
import { Button, Card, Input, Select, Switch, Textarea } from '../../components/ui';

const RULE_TYPE_OPTIONS = [
  { value: 'price_above', label: '价格高于' },
  { value: 'price_below', label: '价格低于' },
  { value: 'gain_loss_pct', label: '盈亏比例' },
  { value: 'drift_exceed', label: '组合偏离' },
  { value: 'signal', label: '人工信号' },
  { value: 'high_52w', label: '52 周新高' },
  { value: 'low_52w', label: '52 周新低' },
  { value: 'valuation_percentile', label: '估值分位' },
];

const VALUATION_DIRECTION_OPTIONS = [
  { value: 'below', label: '低于（低估）' },
  { value: 'above', label: '高于（高估）' },
];

const METRIC_OPTIONS = [
  { value: 'pe', label: '市盈率 PE' },
  { value: 'pb', label: '市净率 PB' },
];

const DIRECTION_OPTIONS = [
  { value: 'buy', label: '买入' },
  { value: 'sell', label: '卖出' },
  { value: 'hold', label: '持有' },
];

const SCOPE_OPTIONS = [
  { value: 'asset', label: '资产级' },
  { value: 'portfolio', label: '组合级' },
];

const emptyForm = () => ({
  name: '', scope: 'asset', portfolioId: '', symbol: '', ruleType: 'price_above',
  threshold: '', pct: '', drift: '', direction: 'hold', reason: '', validUntil: '',
  lookbackDays: 365, indexCode: '', metric: 'pe', valuationThreshold: '', valuationDirection: 'below',
  cooldownDays: 7, active: true
});

function paramLabel(ruleType) {
  if (ruleType === 'price_above' || ruleType === 'price_below') return '价格阈值';
  if (ruleType === 'gain_loss_pct') return '盈亏百分比（负=浮亏）';
  if (ruleType === 'drift_exceed') return '偏离阈值 %';
  return null;
}

function paramValue(form, ruleType) {
  if (ruleType === 'price_above' || ruleType === 'price_below') return form.threshold;
  if (ruleType === 'gain_loss_pct') return form.pct;
  if (ruleType === 'drift_exceed') return form.drift;
  return '';
}

export default function AlertRules() {
  const { data: rules = [], isLoading, isError } = useAlertRules();
  const { data: portfolios = [] } = usePortfolios();
  const createRule = useCreateAlertRule();
  const updateRule = useUpdateAlertRule();
  const deleteRule = useDeleteAlertRule();
  const evaluate = useEvaluateAlerts();
  const [editing, setEditing] = useState(null);   // null=关闭, {} = 新建, 规则对象 = 编辑
  const [form, setForm] = useState(emptyForm());
  const [formError, setFormError] = useState('');
  const [historyRuleId, setHistoryRuleId] = useState('');
  const historyEvents = useAlertEvents(historyRuleId ? { ruleId: historyRuleId, pageSize: 20 } : { enabled: false });
  const [saving, setSaving] = useState(false);

  const openCreate = () => { setForm(emptyForm()); setEditing({}); setFormError(''); };
  const openEdit = (rule) => {
    setForm({
      name: rule.name || '', scope: rule.scope || 'asset', portfolioId: rule.portfolioId || '',
      symbol: rule.symbol || '', ruleType: rule.ruleType || 'price_above',
      threshold: rule.params?.threshold ?? '', pct: rule.params?.pct ?? '', drift: rule.params?.drift ?? '',
      direction: rule.direction || 'hold', reason: rule.reason || '', validUntil: rule.validUntil?.slice(0, 10) || '',
      lookbackDays: rule.params?.lookbackDays ?? 365,
      indexCode: rule.params?.indexCode || '', metric: rule.params?.metric || 'pe',
      valuationThreshold: rule.params?.threshold ?? '', valuationDirection: rule.params?.direction || 'below',
      cooldownDays: rule.cooldownDays ?? 7, active: rule.active !== false
    });
    setEditing(rule); setFormError('');
  };
  const closeForm = () => { setEditing(null); setFormError(''); };

  const buildPayload = () => {
    const params = {};
    if (form.ruleType === 'price_above' || form.ruleType === 'price_below') params.threshold = Number(form.threshold);
    if (form.ruleType === 'gain_loss_pct') params.pct = Number(form.pct);
    if (form.ruleType === 'drift_exceed') params.drift = Number(form.drift);
    if (form.ruleType === 'high_52w' || form.ruleType === 'low_52w') params.lookbackDays = Number(form.lookbackDays) || 365;
    if (form.ruleType === 'valuation_percentile') {
      params.indexCode = form.indexCode.trim().toUpperCase();
      params.metric = form.metric;
      params.threshold = Number(form.valuationThreshold);
      params.direction = form.valuationDirection;
    }
    return {
      name: form.name, scope: form.scope,
      portfolioId: form.portfolioId || null,
      symbol: form.symbol.trim().toUpperCase(),
      ruleType: form.ruleType, params,
      direction: form.ruleType === 'signal' ? form.direction : undefined,
      reason: form.reason, validUntil: form.validUntil ? `${form.validUntil}T00:00:00.000Z` : null,
      cooldownDays: Number(form.cooldownDays), active: form.active
    };
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    setFormError('');
    if (!form.name.trim()) { setFormError('请输入规则名称'); return; }
    if (form.scope === 'asset' && !form.symbol.trim()) { setFormError('资产级规则需填写资产代码'); return; }
    if (form.scope === 'portfolio' && !form.portfolioId) { setFormError('组合级规则需选择组合'); return; }
    if (form.ruleType === 'signal' && !form.direction) { setFormError('信号规则需选择方向'); return; }
    if (form.ruleType === 'valuation_percentile' && !form.indexCode.trim()) { setFormError('估值分位规则需填写指数代码'); return; }
    if (form.ruleType === 'valuation_percentile' && (form.valuationThreshold === '' || Number(form.valuationThreshold) < 0 || Number(form.valuationThreshold) > 100)) {
      setFormError('估值分位阈值需为 0-100 数值');
      return;
    }
    setSaving(true);
    try {
      const payload = buildPayload();
      if (editing._id) await updateRule.mutateAsync({ id: editing._id, data: payload });
      else await createRule.mutateAsync(payload);
      closeForm();
    } catch (error) {
      setFormError(getApiErrorMessage(error, '保存失败'));
    } finally {
      setSaving(false);
    }
  };

  const toggleActive = (rule) => {
    updateRule.mutate({ id: rule._id, data: { ...rule, active: !rule.active } });
  };

  const paramText = (rule) => {
    if (rule.ruleType === 'signal') return `${rule.direction || ''}${rule.validUntil ? ` · 至 ${rule.validUntil.slice(0, 10)}` : ''}`;
    if (rule.ruleType === 'high_52w' || rule.ruleType === 'low_52w') return `${rule.params?.lookbackDays || 365} 日`;
    if (rule.ruleType === 'valuation_percentile') {
      return `${rule.params?.indexCode} ${rule.params?.metric?.toUpperCase()} ${rule.params?.threshold ?? '—'}%（${rule.params?.direction === 'above' ? '高估' : '低估'}）`;
    }
    const value = rule.params?.threshold ?? rule.params?.pct ?? rule.params?.drift;
    return value != null ? String(value) : '—';
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-end gap-3">
        <Button onClick={() => evaluate.mutate()} disabled={evaluate.isPending}>
          <RefreshCw className={`w-4 h-4 ${evaluate.isPending ? 'animate-spin' : ''}`} />
          立即评估
        </Button>
        <Button variant="primary" onClick={openCreate}>
          新建规则
        </Button>
      </div>

      {editing !== null && (
        <Card as="form" bodyClassName="space-y-4" onSubmit={handleSubmit}>
          <h2 className="font-semibold text-gray-800">{editing._id ? '编辑规则' : '新建规则'}</h2>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-sm">名称</label>
              <Input block value={form.name} onChange={event => setForm(current => ({ ...current, name: event.target.value }))}
                />
            </div>
            <div>
              <label className="mb-1 block text-sm">作用域</label>
              <Select block value={form.scope} onChange={event => setForm(current => ({ ...current, scope: event.target.value }))}
               >
                {SCOPE_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
              </Select>
            </div>
            {form.scope === 'asset' && (
              <div>
                <label className="mb-1 block text-sm">资产代码（如 0700.HK）</label>
                <Input block value={form.symbol} onChange={event => setForm(current => ({ ...current, symbol: event.target.value }))}
                  />
              </div>
            )}
            {form.scope === 'portfolio' && (
              <div>
                <label className="mb-1 block text-sm">组合</label>
                <Select block value={form.portfolioId} onChange={event => setForm(current => ({ ...current, portfolioId: event.target.value }))}
                 >
                  <option value="">请选择组合</option>
                  {portfolios.map(pf => <option key={pf._id} value={pf._id}>{pf.name}</option>)}
                </Select>
              </div>
            )}
            <div>
              <label className="mb-1 block text-sm">规则类型</label>
              <Select block value={form.ruleType} onChange={event => setForm(current => ({ ...current, ruleType: event.target.value }))}
               >
                {RULE_TYPE_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
              </Select>
            </div>
            {form.ruleType !== 'signal' && paramLabel(form.ruleType) && (
              <div>
                <label className="mb-1 block text-sm">{paramLabel(form.ruleType)}</label>
                <Input block type="number" step="any" value={paramValue(form, form.ruleType)}
                  onChange={event => setForm(current => ({
                    ...current,
                    threshold: event.target.value, pct: event.target.value, drift: event.target.value
                  }))}
                  />
              </div>
            )}
            {(form.ruleType === 'high_52w' || form.ruleType === 'low_52w') && (
              <div>
                <label className="mb-1 block text-sm">回看天数（默认 365 = 52 周）</label>
                <Input block type="number" min="1" max="3650" value={form.lookbackDays}
                  onChange={event => setForm(current => ({ ...current, lookbackDays: event.target.value }))}
                  />
              </div>
            )}
            {form.ruleType === 'valuation_percentile' && (
              <>
                <div>
                  <label className="mb-1 block text-sm">指数代码（如 000300=沪深300 / 000016=上证50 / 000905=中证500）</label>
                  <Input block value={form.indexCode}
                    onChange={event => setForm(current => ({ ...current, indexCode: event.target.value }))}
                    />
                </div>
                <div>
                  <label className="mb-1 block text-sm">指标</label>
                  <Select block value={form.metric}
                    onChange={event => setForm(current => ({ ...current, metric: event.target.value }))}
                   >
                    {METRIC_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                  </Select>
                </div>
                <div>
                  <label className="mb-1 block text-sm">分位阈值（0-100）</label>
                  <Input block type="number" min="0" max="100" value={form.valuationThreshold}
                    onChange={event => setForm(current => ({ ...current, valuationThreshold: event.target.value }))}
                    />
                </div>
                <div>
                  <label className="mb-1 block text-sm">触发方向</label>
                  <Select block value={form.valuationDirection}
                    onChange={event => setForm(current => ({ ...current, valuationDirection: event.target.value }))}
                   >
                    {VALUATION_DIRECTION_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                  </Select>
                </div>
              </>
            )}
            {form.ruleType === 'signal' && (
              <>
                <div>
                  <label className="mb-1 block text-sm">方向</label>
                  <Select block value={form.direction} onChange={event => setForm(current => ({ ...current, direction: event.target.value }))}
                   >
                    {DIRECTION_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                  </Select>
                </div>
                <div>
                  <label className="mb-1 block text-sm">有效期（可选）</label>
                  <Input block type="date" value={form.validUntil}
                    onChange={event => setForm(current => ({ ...current, validUntil: event.target.value }))}
                    />
                </div>
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-sm">建议理由（E大/有知有行原文摘录）</label>
                  <Textarea value={form.reason} onChange={event => setForm(current => ({ ...current, reason: event.target.value }))}
                    />
                </div>
              </>
            )}
            <div>
              <label className="mb-1 block text-sm">静默天数（cooldown）</label>
              <Input block type="number" min="0" max="365" value={form.cooldownDays}
                onChange={event => setForm(current => ({ ...current, cooldownDays: event.target.value }))}
                />
            </div>
            <div className="flex items-end pb-1">
              <label className="flex items-center gap-2 text-sm cursor-pointer">
                <input type="checkbox" checked={form.active}
                  onChange={event => setForm(current => ({ ...current, active: event.target.checked }))}
                  className="rounded border-gray-300" />
                启用
              </label>
            </div>
          </div>
          {formError && <p className="text-sm text-red-700">{formError}</p>}
          <div className="flex gap-3">
            <Button variant="primary" type="submit" disabled={saving}
             >
              {saving ? '保存中…' : '保存'}
            </Button>
            <Button onClick={closeForm}>取消</Button>
          </div>
        </Card>
      )}

      {isLoading ? <LoadingState />
        : isError ? <ErrorState />
          : rules.length === 0 ? <EmptyState />
            : (
              <DataTable
                rows={rules}
                rowKey="_id"
                columns={[
                  { key: 'name', title: '名称', render: rule => <span className="font-medium">{rule.name}</span> },
                  { key: 'ruleType', title: '类型', render: rule => RULE_TYPE_OPTIONS.find(option => option.value === rule.ruleType)?.label || rule.ruleType },
                  { key: 'params', title: '参数', render: paramText },
                  { key: 'scope', title: '作用域', render: rule => (rule.scope === 'asset' ? rule.symbol || '资产级' : '组合级') },
                  {
                    key: 'active', title: '状态',
                    render: rule => (
                      <span className="inline-flex items-center gap-2">
                        <Switch
                          checked={rule.active}
                          onChange={() => toggleActive(rule)}
                          label={`${rule.active ? '停用' : '启用'}规则 ${rule.name || ''}`.trim()}
                        />
                        <span className="text-xs" style={{ color: rule.active ? 'var(--down)' : 'var(--muted)' }}>
                          {rule.active ? '启用' : '停用'}
                        </span>
                      </span>
                    ),
                  },
                  {
                    key: 'actions', title: '操作', align: 'right', nowrap: true,
                    render: rule => (
                      <span className="space-x-2">
                        <Button variant="link" onClick={() => setHistoryRuleId(historyRuleId === rule._id ? '' : rule._id)}
                         >
                          {historyRuleId === rule._id ? '收起历史' : '触发历史'}
                        </Button>
                        <Button variant="link" onClick={() => openEdit(rule)}>编辑</Button>
                        <Button variant="danger-link" onClick={() => { if (window.confirm(`删除规则「${rule.name}」？（事件保留）`)) deleteRule.mutate(rule._id); }}
                         >删除</Button>
                      </span>
                    ),
                  },
                ]}
              />
            )}

      {historyRuleId && (
        <Card>
          <h2 className="mb-3 font-semibold text-gray-800">触发历史</h2>
          {historyEvents.isLoading ? <LoadingState />
            : historyEvents.data.length === 0 ? <p className="text-sm text-gray-500">该规则暂无触发事件</p>
              : (
                <ul className="space-y-2">
                  {historyEvents.data.map(event => (
                    <li key={event._id} className="text-sm text-gray-600 border-b pb-2 last:border-0">
                      <span className="font-medium text-gray-800">{event.title}</span>
                      <span className="ml-2 text-gray-400">{new Date(event.triggeredAt).toLocaleString('zh-CN')}</span>
                      <span className={`ml-2 text-xs px-1.5 py-0.5 rounded ${event.status === 'unread' ? 'bg-red-50 text-red-700' : 'bg-gray-100 text-gray-500'}`}>
                        {event.status === 'unread' ? '未读' : event.status === 'read' ? '已读' : '忽略'}
                      </span>
                      <p className="text-gray-500 mt-0.5">{event.content}</p>
                    </li>
                  ))}
                </ul>
              )}
        </Card>
      )}
    </div>
  );
}
