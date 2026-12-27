// 操作建议 · 检查记录协议层（#262）：入参分页、{ success, data } 包装与错误归一，业务口径在 shared。
const checkRecords = require('@portomind/shared/services/portfolio/checkRecords');
const handle = require('../utils/handleServiceError');
const { success, pagination, parsePagination } = require('../utils/apiResponse');

exports.summary = handle(async (req, res) => success(res, await checkRecords.getOperationAdviceSummary(req.params.pid)));

exports.list = handle(async (req, res) => {
  const { page, pageSize } = parsePagination(req.query);
  const result = await checkRecords.listCheckRecords(req.params.pid, { page, pageSize });
  return success(res, result.data, { pagination: pagination(page, pageSize, result.total) });
});

exports.createManual = handle(async (req, res) =>
  success(res, await checkRecords.runManualCheck(req.params.pid), { status: 201 }));

exports.get = handle(async (req, res) =>
  success(res, await checkRecords.getCheckRecord(req.params.pid, req.params.recordId)));
