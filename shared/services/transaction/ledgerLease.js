// 租约锁原语（TASK-118）：一组锁键的互斥持有、心跳续租与过期接管。
// 账户账本写入请用 accountLock.js；这里只供它与导入批次回收（transactionImport/recovery.js）使用。
//
// - 取锁：插入 LedgerLock{_id: 键}，重复键即被占用；有限等待后抛 LEASE_BUSY。
// - 持有：心跳每 RENEW_MS 续租；写库前须调用 confirm()，确认仍持有并把租约续满 LEASE_MS。
// - 接管：租约过期的记录以 (键, 旧 owner, 已过期) 条件更新换 owner，多个接管者只有一个成功。
// - 残余风险：confirm() 之后的单次写入若被挂起超过 LEASE_MS 才到达数据库，互斥不再成立（单机 MongoDB 无事务，不做栅栏校验）。

const crypto = require('crypto');
const LedgerLock = require('../../models/ledgerLock');
const { logger } = require('../../config/logger');

const LEASE_MS = 60_000;
const RENEW_MS = 15_000;
const WAIT_MS = 3_000;

// #207：默认等待可由 LEDGER_LOCK_WAIT_MS 覆盖，仅供测试缩短「账户被占用返回 409」用例的等待；
// 生产不设置，行为不变。每次创建租约时读取；非负整数以外的值回落到默认。
function defaultWaitMs() {
  const raw = process.env.LEDGER_LOCK_WAIT_MS;
  return /^\d+$/.test(raw || '') ? Number(raw) : WAIT_MS;
}
const RETRY_MS = 40;

const pause = ms => new Promise(resolve => { setTimeout(resolve, ms); });
const leaseEnd = () => new Date(Date.now() + LEASE_MS);

function leaseError(code, message, holderKind) {
  const error = new Error(message);
  error.status = 409;
  error.code = code;
  error.holderKind = holderKind;
  return error;
}

class LedgerLease {
  /**
   * @param {object} options { kind, importBatchId?, waitMs?, onTakeover? }
   *   onTakeover(importBatchId)：接管到未回收的导入批次时调用，成功后才算取得该键。
   */
  constructor({ kind, importBatchId, waitMs = defaultWaitMs(), onTakeover }) {
    this.owner = crypto.randomUUID();
    this.kind = kind;
    this.importBatchId = importBatchId;
    this.waitMs = waitMs;
    this.onTakeover = onTakeover;
    this.keys = [];
    this.timer = setInterval(() => {
      // 续租失败不在此抛出：写入前的 confirm() 会发现并中止
      this.renew().catch(error => logger.warn('LEDGER_LEASE_RENEW_FAILED', { error: error.message }));
    }, RENEW_MS);
    this.timer.unref();
  }

  /** 依次取得 keys（调用方负责固定顺序）。失败时已取得的键仍在 this.keys，由调用方 release()。 */
  async add(keys) {
    const deadline = Date.now() + this.waitMs;
    for (const key of keys) {
      if (!this.keys.includes(key)) await this.acquire(key, deadline);
    }
  }

  async acquire(key, deadline) {
    for (;;) {
      try {
        await LedgerLock.create({ _id: key, owner: this.owner, kind: this.kind, importBatchId: this.importBatchId, expiresAt: leaseEnd() });
        this.keys.push(key);
        return;
      } catch (error) {
        if (error.code !== 11000) throw error;
      }
      const held = await LedgerLock.findById(key).lean();
      if (!held) continue;
      if (held.expiresAt <= new Date() && await this.takeOver(key, held)) return;
      if (Date.now() >= deadline) throw leaseError('LEASE_BUSY', `ledger lock busy: ${key}`, held.kind);
      await pause(RETRY_MS + Math.random() * RETRY_MS);
    }
  }

  async takeOver(key, held) {
    const outcome = await LedgerLock.updateOne(
      { _id: key, owner: held.owner, expiresAt: { $lt: new Date() } },
      { $set: { owner: this.owner, kind: this.kind, expiresAt: leaseEnd() } }
    );
    if (!outcome.matchedCount) return false;
    logger.warn('LEDGER_LEASE_TAKEN_OVER', { key, previousKind: held.kind });
    this.keys.push(key);
    if (held.importBatchId) {
      try {
        await this.onTakeover?.(held.importBatchId);
      } catch (error) {
        // 回收未完成：交还为「已过期」，保留 importBatchId 供下一次接管继续回收
        this.keys = this.keys.filter(item => item !== key);
        await LedgerLock.updateOne({ _id: key, owner: this.owner }, { $set: { expiresAt: new Date(0) } });
        throw error;
      }
    }
    await LedgerLock.updateOne(
      { _id: key, owner: this.owner },
      this.importBatchId ? { $set: { importBatchId: this.importBatchId } } : { $unset: { importBatchId: '' } }
    );
    return true;
  }

  async renew() {
    if (!this.keys.length) return true;
    const keys = [...this.keys];
    const outcome = await LedgerLock.updateMany({ _id: { $in: keys }, owner: this.owner }, { $set: { expiresAt: leaseEnd() } });
    return outcome.matchedCount === keys.length;
  }

  /** 写库前调用：仍持有全部键则续满租约，否则抛 LEASE_LOST（本次写入必须放弃）。 */
  async confirm() {
    if (!await this.renew()) throw leaseError('LEASE_LOST', 'ledger lock lost');
  }

  async release() {
    clearInterval(this.timer);
    try {
      if (this.keys.length) await LedgerLock.deleteMany({ _id: { $in: this.keys }, owner: this.owner });
    } catch (error) {
      // 写入已完成，不因释放失败改变结果：租约到期后由下一个写入者接管
      logger.warn('LEDGER_LEASE_RELEASE_FAILED', { error: error.message });
    }
  }

  /** 不释放、只停止续租：批次未能回收时使用，等租约过期后由接管者继续。 */
  abandon() {
    clearInterval(this.timer);
  }
}

module.exports = { LedgerLease, LEASE_MS };
