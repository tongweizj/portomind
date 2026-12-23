// 单条流水的现金口径（现金币种、金额、现金日期）：账户现金余额（accountLedger.js）、
// 手工编辑（transaction.service.js）与现金核对（transactionImport/cashReconciliation.js）共用。

const dayjs = require('dayjs');
const utc = require('dayjs/plugin/utc');
const { CASH_ACTIONS } = require('../../constants/transaction.constants');
const { localTradeDay } = require('./positionCalculator');

dayjs.extend(utc);

// 有现金效果、须按结算日核对的成交动作（拆股、证券划转无现金效果，不参与）。
const SETTLED_TRADE_ACTIONS = Object.freeze(['buy', 'sell', 'div_reinvest']);

// 金额推算的精度（去除浮点噪声，不做分币舍入：券商净额的分币差异原样保留）
function roundAmount(value) {
  return Math.round(value * 1e6) / 1e6;
}

function roundMoney(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100 || 0;
}

function utcDay(value) {
  return value ? dayjs.utc(value).format('YYYY-MM-DD') : null;
}

function cashCurrencyOf(tx) {
  return tx.cashCurrency || tx.currency;
}

function hasCashAmount(tx) {
  return typeof tx.cashAmount === 'number' && Number.isFinite(tx.cashAmount);
}

function settlementKnown(tx) {
  return tx.settlementStatus !== 'unknown' && Boolean(tx.settlementDate);
}

/** 是否有现金效果。分红再投未记券商现金额时，分红与再投相抵。 */
function hasCashEffect(tx) {
  if (tx.action === 'div_reinvest') return hasCashAmount(tx);
  return SETTLED_TRADE_ACTIONS.includes(tx.action) || CASH_ACTIONS.includes(tx.action);
}

/**
 * 现金日期：有结算日用结算日；成交无结算日则未知（day = null）；现金类流水按活动日。
 * activityDayOf 默认取流水自带时区的交易日；按其他口径归日的读数（家庭日）传入自己的归日规则。
 */
function cashDateOf(tx, activityDayOf = localTradeDay) {
  if (settlementKnown(tx)) return { day: utcDay(tx.settlementDate), basis: 'settlement' };
  if (SETTLED_TRADE_ACTIONS.includes(tx.action)) return { day: null, basis: null };
  return { day: tx.date ? activityDayOf(tx) : null, basis: 'activity' };
}

/**
 * 由数量、单价与费用推算带符号现金额（现金币种）；不能推算时为 null，不猜。
 * 跨币种成交须有报表汇率 cashFxRate（1 资产币种 = cashFxRate 现金币种）。
 */
function deriveCashAmount({ action, quantity, price, fee, currency, cashCurrency, cashFxRate }) {
  const sign = { buy: -1, sell: 1, div_cash: 1 }[action];
  if (!sign || quantity == null || price == null) return null;
  const gross = roundAmount(Number(quantity) * Number(price));
  if (!Number.isFinite(gross)) return null;
  if (cashCurrency && currency && cashCurrency !== currency && !cashFxRate) return null;
  return roundAmount((sign * gross - (Number(fee) || 0)) * (cashFxRate || 1));
}

module.exports = {
  SETTLED_TRADE_ACTIONS,
  roundMoney,
  utcDay,
  cashCurrencyOf,
  hasCashAmount,
  settlementKnown,
  hasCashEffect,
  cashDateOf,
  deriveCashAmount
};
