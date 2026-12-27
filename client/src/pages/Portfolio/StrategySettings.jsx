// 策略设置独立页面（#260，对齐 v1.4 portfolio-detail.html#rebalance-settings / rebalance.js）。
// 资产大类在上、单项资产在下、触发条件在后；两组最多一组生效，关闭时置灰并保留已填值。
// 目标与触发条件一次提交（PUT /portfolios/:id/strategy），保存前仍使用原策略。
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { ErrorState, LoadingState } from '../../components/DataState';
import { ROUTES } from '../../constants/routes';
import { getApiErrorMessage } from '../../services/api.client';
import { getAssets } from '../../services/asset.service';
import { getPortfolioStrategy, updatePortfolioStrategy } from '../../services/portfolio.service';
import {
  assetRowLabel,
  availableAssetOptions,
  buildStrategyDraft,
  buildStrategyPayload,
  CASH_TARGET_SYMBOL,
  formatTotal,
  STRATEGY_LEVEL,
  STRATEGY_RULE_KEYS,
  STRATEGY_RULE_LABELS,
  STRATEGY_RULE_UNITS,
  validateStrategyDraft,
} from '../../utils/portfolioStrategy';
import { Button, Input, Select, Switch } from '../../components/ui';
import './StrategySettings.css';

export default function StrategySettings() {
  const { id } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(null);
  const [assets, setAssets] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [assetSelect, setAssetSelect] = useState('');
  const [addNote, setAddNote] = useState('');
  const [statusMessage, setStatusMessage] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError(false);
    Promise.all([getPortfolioStrategy(id), getAssets({ pageSize: 100, active: true })])
      .then(([strategy, assetResult]) => {
        if (!active) return;
        setDraft(buildStrategyDraft(strategy));
        setAssets(assetResult.data || []);
      })
      .catch(() => active && setLoadError(true))
      .finally(() => active && setLoading(false));
    return () => { active = false; };
  }, [id]);

  if (loading) return <LoadingState />;
  if (loadError || !draft) return <ErrorState />;

  const returnTo = ROUTES.PORTFOLIO_TAB(id, 'rebalance');
  const classEnabled = draft.activeLevel === STRATEGY_LEVEL.ASSET_CLASS;
  const assetEnabled = draft.activeLevel === STRATEGY_LEVEL.ASSET;
  const classTotal = formatTotal(draft.classRows);
  const assetTotal = formatTotal(draft.assetRows);
  const assetOptions = availableAssetOptions(assets, draft.assetRows);

  const setActiveLevel = (level, checked) => {
    setAddNote('');
    setStatusMessage('');
    setDraft(current => ({ ...current, activeLevel: checked ? level : null }));
  };

  const updateClassRatio = (symbol, value) => {
    setDraft(current => ({
      ...current,
      classRows: current.classRows.map(row => (row.symbol === symbol ? { ...row, targetRatio: value } : row)),
    }));
  };

  const updateAssetRatio = (symbol, value) => {
    setDraft(current => ({
      ...current,
      assetRows: current.assetRows.map(row => (row.symbol === symbol ? { ...row, targetRatio: value } : row)),
    }));
  };

  const addAsset = () => {
    if (!assetSelect) {
      setAddNote('请先选择要添加的配置项。');
      document.getElementById('strategy-add-asset')?.focus();
      return;
    }
    setAddNote('');
    const symbol = assetSelect;
    setDraft(current => ({
      ...current,
      assetRows: [...current.assetRows, { symbol, targetRatio: '0' }],
    }));
    setAssetSelect('');
  };

  const removeAsset = symbol => {
    setDraft(current => ({
      ...current,
      assetRows: current.assetRows.filter(row => row.symbol !== symbol),
    }));
  };

  const updateRule = (key, patch) => {
    setDraft(current => ({
      ...current,
      rules: { ...current.rules, [key]: { ...current.rules[key], ...patch } },
    }));
  };

  const handleSubmit = async event => {
    event.preventDefault();
    const validation = validateStrategyDraft(draft);
    if (validation) {
      setStatusMessage(validation);
      return;
    }
    setSaving(true);
    setStatusMessage('');
    try {
      await updatePortfolioStrategy(id, buildStrategyPayload(draft));
      queryClient.invalidateQueries({ queryKey: ['portfolio', id] });
      queryClient.invalidateQueries({ queryKey: ['portfolio-overview', id] });
      queryClient.invalidateQueries({ queryKey: ['portfolios-summary'] });
      queryClient.invalidateQueries({ queryKey: ['portfolio-check-summary', id] });
      navigate(returnTo);
    } catch (error) {
      setStatusMessage(getApiErrorMessage(error, '保存策略失败'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="strategy-page">
      <Link to={returnTo} className="strategy-back">‹ 返回操作建议</Link>
      <div className="strategy-head">
        <div>
          <h2 id="strategy-title">策略设置</h2>
          <p>同一时间仅一组目标配置生效。目标配置与触发条件一次保存。</p>
        </div>
      </div>

      <form className="strategy-form" onSubmit={handleSubmit} noValidate aria-labelledby="strategy-title">
        <section
          className={`ui-card strategy-section${classEnabled ? '' : ' is-disabled'}`}
          aria-labelledby="strategy-class-title"
        >
          <div className="strategy-section-head">
            <h3 id="strategy-class-title">资产大类</h3>
            <div className="strategy-enable">
              <Switch
                checked={classEnabled}
                label="资产大类生效"
                onChange={checked => setActiveLevel(STRATEGY_LEVEL.ASSET_CLASS, checked)}
              />
              <span>{classEnabled ? '已生效' : '未生效'}</span>
            </div>
          </div>
          <fieldset className="strategy-editor" disabled={!classEnabled}>
            <legend className="visually-hidden">资产大类配置</legend>
            <div className="strategy-rows">
              {draft.classRows.map(row => (
                <div className="strategy-row" key={row.symbol}>
                  <label htmlFor={`strategy-class-${row.symbol}`}>{row.label}</label>
                  <div className="strategy-input-unit">
                    <Input
                      id={`strategy-class-${row.symbol}`}
                      type="number"
                      min="0"
                      max="100"
                      step="any"
                      required
                      value={row.targetRatio}
                      aria-label={`${row.label}目标占比`}
                      onChange={event => updateClassRatio(row.symbol, event.target.value)}
                    />
                    <span>%</span>
                  </div>
                </div>
              ))}
            </div>
            <div className="strategy-total">
              <span>目标占比合计</span>
              <strong data-target-total="asset_class">{classTotal}</strong>
            </div>
          </fieldset>
        </section>

        <section
          className={`ui-card strategy-section${assetEnabled ? '' : ' is-disabled'}`}
          aria-labelledby="strategy-asset-title"
        >
          <div className="strategy-section-head">
            <h3 id="strategy-asset-title">单项资产</h3>
            <div className="strategy-enable">
              <Switch
                checked={assetEnabled}
                label="单项资产生效"
                onChange={checked => setActiveLevel(STRATEGY_LEVEL.ASSET, checked)}
              />
              <span>{assetEnabled ? '已生效' : '未生效'}</span>
            </div>
          </div>
          <fieldset className="strategy-editor" disabled={!assetEnabled}>
            <legend className="visually-hidden">单项资产配置</legend>
            <div className="strategy-add-row">
              <label className="visually-hidden" htmlFor="strategy-add-asset">选择单项资产</label>
              <Select
                id="strategy-add-asset"
                value={assetSelect}
                onChange={event => { setAssetSelect(event.target.value); setAddNote(''); }}
              >
                <option value="">选择配置项</option>
                {assetOptions.map(option => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </Select>
              <Button type="button" onClick={addAsset}>添加</Button>
            </div>
            {addNote && <p className="strategy-note" role="status">{addNote}</p>}
            <div className="strategy-rows">
              {draft.assetRows.length === 0 && <p className="strategy-empty">尚未添加单项资产。</p>}
              {draft.assetRows.map(row => {
                const label = assetRowLabel(row.symbol, assets);
                return (
                  <div className="strategy-row" key={row.symbol} data-asset-row={row.symbol}>
                    <label htmlFor={`strategy-asset-${row.symbol}`}>
                      {label}
                      {row.symbol !== CASH_TARGET_SYMBOL && <small>{row.symbol}</small>}
                    </label>
                    <div className="strategy-input-unit">
                      <Input
                        id={`strategy-asset-${row.symbol}`}
                        type="number"
                        min="0"
                        max="100"
                        step="any"
                        required
                        value={row.targetRatio}
                        aria-label={`${label}（单项资产）目标占比`}
                        onChange={event => updateAssetRatio(row.symbol, event.target.value)}
                      />
                      <span>%</span>
                    </div>
                    <Button
                      type="button"
                      variant="link"
                      aria-label={`移除${label}`}
                      onClick={() => removeAsset(row.symbol)}
                    >移除</Button>
                  </div>
                );
              })}
            </div>
            <div className="strategy-total">
              <span>目标占比合计</span>
              <strong data-target-total="asset">{assetTotal}</strong>
            </div>
          </fieldset>
        </section>

        <section className="ui-card strategy-section" aria-labelledby="strategy-rules-title">
          <div className="strategy-section-head">
            <div>
              <h3 id="strategy-rules-title">触发条件</h3>
              <p>任一已启用条件命中时提醒。</p>
            </div>
          </div>
          <div className="strategy-rule-list">
            {STRATEGY_RULE_KEYS.map(key => {
              const rule = draft.rules[key];
              const label = STRATEGY_RULE_LABELS[key];
              return (
                <div className="strategy-rule-row" key={key}>
                  <label>
                    <input
                      type="checkbox"
                      checked={rule.enabled}
                      onChange={event => updateRule(key, { enabled: event.target.checked })}
                    />
                    {label}
                  </label>
                  <div className="strategy-input-unit">
                    <Input
                      type="number"
                      aria-label={`${label}阈值`}
                      min={key === 'interval' ? 1 : 0}
                      step={key === 'interval' ? 1 : 'any'}
                      required
                      value={rule.value}
                      disabled={!rule.enabled}
                      onChange={event => updateRule(key, { value: event.target.value })}
                    />
                    <span>{STRATEGY_RULE_UNITS[key]}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        <div className="strategy-foot">
          <span id="strategy-save-status" role="status" className="strategy-status">{statusMessage}</span>
          <Button to={returnTo}>取消</Button>
          <Button variant="primary" type="submit" disabled={saving}>
            {saving ? '保存中…' : '保存策略'}
          </Button>
        </div>
      </form>
    </div>
  );
}
