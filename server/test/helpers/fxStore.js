// 内存版 FxRate 存储：按 filter 中的 currency/source/date 精确或范围匹配，支持 upsert。
// 只替换持久层，业务路径（采集、折算、取值）走真实代码。
const FxRate = require('@portomind/shared/models/fxRate');

function sameValue(a, b) {
  if (a instanceof Date || b instanceof Date) return new Date(a).getTime() === new Date(b).getTime();
  return a === b;
}

function matches(doc, filter = {}) {
  return Object.entries(filter).every(([key, cond]) => {
    const value = doc[key];
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      return Object.entries(cond).every(([op, bound]) => {
        const left = new Date(value).getTime();
        const right = new Date(bound).getTime();
        if (op === '$lte') return left <= right;
        if (op === '$lt') return left < right;
        if (op === '$gte') return left >= right;
        if (op === '$gt') return left > right;
        if (op === '$in') return bound.includes(value);
        throw new Error(`unsupported operator ${op}`);
      });
    }
    return sameValue(value, cond);
  });
}

function useFxStore(t, seed = []) {
  const store = seed.map((doc, index) => ({ _id: `seed-${index}`, ...doc }));
  let seq = 0;
  t.mock.method(FxRate, 'find', (filter) => {
    const rows = store.filter(doc => matches(doc, filter)).map(doc => ({ ...doc }));
    const chain = { select: () => chain, sort: () => chain, lean: async () => rows };
    return chain;
  });
  t.mock.method(FxRate, 'findOneAndUpdate', async (filter, update) => {
    const existing = store.find(doc => matches(doc, filter));
    if (existing) {
      Object.assign(existing, update.$set);
      return { ...existing };
    }
    seq += 1;
    const doc = { _id: `fx-${seq}`, ...filter, ...(update.$setOnInsert || {}), ...update.$set };
    store.push(doc);
    return { ...doc };
  });
  return store;
}

module.exports = { useFxStore };
