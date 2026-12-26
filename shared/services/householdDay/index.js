// 家庭资产日历的按日查询（#233，Spec #232）：一次返回所选家庭日的日界、当前组合分组与逐户账本读数。
// 只读；估值（#234）与账本读数同一次生成，估值缺项带影响范围与核对入口（#235，见 gaps.js）。
// 年度比较（#245）复用同一构建内核（build.js），入口在 annualComparison.js。

const { resolveHouseholdDay } = require('./day');
const { loadHouseholdWorld, buildHouseholdDay } = require('./build');
const { getAnnualComparison } = require('./annualComparison');

async function getHouseholdDay(date, { now = new Date() } = {}) {
  const day = resolveHouseholdDay(date, { now });
  const world = await loadHouseholdWorld();
  return buildHouseholdDay(day, { ...world, now });
}

module.exports = { getHouseholdDay, getAnnualComparison };
