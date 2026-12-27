// 新建 / 编辑组合基础资料（#260）。
// 只维护名称、类型、基础币种、描述；归档仅编辑页显示。
// 目标配置在「操作建议 → 策略设置」维护，账户类型在券商账户维护；编辑不会覆盖既有策略与目标。
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { ErrorState, LoadingState } from '../../components/DataState';
import { useBreadcrumbLabel } from '../../components/layout/breadcrumbContext';
import { PORTFOLIO_TYPES, PORTFOLIO_CURRENCIES } from '../../constants/enums';
import { ROUTES } from '../../constants/routes';
import { getApiErrorMessage } from '../../services/api.client';
import { createPortfolio, getPortfolio, updatePortfolio } from '../../services/portfolio.service';
import { Banner, Button, Card, Field, Input, Textarea } from '../../components/ui';
import './PortfolioForm.css';

const DEFAULTS = {
  name: '',
  type: '稳健',
  currency: 'CAD',
  description: '',
  archived: false,
};

function RadioGroup({ legend, name, value, options, onChange }) {
  return (
    <fieldset className="portfolio-radio-group">
      <legend>{legend}</legend>
      <div className="portfolio-radio-options">
        {options.map(option => (
          <label key={option}>
            <input
              type="radio"
              name={name}
              value={option}
              checked={value === option}
              onChange={() => onChange(option)}
            />
            <span>{option}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export default function PortfolioForm() {
  const navigate = useNavigate();
  const { id } = useParams();
  const isEdit = Boolean(id);
  const [form, setForm] = useState(DEFAULTS);
  const [loading, setLoading] = useState(isEdit);
  const [loadError, setLoadError] = useState(false);
  const [nameError, setNameError] = useState('');
  const [submitError, setSubmitError] = useState('');
  const [saving, setSaving] = useState(false);
  // 面包屑用已保存的组合名，不随输入框实时变化
  const [savedName, setSavedName] = useState(null);
  useBreadcrumbLabel(savedName);

  useEffect(() => {
    let active = true;
    if (!isEdit) {
      setForm(DEFAULTS);
      setLoading(false);
      setLoadError(false);
      setSavedName(null);
      return () => { active = false; };
    }
    setLoading(true);
    setLoadError(false);
    getPortfolio(id)
      .then(portfolio => {
        if (!active || !portfolio) return;
        setSavedName(portfolio.name || null);
        setForm({
          name: portfolio.name || '',
          type: PORTFOLIO_TYPES.includes(portfolio.type) ? portfolio.type : DEFAULTS.type,
          currency: PORTFOLIO_CURRENCIES.includes(portfolio.currency) ? portfolio.currency : DEFAULTS.currency,
          description: portfolio.description || '',
          archived: portfolio.archived === true,
        });
      })
      .catch(() => active && setLoadError(true))
      .finally(() => active && setLoading(false));
    return () => { active = false; };
  }, [id, isEdit]);

  const handleSubmit = async event => {
    event.preventDefault();
    const name = form.name.trim();
    if (!name) {
      setNameError('请输入组合名称。');
      return;
    }
    setSaving(true);
    setSubmitError('');
    setNameError('');
    try {
      const payload = {
        name,
        type: form.type,
        currency: form.currency,
        description: form.description,
      };
      if (isEdit) payload.archived = form.archived;
      const saved = isEdit
        ? await updatePortfolio(id, payload)
        : await createPortfolio(payload);
      navigate(ROUTES.PORTFOLIO_TAB(saved?._id || id));
    } catch (error) {
      setSubmitError(getApiErrorMessage(error, isEdit ? '更新组合失败' : '创建组合失败'));
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <LoadingState />;
  if (loadError) return <ErrorState />;

  return (
    <Card className="portfolio-base-card">
      <form onSubmit={handleSubmit} className="space-y-5" noValidate>
        <Field label="名称" required error={nameError}>
          {fieldId => (
            <Input
              id={fieldId}
              block
              name="name"
              value={form.name}
              maxLength={120}
              required
              onChange={event => {
                setNameError('');
                setForm(current => ({ ...current, name: event.target.value }));
              }}
            />
          )}
        </Field>

        <div className="portfolio-radio-row">
          <RadioGroup
            legend="类型"
            name="type"
            value={form.type}
            options={PORTFOLIO_TYPES}
            onChange={type => setForm(current => ({ ...current, type }))}
          />
          <RadioGroup
            legend="基础币种"
            name="currency"
            value={form.currency}
            options={PORTFOLIO_CURRENCIES}
            onChange={currency => setForm(current => ({ ...current, currency }))}
          />
        </div>

        <Field label="描述">
          {fieldId => (
            <Textarea
              id={fieldId}
              block
              name="description"
              rows={3}
              value={form.description}
              onChange={event => setForm(current => ({ ...current, description: event.target.value }))}
            />
          )}
        </Field>

        {isEdit && (
          <label className="portfolio-archive-field">
            <input
              type="checkbox"
              name="archived"
              checked={form.archived}
              onChange={event => setForm(current => ({ ...current, archived: event.target.checked }))}
            />
            <span>
              归档该组合
              <small>已归档组合从默认列表和自动巡检中隐藏，历史数据保留。</small>
            </span>
          </label>
        )}

        {submitError && <Banner tone="danger">{submitError}</Banner>}

        <div className="portfolio-base-actions">
          <Button variant="primary" type="submit" disabled={saving}>
            {saving ? '保存中…' : isEdit ? '更新组合' : '创建组合'}
          </Button>
          <Button
            onClick={() => navigate(isEdit ? ROUTES.PORTFOLIO_TAB(id) : ROUTES.PORTFOLIO_LIST)}
            disabled={saving}
          >
            取消
          </Button>
        </div>
      </form>
    </Card>
  );
}
