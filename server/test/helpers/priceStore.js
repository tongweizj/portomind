// Price / PriceDifference 的内存替身：让价格写入规则在无 MongoDB 下走真实代码。
const Price = require('@portomind/shared/models/price');
const PriceDifference = require('@portomind/shared/models/priceDifference');

function matches(doc, filter) {
  return Object.entries(filter).every(([key, expected]) => {
    const actual = doc[key];
    if (expected instanceof Date) return actual?.getTime() === expected.getTime();
    if (expected && typeof expected === 'object') {
      return Object.entries(expected).every(([op, value]) => {
        if (op === '$gte') return actual >= value;
        if (op === '$lte') return actual <= value;
        if (op === '$lt') return actual < value;
        if (op === '$ne') return String(actual) !== String(value);
        if (op === '$exists') return (actual !== undefined) === value;
        throw new Error(`unsupported operator ${op}`);
      });
    }
    return String(actual) === String(expected) && actual !== undefined;
  });
}

const query = compute => ({
  sort(spec) {
    if (spec?.timestamp) return query(() => compute().sort((a, b) => (a.timestamp - b.timestamp) * spec.timestamp));
    return this;
  },
  select() { return this; },
  skip(count) { return query(() => compute().slice(count)); },
  limit(count) { return query(() => compute().slice(0, count)); },
  lean: async () => compute(),
  then(resolve, reject) { return Promise.resolve(compute()).then(resolve, reject); }
});

/** 安装替身（随测试结束自动还原）。返回 { prices, differences, seed }。 */
function stubPriceStore(t) {
  const prices = [];
  const differences = [];
  let sequence = 0;
  const insert = doc => {
    if (prices.some(row => row.symbol === doc.symbol && row.timestamp.getTime() === doc.timestamp.getTime())) {
      throw Object.assign(new Error('duplicate key'), { code: 11000 });
    }
    sequence += 1;
    const row = { _id: `price-${sequence}`, ...doc };
    prices.push(row);
    return { ...row };
  };
  const copies = filter => prices.filter(row => matches(row, filter)).map(row => ({ ...row }));
  const patch = (row, update) => {
    if (!row) return null;
    Object.assign(row, update.$set || update);
    for (const [key, value] of Object.entries(update.$push || {})) row[key] = [...(row[key] || []), value];
    return { ...row };
  };

  t.mock.method(Price, 'find', filter => query(() => copies(filter)));
  t.mock.method(Price, 'countDocuments', async filter => copies(filter).length);
  t.mock.method(Price, 'findOne', filter => {
    const single = { sort: () => single, lean: async () => copies(filter).sort((a, b) => b.timestamp - a.timestamp)[0] || null };
    return single;
  });
  t.mock.method(Price, 'findById', id => query(() => copies({ _id: id })[0] || null));
  t.mock.method(Price, 'create', async doc => insert(doc));
  t.mock.method(Price, 'findOneAndUpdate', async (filter, update) => patch(prices.find(row => matches(row, filter)), update));
  t.mock.method(Price, 'findByIdAndUpdate', async (id, update) => patch(prices.find(row => row._id === id), update));
  t.mock.method(PriceDifference, 'updateOne', async (filter, update) => {
    let row = differences.find(item => matches(item, filter));
    if (!row) { row = { ...filter }; differences.push(row); }
    Object.assign(row, update.$set);
    return { acknowledged: true };
  });
  t.mock.method(PriceDifference, 'updateMany', async (filter, update) => {
    for (const row of differences.filter(item => matches(item, filter))) Object.assign(row, update.$set);
    return { acknowledged: true };
  });
  return { prices, differences, seed: doc => insert({ ...doc, timestamp: new Date(doc.timestamp) }) };
}

module.exports = { stubPriceStore };
