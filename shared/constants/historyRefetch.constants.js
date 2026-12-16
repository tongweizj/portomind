// 全历史重抓任务、分段与批次逐资产状态（#142 / #144）。
const JOB_STATUS = Object.freeze({
  QUEUED: 'QUEUED',
  RUNNING: 'RUNNING',
  SUCCEEDED: 'SUCCEEDED',
  PARTIAL: 'PARTIAL',
  FAILED: 'FAILED'
});

const SEGMENT_STATUS = Object.freeze({
  PENDING: 'PENDING',
  DONE: 'DONE',
  NO_DATA: 'NO_DATA',
  FAILED: 'FAILED'
});

const BATCH_ITEM_STATUS = Object.freeze({
  PENDING: 'pending',
  RUNNING: 'running',
  SUCCEEDED: 'succeeded',
  PARTIAL: 'partial',
  FAILED: 'failed',
  SKIPPED: 'skipped'
});

module.exports = { JOB_STATUS, SEGMENT_STATUS, BATCH_ITEM_STATUS };
