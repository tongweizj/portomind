#!/usr/bin/env node
// server/scripts/verify-brokerage-account.cjs
//
// TASK-117：在真实 MongoDB 上验证券商账户的唯一索引、并发新建 / 补齐、条件更新与删除规则
// （集成测试用内存替身，证明不了索引与查询语义）。
//
// 不读取任何 .env：必须显式给出一次性实例的地址；数据写入随机命名的临时库，结束即删除。
// 运行：VERIFY_MONGO_URI=mongodb://127.0.0.1:27117 node server/scripts/verify-brokerage-account.cjs

const assert = require('node:assert/strict');
const mongoose = require('mongoose');
mongoose.set('strictQuery', true);

const SourceAccount = require('@portomind/shared/models/sourceAccount');
const service = require('@portomind/shared/services/brokerageAccount.service');

const TEMP_DB = `portomind_brokerage_verify_${process.pid}_${Date.now()}`;
const rejectsWith = (promise, code) => assert.rejects(promise, error => error.code === code);

async function main() {
  if (!process.env.VERIFY_MONGO_URI) throw new Error('VERIFY_MONGO_URI is required（一次性实例，勿指向业务库）');
  await mongoose.connect(process.env.VERIFY_MONGO_URI, { dbName: TEMP_DB });
  try {
    // 连接后立刻并发新建：索引可能仍在建立，服务必须等它就绪
    const input = { broker: 'questrade', alias: '合成账户', accountNumber: 'SYN-0001-4827' };
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => service.createBrokerageAccount(input)));
    const created = results.filter(item => item.status === 'fulfilled').map(item => item.value);
    assert.equal(created.length, 1);
    const [account] = created;
    for (const item of results.filter(entry => entry.status === 'rejected')) {
      assert.equal(item.reason.code, 'SOURCE_ACCOUNT_EXISTS');
      assert.equal(item.reason.details.account.id, account.id);
    }
    assert.equal(await SourceAccount.countDocuments({}), 1);
    console.log('PASS 10 个并发新建只生成一个账户，其余指向已有账户');

    // 迁移形态：缺 broker / 标识 / 名称的账户可并存；字段缺失时条件更新仍能命中
    const { insertedIds } = await SourceAccount.collection.insertMany([
      { temporaryName: '券商账户 0001' }, { temporaryName: '券商账户 0002' }
    ]);
    const [first, second] = Object.values(insertedIds).map(String);
    assert.equal((await service.getBrokerageAccount(first)).profileStatus, 'pending');
    await rejectsWith(service.updateBrokerageAccount(first, { broker: input.broker, accountNumber: input.accountNumber }), 'SOURCE_ACCOUNT_EXISTS');
    const identity = { broker: 'other', accountNumber: 'SYN-9000-1111' };
    const completions = await Promise.allSettled([first, second].map((id, index) => (
      service.updateBrokerageAccount(id, { ...identity, alias: `合成账户 ${index}` })
    )));
    assert.deepEqual(completions.map(item => item.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(completions.find(item => item.status === 'rejected').reason.code, 'SOURCE_ACCOUNT_EXISTS');
    assert.equal(completions.find(item => item.status === 'fulfilled').value.profileStatus, 'complete');
    console.log('PASS 补齐资料遵守同一唯一规则，并发补成同一身份只有一个成功');

    // 并发身份编辑不会留下券商与标识哈希不匹配的账户
    for (let round = 0; round < 20; round += 1) {
      const { insertedId } = await SourceAccount.collection.insertOne({ temporaryName: '券商账户 0003' });
      await Promise.allSettled([
        service.updateBrokerageAccount(insertedId, { broker: 'questrade', accountNumber: `SYN-RACE-${round}` }),
        service.updateBrokerageAccount(insertedId, { broker: 'wealthsimple' })
      ]);
      const doc = await SourceAccount.findById(insertedId).lean();
      if (doc.accountKeyHash) assert.equal(doc.accountKeyHash, service.accountKeyHash(doc.broker, `SYN-RACE-${round}`));
    }
    console.log('PASS 并发身份编辑 20 轮后券商与标识哈希始终匹配');

    const typed = await service.updateBrokerageAccount(account.id, { accountType: 'TFSA' });
    assert.equal(typed.accountType, 'TFSA');
    assert.equal((await service.updateBrokerageAccount(account.id, { accountType: null })).accountType, null);

    await mongoose.connection.collection('transactions').insertOne({ sourceAccountId: new mongoose.Types.ObjectId(account.id) });
    await rejectsWith(service.deleteBrokerageAccount(account.id), 'SOURCE_ACCOUNT_HAS_TRANSACTIONS');
    await service.deleteBrokerageAccount(second);
    await rejectsWith(service.getBrokerageAccount(second), 'SOURCE_ACCOUNT_NOT_FOUND');
    assert.equal((await service.getBrokerageAccount(account.id)).transactionCount, 1);
    console.log('PASS 有流水的账户拒绝删除，无流水的账户可删除');
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  console.error('FAIL', error);
  process.exitCode = 1;
});
