// 券商账户（TASK-117 / Spec #115 R1）：账户身份、资料待补推导与增删改查。
// 存储沿用 SourceAccount 集合与 _id；导入链路核对报表标识在 transactionImport/account.js，
// 共用本文件的标识哈希、完整性判定、掩码与视图。完整账户标识从不落库、不回显、不写日志。

const crypto = require('crypto');
const mongoose = require('mongoose');
const SourceAccount = require('../models/sourceAccount');
const Portfolio = require('../models/portfolio');
const Transaction = require('../models/transaction');
const TransferLeg = require('../models/transferLeg');
const { SOURCE_BROKERS } = require('../constants/import.constants');
const { visibleQuery } = require('./transaction/visibility');
const { withAccountLock } = require('./transaction/accountLock');
const { businessError } = require('./transactionImport/common');

const TEXT_LIMIT = 60;
const ACCOUNT_NUMBER_LIMIT = 64;
// 末 4 位会展示，标识必须更长，否则掩码等于泄露全文；也挡住只填末 4 位的误填
const ACCOUNT_NUMBER_MIN = 5;

// ── 标识与视图 ──

function normalizeAccountNumber(value) {
  return String(value ?? '').trim().replace(/[\s-]/g, '').toUpperCase();
}

// 掩码字符：报表或截图里常见的遮挡写法
const isMaskedAccountNumber = value => /[*•●…]/.test(String(value ?? ''));

/** 是否为可用于识别账户的完整标识（长度足够且不是掩码）。录入与报表核对共用。 */
function isCompleteAccountNumber(value) {
  const { length } = normalizeAccountNumber(value);
  return length >= ACCOUNT_NUMBER_MIN && length <= ACCOUNT_NUMBER_LIMIT && !isMaskedAccountNumber(value);
}

function accountKeyHash(broker, accountNumber) {
  const normalized = normalizeAccountNumber(accountNumber);
  if (!normalized) return null;
  return crypto.createHash('sha256').update(`${broker}:${normalized}`).digest('hex');
}

function last4(accountNumber) {
  const normalized = normalizeAccountNumber(accountNumber);
  return normalized ? normalized.slice(-4) : undefined;
}

/** 显示名称：用户确认过的 alias，否则临时名称（迁移写入；缺失时由 _id 稳定推出）。 */
function displayName(doc) {
  if (doc.alias) return doc.alias;
  if (doc.temporaryName) return doc.temporaryName;
  const suffix = Number.parseInt(String(doc._id).slice(-8), 16) % 10000;
  return `券商账户 ${String(suffix).padStart(4, '0')}`;
}

/** 缺哪些资料（broker / accountNumber / alias）；空数组即资料完整。账户类型可后补，不计入。 */
function missingProfileFields(doc) {
  const missing = [];
  if (!doc.broker) missing.push('broker');
  if (!doc.accountKeyHash) missing.push('accountNumber');
  if (!doc.alias) missing.push('alias');
  return missing;
}

/** 资料待补：可读、可汇总、可编辑，不可导入。 */
function isProfilePending(doc) {
  return missingProfileFields(doc).length > 0;
}

function toView(doc) {
  if (!doc) return null;
  return {
    id: String(doc._id),
    broker: doc.broker || null,
    alias: displayName(doc),
    accountKeyLast4: doc.accountKeyLast4 || null,
    accountType: doc.accountType || null,
    portfolioId: doc.portfolioId ? String(doc.portfolioId) : null,
    portfolioIds: (doc.portfolioIds || []).map(String),
    profileStatus: isProfilePending(doc) ? 'pending' : 'complete',
    missingFields: missingProfileFields(doc)
  };
}

async function withPortfolioNames(views) {
  const ids = [...new Set(views.map(view => view.portfolioId).filter(Boolean))];
  const portfolios = ids.length ? await Portfolio.find({ _id: { $in: ids } }).select('name').lean() : [];
  const names = new Map(portfolios.map(item => [String(item._id), item.name]));
  return views.map(view => ({ ...view, portfolioName: names.get(view.portfolioId) || null }));
}

/** 账户文档 → 视图（含归属组合名称）。 */
const describeAccounts = docs => withPortfolioNames(docs.map(toView));

// ── 入参校验 ──

function readBroker(value) {
  const broker = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!SOURCE_BROKERS.includes(broker)) {
    throw businessError(400, 'INVALID_BROKER', `请选择券商（${SOURCE_BROKERS.join(' / ')}）`);
  }
  return broker;
}

function readAlias(value) {
  const alias = typeof value === 'string' ? value.trim() : '';
  if (!alias || alias.length > TEXT_LIMIT) {
    throw businessError(400, 'INVALID_ALIAS', `账户名称须为 1–${TEXT_LIMIT} 个字`);
  }
  return alias;
}

function readAccountNumber(value) {
  const normalized = typeof value === 'string' ? normalizeAccountNumber(value) : '';
  if (!isCompleteAccountNumber(normalized)) {
    throw businessError(
      400, 'INVALID_ACCOUNT_NUMBER',
      `请填写完整的账户标识（${ACCOUNT_NUMBER_MIN}–${ACCOUNT_NUMBER_LIMIT} 位，不能是掩码或末几位）`
    );
  }
  return normalized;
}

/** 可选字段：null / 空串表示清空 */
function readAccountType(value) {
  if (value === null) return undefined;
  if (typeof value !== 'string' || value.trim().length > TEXT_LIMIT) {
    throw businessError(400, 'INVALID_ACCOUNT_TYPE', `账户类型不超过 ${TEXT_LIMIT} 个字`);
  }
  return value.trim() || undefined;
}

function notFound() {
  return businessError(404, 'SOURCE_ACCOUNT_NOT_FOUND', '券商账户不存在');
}

/** 执行写入；撞上 (broker, accountKeyHash) 唯一索引时转成可打开已有账户的 409。 */
async function guardIdentity(identity, write) {
  try {
    return await write();
  } catch (error) {
    if (error.code !== 11000) throw error;
    const existing = await SourceAccount.findOne(identity).lean();
    throw businessError(
      409, 'SOURCE_ACCOUNT_EXISTS', '该券商下已有相同标识的账户',
      existing ? { account: toView(existing) } : undefined
    );
  }
}

// ── 增删改查 ──

async function listBrokerageAccounts() {
  const docs = await SourceAccount.find({}).lean();
  const views = docs.map(toView).sort((a, b) => a.alias.localeCompare(b.alias, 'zh-CN') || a.id.localeCompare(b.id));
  return withPortfolioNames(views);
}

async function getBrokerageAccount(id) {
  if (!mongoose.Types.ObjectId.isValid(id)) throw businessError(400, 'INVALID_SOURCE_ACCOUNT_ID', '券商账户 id 无效');
  const doc = await SourceAccount.findById(id).lean();
  if (!doc) throw notFound();
  const [[view], transactionCount] = await Promise.all([
    withPortfolioNames([toView(doc)]),
    Transaction.countDocuments(visibleQuery({ sourceAccountId: id }))
  ]);
  return { ...view, transactionCount };
}

async function createBrokerageAccount(input = {}) {
  const broker = readBroker(input.broker);
  const alias = readAlias(input.alias);
  const accountNumber = readAccountNumber(input.accountNumber);
  const accountType = input.accountType === undefined ? undefined : readAccountType(input.accountType);
  const identity = { broker, accountKeyHash: accountKeyHash(broker, accountNumber) };
  // 唯一性完全由索引保证：首次启动时索引可能仍在后台建立，先等它就绪
  await SourceAccount.init();
  const created = await guardIdentity(identity, () => SourceAccount.create({
    ...identity, accountKeyLast4: last4(accountNumber), alias, accountType
  }));
  return getBrokerageAccount(created._id);
}

/**
 * 编辑 / 补齐资料：只改传入的字段，身份 _id、归属与流水关联不变。
 * 标识哈希含券商，因此换券商必须同时重填标识；身份编辑按读到的旧身份做条件更新，避免并发编辑写出不匹配的组合。
 */
async function updateBrokerageAccount(id, input = {}) {
  if (!mongoose.Types.ObjectId.isValid(id)) throw businessError(400, 'INVALID_SOURCE_ACCOUNT_ID', '券商账户 id 无效');
  const current = await SourceAccount.findById(id).lean();
  if (!current) throw notFound();

  const $set = {};
  const $unset = {};
  if (input.alias !== undefined) $set.alias = readAlias(input.alias);
  if (input.accountType !== undefined) {
    const accountType = readAccountType(input.accountType);
    if (accountType) $set.accountType = accountType;
    else $unset.accountType = 1;
  }

  const filter = { _id: id };
  const editsIdentity = input.broker !== undefined || input.accountNumber !== undefined;
  if (editsIdentity) {
    const broker = input.broker === undefined ? current.broker : readBroker(input.broker);
    if (!broker) throw businessError(400, 'BROKER_REQUIRED', '请先选择券商，再填写账户标识');
    if (input.accountNumber !== undefined) {
      const accountNumber = readAccountNumber(input.accountNumber);
      $set.accountKeyHash = accountKeyHash(broker, accountNumber);
      $set.accountKeyLast4 = last4(accountNumber);
    } else if (broker !== current.broker && current.accountKeyHash) {
      throw businessError(400, 'ACCOUNT_NUMBER_REQUIRED', '更换券商时请重新填写完整的账户标识');
    }
    $set.broker = broker;
    filter.broker = current.broker ?? null;
    filter.accountKeyHash = current.accountKeyHash ?? null;
  }

  const update = {};
  if (Object.keys($set).length) update.$set = $set;
  if (Object.keys($unset).length) update.$unset = $unset;
  if (!Object.keys(update).length) throw businessError(400, 'NO_CHANGES', '没有可更新的内容');

  await SourceAccount.init();
  const write = () => guardIdentity(
    { broker: $set.broker, accountKeyHash: $set.accountKeyHash },
    () => SourceAccount.findOneAndUpdate(filter, update, { returnDocument: 'after', runValidators: true }).lean()
  );
  // 身份编辑须持账户锁：导入确认在锁内按券商与标识核对报表，核对与写入之间身份不能变
  const updated = editsIdentity
    ? await withAccountLock([id], async (lock) => {
      await lock.confirm();
      return write();
    })
    : await write();
  if (!updated) {
    if (!editsIdentity) throw notFound();
    throw businessError(409, 'SOURCE_ACCOUNT_CHANGED', '账户资料已被其他操作修改，请刷新后重试');
  }
  return getBrokerageAccount(id);
}

/**
 * 删除没有流水的账户。写入中的流水（pending）也算流水；暂存待配对的划转之后会以本账户入账，须先放弃。
 * 判断与删除都在账户锁内完成，与手工入账、导入确认互斥。
 */
async function deleteBrokerageAccount(id) {
  const account = await getBrokerageAccount(id);
  return withAccountLock([account.id], async (lock) => {
    if (await Transaction.countDocuments({ sourceAccountId: account.id })) {
      throw businessError(409, 'SOURCE_ACCOUNT_HAS_TRANSACTIONS', '该账户已有流水，不能删除');
    }
    if (await TransferLeg.exists({ sourceAccountId: account.id, status: { $in: ['pending', 'staged', 'consuming'] } })) {
      throw businessError(409, 'SOURCE_ACCOUNT_HAS_STAGED_TRANSFERS', '该账户有待配对的证券划转，请先处理或放弃后再删除');
    }
    await lock.confirm();
    const { deletedCount } = await SourceAccount.deleteOne({ _id: account.id });
    if (!deletedCount) throw notFound();
    return { id: account.id };
  });
}

module.exports = {
  normalizeAccountNumber,
  isMaskedAccountNumber,
  isCompleteAccountNumber,
  accountKeyHash,
  last4,
  describeAccounts,
  displayName,
  missingProfileFields,
  isProfilePending,
  toView,
  listBrokerageAccounts,
  getBrokerageAccount,
  createBrokerageAccount,
  updateBrokerageAccount,
  deleteBrokerageAccount
};
