"use strict";
// 子进程版 Worker：第 CRASH_ON_WRITE 次写价完成后立即 SIGKILL，模拟登记检查点前中断。
const mongoose = require('mongoose');
const { saveHistory } = require('@portomind/shared/services/priceStorage.service');
const { runNextHistoryRefetch } = require('@portomind/shared/tasks/assetHistoryRefetch');

(async () => {
  await mongoose.connect(process.env.CRASH_MONGO_URI);
  let writes = 0;
  await runNextHistoryRefetch({
    now: () => new Date(process.env.CRASH_NOW),
    fetchHistory: async (asset, from, to) => {
      const records = [];
      for (let t = Date.parse(`${from.toISOString().slice(0, 10)}T12:00:00Z`); t <= to.getTime(); t += 86400000) {
        if (new Date(t).getUTCDay() === 1) {
          records.push({ symbol: asset.symbol, market: asset.market, currency: asset.currency, price: 10, timestamp: new Date(t) });
        }
      }
      return records;
    },
    saveHistory: async (...args) => {
      const summary = await saveHistory(...args);
      writes += 1;
      if (writes === Number(process.env.CRASH_ON_WRITE)) process.kill(process.pid, 'SIGKILL');
      return summary;
    }
  });
  await mongoose.disconnect();
})();
