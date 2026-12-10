// 券商账户的展示口径（TASK-117）：掩码标识、券商名与待补字段文案的唯一实现。
import { SOURCE_BROKER_LABELS } from '../constants/enums';

const MISSING_FIELD_LABELS = { broker: '券商', accountNumber: '账户标识', alias: '账户名称' };

export const maskedAccountNumber = account => (account.accountKeyLast4 ? `•••• ${account.accountKeyLast4}` : '—');

export const brokerLabel = account => SOURCE_BROKER_LABELS[account.broker] || account.broker || '—';

export const isProfilePending = account => account.profileStatus === 'pending';

export const missingFieldsText = account => account.missingFields.map(field => MISSING_FIELD_LABELS[field] || field).join('、');

/** 归属组合：未分配与「归属的组合已不存在」分开显示 */
export const portfolioText = account => (account.portfolioId ? account.portfolioName || '组合已不存在' : '未分配');
