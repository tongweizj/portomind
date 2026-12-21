#!/usr/bin/env node
// server/scripts/verify-account-clear.cjs
//
// #190：在真实 MongoDB 上验证「清空全部流水」/「删除券商账户」：>500 笔写入、跨账户对端成对删除、
// 并发重复提交（账户锁 + requestKey 唯一索引）、重试幂等、清空后的导入预览纪元。内存替身证明不了锁与索引语义。
// 不读取 .env：必须显式给出一次性实例地址；数据写入随机命名的临时库，结束即删除。全部为合成数据。
// 运行：VERIFY_MONGO_URI=mongodb://127.0.0.1:27118 node server/scripts/verify-account-clear.cjs

const assert = require('node:assert/strict');
const mongoose = require('mongoose');
mongoose.set('strictQuery', true);

const SourceAccount = require('@portomind/shared/models/sourceAccount');
const Transaction = require('@portomind/shared/models/transaction');
const ImportBatch = require('@portomind/shared/models/importBatch');
const service = require('@portomind/shared/services/accountClear.service');

const TEMP_DB = `portomind_clear_verify_${process.pid}_${Date.now()}`;

async function main() {
  if (!process.env.VERIFY_MONGO_URI) throw new Error('VERIFY_MONGO_URI is required（一次性实例，勿指向业务库）');
  await mongoose.connect(process.env.VERIFY_MONGO_URI, { dbName: TEMP_DB });
  try {
    await Promise.all([SourceAccount.init(), ImportBatch.init(), Transaction.init()]);
    const [resp, family, other] = await SourceAccount.insertMany([
      { broker: 'questrade', alias: '合成 RESP', accountKeyHash: 'a'.repeat(64), accountKeyLast4: '4827' },
      { broker: 'questrade', alias: '合成 Family RESP', accountKeyHash: 'b'.repeat(64), accountKeyLast4: '9135' },
      { broker: 'other', alias: '合成 其他', accountKeyHash: 'c'.repeat(64), accountKeyLast4: '1111' }
    ]);
    const tx = (account, i, extra = {}) => ({
      sourceAccountId: account._id, symbol: 'VFV.TO', assetType: 'etf', market: 'CA', currency: 'CAD',
      action: 'buy', quantity: 1, price: 100, fee: 0, date: new Date(Date.UTC(2025, 0, 1 + (i % 300))), ...extra
    });
    const rows = Array.from({ length: 600 }, (_, i) => tx(resp, i));
    const group = 'verify-group';
    const common = { symbol: 'VFV.TO', assetType: 'etf', market: 'CA', currency: 'CAD', quantity: 5, price: 100, fee: 0, date: new Date('2026-02-01'), pairGroupId: group, source: { kind: 'manual', importBatchId: new mongoose.Types.ObjectId() } };
    rows.push({ sourceAccountId: resp._id, action: 'transfer_out', ...common, transfer: { direction: 'out', counterpartSourceAccountId: family._id } });
    rows.push({ sourceAccountId: family._id, action: 'transfer_in', carryCost: 500, ...common, transfer: { direction: 'in', counterpartSourceAccountId: resp._id } });
    rows.push(tx(family, 1), tx(other, 2));
    await Transaction.insertMany(rows);

    const scope = await service.previewClearLedger(resp._id);
    assert.equal(scope.transactionCount, 601);
    assert.equal(scope.counterparts[0].transactions.length, 1);
    assert.equal(scope.canConfirm, true);

    // 并发重复提交：恰好写一次，另一个要么 replayed 要么因锁被拒（409），不会重复删除或扩大范围
    const results = await Promise.allSettled([
      service.clearLedger(resp._id, { scopeToken: scope.scopeToken }),
      service.clearLedger(resp._id, { scopeToken: scope.scopeToken })
    ]);
    assert.ok(results.some(item => item.status === 'fulfilled' && !item.value.replayed), JSON.stringify(results));
    for (const item of results.filter(entry => entry.status === 'rejected')) assert.equal(item.reason.status, 409);
    assert.equal(await Transaction.countDocuments({ sourceAccountId: resp._id }), 0);
    assert.equal(await Transaction.countDocuments({ sourceAccountId: family._id }), 1, '对手账户其他流水保留');
    assert.equal(await Transaction.countDocuments({ sourceAccountId: other._id }), 1);
    const again = await service.clearLedger(resp._id, { scopeToken: scope.scopeToken });
    assert.equal(again.replayed, true);
    assert.equal(again.deletedCount, 602);
    assert.equal(await ImportBatch.countDocuments({ kind: 'deletion', status: 'committed' }), 1);
    const kept = await SourceAccount.findById(resp._id).lean();
    assert.equal(kept.accountKeyHash, 'a'.repeat(64));
    assert.ok(kept.ledgerEpoch);
    console.log('PASS 601 笔 + 对端 1 笔一次清空；并发重复提交只写一次，重试幂等，账户身份与其他流水保留');

    // 预览后新增流水：确认 409，未删除
    await Transaction.create(tx(other, 3));
    const stale = await service.previewDeleteAccount(other._id);
    await Transaction.create(tx(other, 4));
    await assert.rejects(service.deleteAccount(other._id, { scopeToken: stale.scopeToken }), e => e.code === 'CLEAR_SCOPE_CHANGED');
    assert.equal(await Transaction.countDocuments({ sourceAccountId: other._id }), 3);
    const fresh = await service.previewDeleteAccount(other._id);
    await service.deleteAccount(other._id, { scopeToken: fresh.scopeToken });
    assert.equal(await SourceAccount.countDocuments({ _id: other._id }), 0);
    assert.equal(await Transaction.countDocuments({ sourceAccountId: other._id }), 0);
    console.log('PASS 预览后新增流水则确认被拒；重新预览后删除账户连同流水');
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}

main().catch((error) => { console.error(error); process.exit(1); });
