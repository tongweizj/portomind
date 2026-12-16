// server/controllers/tradingCalendar.controller.js
// 交易日历：只做协议层（入参交给共享服务校验、响应包装）。
const tradingCalendar = require('@portomind/shared/services/tradingCalendar.service');
const { success, failure } = require('../utils/apiResponse');

exports.getTradingCalendar = async (req, res, next) => {
  try {
    return success(res, await tradingCalendar.getTradingCalendar({ year: req.query.year, month: req.query.month }));
  } catch (err) {
    if (err instanceof tradingCalendar.TradingCalendarQueryError) return failure(req, res, 400, err.message);
    return next(err);
  }
};
