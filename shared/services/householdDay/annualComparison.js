// 年度资产比较（#245）：基于真实日终估值的年度编排服务。只读；不新增 cron、不落快照。
//
// 口径（与原型 docs/prototypes/v1.3-household-overview/annual-comparison.js 一致，金额改为服务端计算）：
//   - 期初 = 上一年最后一个「数据齐全日」，期末 = 所选年最后一个「数据齐全日」；本年尚未结束时截止最近已结束的家庭日（YTD），盘中日期绝不作为终点；
//   - 数据齐全日 = 至少一个覆盖账户（当日及之前有可用账本流水，或已生效的结单期初 statementDate 不晚于该日），
//     且覆盖账户都没有真正估值缺项（unit / account 级）。后开的账户在早期（含结单期初尚未生效的 BEFORE_OPENING）
//     不覆盖，不算估值缺项，不得让它污染此前日期的完整性；覆盖判定直接看原始账本，不靠 gap code 推断；
//   - 两端只把「共同覆盖」的账户计入期初、期末与差额（每户一次，含未分配账户）；年内新增 / 移出的账户单列金额，不进差额；
//   - 金额与差额全部沿用 householdDay 估值内核（build.js）在两端实际日期的逐户人民币日终估值，逐户两位小数可复算；
//   - 缺价不猜：任何一端没有数据齐全日、或两端没有共同账户时给出明确的不可比较原因，绝不按 0 计算。
//
// 扫描成本：组合与账本只读一次，候选日从锚点（年末 / 最近已结束日）倒序逐日复算，取第一个数据齐全日即停；
// 早于第一笔账本证据的日期不可能齐全，不再下扫；同一次请求内的行情 / 日历查询按 (symbol, 业务日) / (币种, 日期) 复用（quotes.js options.cache）。
// 注：账户硬删除会连同流水一起消失，无法由现存账本重建，本版不提供历史快照 / 墓碑（#245 明确范围）。

const { householdTimeZone, marketDate, shiftDate } = require('../../utils/marketTime');
const { familyDayOf, isWithinReading, resolveHouseholdDay } = require('./day');
const { loadHouseholdWorld, buildHouseholdDay } = require('./build');
const { isActive } = require('../transaction/accountOpening');

const round2 = value => Number(value.toFixed(2));

function yearError(code, message) {
  return Object.assign(new Error(message), { status: 400, code });
}

/** 全部账户里最早的覆盖日（流水归日与结单期初日的最小值）；没有任何证据时为 null。 */
function earliestCoveredDate(ledgers, timeZone) {
  let earliest = null;
  for (const { account, transactions } of ledgers) {
    const dates = transactions.map(tx => familyDayOf(tx, timeZone));
    if (isActive(account?.opening)) dates.push(account.opening.statementDate);
    for (const date of dates) {
      if (date && (!earliest || date < earliest)) earliest = date;
    }
  }
  return earliest;
}

/**
 * 账户在某日是否有覆盖依据：当日及之前存在可用流水，或生效中的结单期初已适用
 * （statementDate 早于该日，或等于该日且该日已结束——候选日均为已结束日）。
 * 不依赖 readAccountDay 的 gap code：BEFORE_OPENING 与 NO_LEDGER_EVIDENCE 都表示尚未覆盖。
 */
function accountCoveredOnDay({ account, transactions }, day) {
  if (transactions.some(tx => isWithinReading(tx, day))) return true;
  const opening = account?.opening;
  if (!isActive(opening)) return false;
  return opening.statementDate < day.date || (opening.statementDate === day.date && day.finished);
}

/**
 * 从某个候选日的完整响应里提取「覆盖账户及其人民币日终估值」，并判断该日是否数据齐全。
 * @param {Object} built buildHouseholdDay 的结果（含 date / finished / timeZone）
 * @param {Array} ledgers 原始账本（loadHouseholdWorld().ledgers），用于判定账户当日是否覆盖
 * @returns {{ complete: boolean, covered: Array<{accountId,accountName,broker,portfolioId,cnyValue}> }}
 *   没有任何覆盖账户时返回 { complete: false, covered: [] }（不可能齐全）。
 */
function coveredAccountsOfDay(built, ledgers) {
  const coveredIds = new Set(ledgers
    .filter(ledger => accountCoveredOnDay(ledger, built))
    .map(({ account }) => String(account._id)));
  const covered = built.accounts.filter(reading => coveredIds.has(reading.accountId));
  if (!covered.length) return { complete: false, covered: [] };
  const values = new Map(built.valuation.accounts.map(row => [row.accountId, row]));
  const rows = covered.map(reading => {
    const value = values.get(reading.accountId);
    return {
      accountId: reading.accountId,
      accountName: reading.accountName,
      broker: reading.broker,
      portfolioId: reading.portfolioId,
      cnyValue: value.cnyValue
    };
  });
  // 覆盖账户里任何一个整户估值不完整（cnyValue 为 null），该日就不齐全
  return { complete: rows.every(row => row.cnyValue !== null), covered: rows };
}

/**
 * 从 anchor（含）倒序扫到 floor（含），取第一个数据齐全日。householdWorld / quoteCache 跨候选日复用。
 * @returns {Promise<{date, covered: Array}> | null}
 */
async function findCompleteDay({ anchor, floor, householdWorld, now, quoteCache, historyStart, historyEnd }) {
  for (let date = anchor; date >= floor; date = shiftDate(date, -1)) {
    const built = await buildHouseholdDay(resolveHouseholdDay(date, { now }), {
      ...householdWorld, now, cache: quoteCache, historyStart, historyEnd
    });
    const { complete, covered } = coveredAccountsOfDay(built, householdWorld.ledgers);
    if (complete) return { date, covered };
  }
  return null;
}

const byName = (a, b) => `${a.accountName}:${a.accountId}`.localeCompare(`${b.accountName}:${b.accountId}`, 'zh-Hans');

/**
 * 两端比较（纯函数，便于直接测试不可比较与移出账户等真实数据无法构造的分支）。
 * start / end：{ date, covered: [{accountId, accountName, broker, portfolioId, cnyValue}] }。
 */
function compareAnnualDays(start, end) {
  const startById = new Map(start.covered.map(row => [row.accountId, row]));
  const endById = new Map(end.covered.map(row => [row.accountId, row]));
  const addedAccounts = [...endById.values()].filter(row => !startById.has(row.accountId))
    .map(({ cnyValue, ...rest }) => ({ ...rest, endCny: cnyValue })).sort(byName);
  const removedAccounts = [...startById.values()].filter(row => !endById.has(row.accountId))
    .map(({ cnyValue, ...rest }) => ({ ...rest, startCny: cnyValue })).sort(byName);
  const common = [...startById.keys()].filter(id => endById.has(id)).sort();

  if (!common.length) {
    return notComparable('NO_COMPARABLE_ACCOUNTS', { startDate: start.date, endDate: end.date, addedAccounts, removedAccounts });
  }

  const accounts = common.map((id) => {
    const { cnyValue: startCny, ...rest } = startById.get(id);
    const { cnyValue: endCny } = endById.get(id);
    return { ...rest, startCny, endCny, deltaCny: round2(endCny - startCny) };
  }).sort(byName);
  // 合计按逐户两位小数金额求和（与页面逐户复算一致），差额 = 期末 − 期初
  const startTotalCny = round2(accounts.reduce((sum, row) => sum + row.startCny, 0));
  const endTotalCny = round2(accounts.reduce((sum, row) => sum + row.endCny, 0));
  return {
    comparable: true,
    reason: null,
    startDate: start.date,
    endDate: end.date,
    startTotalCny,
    endTotalCny,
    deltaCny: round2(endTotalCny - startTotalCny),
    accounts,
    addedAccounts,
    removedAccounts
  };
}

/**
 * 年度资产比较（#245）。
 * @param {number} year 所选年份（整数；未来年份抛 400，见 yearError）
 * @param {Object} [options]
 * @param {Date} [options.now] 测试可注入的当前时刻
 * @returns {Promise<{year, isYtd, comparable, reason, startDate, endDate,
 *   startTotalCny, endTotalCny, deltaCny, accounts, addedAccounts, removedAccounts}>}
 *   reason：null | NO_START_VALUATION | NO_END_VALUATION | NO_COMPARABLE_ACCOUNTS
 */
async function getAnnualComparison(year, { now = new Date() } = {}) {
  if (!Number.isInteger(year) || year < 1000 || year > 9999) {
    throw yearError('INVALID_YEAR', '年份无效，须为 1000–9999 的整数（year=YYYY）');
  }
  const timeZone = householdTimeZone();
  const today = marketDate(now, timeZone);
  const currentYear = Number(today.slice(0, 4));
  if (year > currentYear) {
    throw yearError('FUTURE_YEAR', `年份不能晚于当前年份（${timeZone} 时区 ${currentYear} 年）`);
  }
  const isYtd = year === currentYear;

  const householdWorld = await loadHouseholdWorld();
  const firstCovered = earliestCoveredDate(householdWorld.ledgers, timeZone);
  if (!firstCovered) {
    // 没有任何账本证据：两端都不可能有数据齐全日
    return { year, isYtd, ...notComparable('NO_START_VALUATION') };
  }
  const quoteCache = new Map();
  // 目标年的锚点：完整历史年从 12-31 起；本年（YTD）截止最近已结束的家庭日，盘中日期绝不作为终点
  const anchorOf = targetYear => (targetYear === currentYear ? shiftDate(today, -1) : `${targetYear}-12-31`);
  const floorOf = targetYear => (firstCovered > `${targetYear}-01-01` ? firstCovered : `${targetYear}-01-01`);
  const historyStart = floorOf(year - 1);
  const historyEnd = anchorOf(year);
  const find = targetYear => findCompleteDay({
    anchor: anchorOf(targetYear),
    floor: floorOf(targetYear),
    householdWorld,
    now,
    quoteCache,
    historyStart,
    historyEnd
  });

  const startDay = await find(year - 1);
  if (!startDay) return { year, isYtd, ...notComparable('NO_START_VALUATION') };
  const endDay = await find(year);
  if (!endDay) {
    return { year, isYtd, ...notComparable('NO_END_VALUATION'), startDate: startDay.date };
  }
  return { year, isYtd, ...compareAnnualDays(startDay, endDay) };
}

const notComparable = (reason, { startDate = null, endDate = null, addedAccounts = [], removedAccounts = [] } = {}) => ({
  comparable: false,
  reason,
  startDate,
  endDate,
  startTotalCny: null,
  endTotalCny: null,
  deltaCny: null,
  accounts: [],
  addedAccounts,
  removedAccounts
});

module.exports = { getAnnualComparison, compareAnnualDays };
