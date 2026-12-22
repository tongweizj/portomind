// TASK-094：流水导入协议层（模板下载 / 预览 / 确认 / 暂存划转）。账户接口见 sourceAccount.controller.js。
// 只做入参形状校验与响应包装；解析、匹配、整批写入全部在 shared/services/transactionImport。

const transactionImport = require('@portomind/shared/services/transactionImport');
const { success, failure } = require('../utils/apiResponse');

// 业务错误（带 status + code）在此直接响应，以便透出 details（如 PREVIEW_STALE 的原因、拆批提示）。
function respondError(req, res, next, error) {
  if (error.name === 'ValidationError' || error.name === 'CastError') error.status = 400;
  if (Number.isInteger(error.status) && error.status < 500 && typeof error.code === 'string') {
    return failure(req, res, error.status, error.message, error.details, { code: error.code });
  }
  return next(error);
}

exports.downloadTemplate = (req, res) => {
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="portomind-transactions-template.csv"');
  res.status(200).send(transactionImport.buildTemplate());
};

exports.getFormat = (req, res) => success(res, transactionImport.describeStandardFormat());

// TASK-119：目标账户只由路由给出（POST /api/source-accounts/:id/import/*）
exports.preview = async (req, res, next) => {
  try {
    return success(res, await transactionImport.previewImport(req.params.id, req.body));
  } catch (error) {
    return respondError(req, res, next, error);
  }
};

exports.commit = async (req, res, next) => {
  try {
    return success(res, await transactionImport.commitImport(req.params.id, req.body), { status: 201 });
  } catch (error) {
    return respondError(req, res, next, error);
  }
};

// #169：下载待处理流水 CSV。入参与预览相同，服务端重算预览后导出全部错误 / 待核对行。
exports.downloadPendingCsv = async (req, res, next) => {
  try {
    const { csv, count } = await transactionImport.downloadPendingCsv(req.params.id, req.body);
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="portomind-pending-transactions.csv"');
    res.set('X-Pending-Row-Count', String(count));
    return res.status(200).send(csv);
  } catch (error) {
    return respondError(req, res, next, error);
  }
};

// #194：从持久化批次下载待处理 CSV（原文件取自批次，不必重新上传）
exports.downloadSessionPendingCsv = async (req, res, next) => {
  try {
    const { csv, count } = await transactionImport.downloadSessionPendingCsv(req.params.id, req.params.sid);
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="portomind-pending-transactions.csv"');
    res.set('X-Pending-Row-Count', String(count));
    return res.status(200).send(csv);
  } catch (error) {
    return respondError(req, res, next, error);
  }
};

// #184：已核实券商代码映射的查询 / 保存（含核实依据）/ 删除
const mappingHandler = run => async (req, res, next) => {
  try {
    const result = await run(req);
    return success(res, result, req.method === 'PUT' ? { status: 200 } : undefined);
  } catch (error) {
    return respondError(req, res, next, error);
  }
};
exports.listSymbolMappings = mappingHandler(req => transactionImport.listSymbolMappings(req.params.id, { format: req.query.format }));
exports.saveSymbolMapping = mappingHandler(req => transactionImport.saveSymbolMapping(req.params.id, req.body || {}));
exports.removeSymbolMapping = mappingHandler(req => transactionImport.removeSymbolMapping(req.params.id, req.params.mappingId));

// TASK-183：可续办的导入批次。原文件只上传一次；重开、续办、确认进度都按批次号。
const sessionHandler = (name, status = 200) => async (req, res, next) => {
  try {
    const args = { createSession: [req.body], listSessions: [], getSession: [req.params.sid], saveDecisions: [req.params.sid, req.body],
      commitSession: [req.params.sid, req.body], closeSession: [req.params.sid] }[name];
    return success(res, await transactionImport[name](req.params.id, ...args), { status });
  } catch (error) {
    return respondError(req, res, next, error);
  }
};
exports.createSession = sessionHandler('createSession', 201);
exports.listSessions = sessionHandler('listSessions');
exports.getSession = sessionHandler('getSession');
exports.saveSessionDecisions = sessionHandler('saveDecisions');
exports.commitSession = sessionHandler('commitSession', 201);
exports.closeSession = sessionHandler('closeSession');

// TASK-099：暂存待核对的证券划转一端（先到的一端），以及放弃暂存。
exports.listStagedTransfers = async (req, res, next) => {
  try {
    return success(res, await transactionImport.listStagedTransfers({ sourceAccountId: req.query.sourceAccountId }));
  } catch (error) {
    return respondError(req, res, next, error);
  }
};

exports.discardStagedTransfer = async (req, res, next) => {
  try {
    return success(res, await transactionImport.discardStagedTransfer(req.params.id));
  } catch (error) {
    return respondError(req, res, next, error);
  }
};
