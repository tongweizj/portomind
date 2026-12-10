// #116 存量核验测试用的合成账本（全部为虚构数据，不含真实账户与金额）。

const oid = (prefix, n) => `${prefix}${String(n).padStart(24 - prefix.length, '0')}`;
const P = n => oid('a', n); // 组合
const A = n => oid('b', n); // 来源账户
const T = n => oid('c', n); // 流水
const B = n => oid('d', n); // 导入批次
const L = n => oid('e', n); // 暂存划转端

const portfolio = (n, extra = {}) => ({ _id: P(n), name: `合成组合 ${n}`, currency: 'CAD', accountType: 'other', archived: false, ...extra });
const account = (n, extra = {}) => ({
  _id: A(n),
  broker: 'questrade',
  accountKeyHash: String(n).padStart(64, '0'),
  accountKeyLast4: String(9000 + n),
  alias: `合成账户 ${n}`,
  portfolioIds: [],
  ...extra
});
const tx = (n, portfolioN, accountN, extra = {}) => ({
  _id: T(n),
  ...(portfolioN ? { portfolioId: P(portfolioN) } : {}),
  ...(accountN ? { sourceAccountId: A(accountN) } : {}),
  action: 'buy',
  symbol: 'SYN.TO',
  currency: 'CAD',
  quantity: 1,
  price: 1,
  date: new Date(Date.UTC(2025, 0, n)),
  ...extra
});

const world = (parts = {}) => ({ portfolios: [], sourceAccounts: [], transactions: [], importBatches: [], transferLegs: [], ...parts });

const COLLECTIONS = {
  portfolios: 'portfolios',
  sourceaccounts: 'sourceAccounts',
  transactions: 'transactions',
  importbatches: 'importBatches',
  transferlegs: 'transferLegs'
};

/** 与原生驱动同形的只读替身：只有 listCollections / find().sort().toArray() / countDocuments()，没有任何写方法。 */
function fakeDb(data, { absent = [], onFind = () => {}, countOffset = 0 } = {}) {
  const rows = name => data[COLLECTIONS[name]] || [];
  return {
    databaseName: 'synthetic_audit',
    listCollections: () => ({
      toArray: async () => Object.keys(COLLECTIONS).filter(name => !absent.includes(name)).map(name => ({ name }))
    }),
    collection: name => ({
      find: () => ({ sort: () => ({ toArray: async () => { onFind(name); return [...rows(name)]; } }) }),
      countDocuments: async () => rows(name).filter(row => row.status !== 'pending').length + countOffset
    })
  };
}

module.exports = { P, A, T, B, L, portfolio, account, tx, world, fakeDb };
