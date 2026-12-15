// FxRate 存量迁移（#133）：唯一索引由 (currency, date) 换为 (currency, date, source)，并补齐来源与日期依据。
// - 幂等：只补缺字段、只创建缺失的更正记录，重跑不改变结果；
// - 保留存量与人工记录：不删除、不改动 rateToCny / date / source（除缺 source 补默认 er-api）；
// - 存量 er-api 的 date 是同步日期，标 dateBasis=sync：保留供核对，不参与同日取值；
// - 有供应商更新时间（providerUpdatedAt）且日期错位的记录：保留原记录，补出按多伦多批次日期归档的记录。
const FxRateModel = require('../models/fxRate');
const { FX_SOURCES, FX_DATE_BASIS } = require('../constants/fx.constants');
const { toBatchDate } = require('./fxRate.service');

const dateString = (date) => new Date(date).toISOString().slice(0, 10);

async function snapshot(model) {
  const docs = await model.find().lean();
  const bySource = {};
  for (const doc of docs) {
    const key = doc.source || '(missing)';
    bySource[key] = (bySource[key] || 0) + 1;
  }
  const indexes = (await model.listIndexes()).map(({ name, key, unique }) => ({ name, key, unique: Boolean(unique) }));
  return { count: docs.length, bySource, indexes };
}

async function migrateFxRates({ model = FxRateModel } = {}) {
  const before = await snapshot(model);
  await model.syncIndexes();
  const docs = await model.find().lean();
  const existing = new Set(docs.map(doc => `${doc.currency}|${dateString(doc.date)}|${doc.source || FX_SOURCES.ER_API}`));
  let updated = 0;
  let created = 0;
  for (const doc of docs) {
    const set = {};
    const source = doc.source || FX_SOURCES.ER_API;
    if (!doc.source) set.source = source;
    const basis = doc.dateBasis || (source === FX_SOURCES.ER_API ? FX_DATE_BASIS.SYNC : FX_DATE_BASIS.QUOTE);
    if (!doc.dateBasis) set.dateBasis = basis;
    if (!doc.syncedAt && source === FX_SOURCES.ER_API && (doc.updatedAt || doc.createdAt)) {
      set.syncedAt = doc.updatedAt || doc.createdAt;
    }
    if (Object.keys(set).length) {
      await model.updateOne({ _id: doc._id }, { $set: set });
      updated += 1;
    }
    if (doc.providerUpdatedAt && basis !== FX_DATE_BASIS.QUOTE) {
      const batchDate = toBatchDate(doc.providerUpdatedAt.toUTCString());
      const key = `${doc.currency}|${batchDate}|${source}`;
      if (batchDate !== dateString(doc.date) && !existing.has(key)) {
        await model.create({
          currency: doc.currency, rateToCny: doc.rateToCny, date: new Date(`${batchDate}T00:00:00.000Z`), source,
          dateBasis: FX_DATE_BASIS.QUOTE, providerUpdatedAt: doc.providerUpdatedAt, syncedAt: doc.syncedAt || set.syncedAt,
          note: `corrected from ${dateString(doc.date)}`
        });
        existing.add(key);
        created += 1;
      }
    }
  }
  const after = await snapshot(model);
  return { before, after, updated, created };
}

module.exports = { migrateFxRates };
