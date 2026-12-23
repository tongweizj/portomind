// 顶栏面包屑的唯一生成处（对齐 3.0 原型的 finish(fn, title, parents)）：
// 页面里不再放大标题，当前页名称与上级路径都从这里按 pathname 推出。
// entityLabel 由页面经 useBreadcrumbLabel 上报（组合名、标的名），未上报时用占位文案。
import { ROUTES } from './routes';

const HOME = [ROUTES.DASHBOARD, 'Dashboard'];
const FAMILY_CHANNEL = [ROUTES.FAMILY_OVERVIEW, '家庭投资'];
const PORTFOLIO_LIST = [ROUTES.PORTFOLIO_LIST, '组合列表'];
const ACCOUNT_LIST = [ROUTES.BROKERAGE_ACCOUNT_LIST, '券商账户'];
const PRICES_CHANNEL = [ROUTES.PRICES, '行情数据'];
const PRICES_TODAY = [ROUTES.PRICES, '今日行情'];
const INSTRUMENT_LIST = [ROUTES.ASSET_LIST, '标的列表'];

const TX_PAGE_TITLES = { new: '添加交易', edit: '编辑交易', import: '导入流水' };
const ACCOUNT_TX_TITLES = { new: '新增流水', edit: '编辑流水', import: '导入流水' };

/**
 * @param {string} pathname
 * @param {string|null} entityLabel
 * @returns {{ title: string, parents: Array<[string, string]> } | null}
 */
export function resolveBreadcrumb(pathname, entityLabel) {
  const parts = pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const [section, second, third, fourth] = parts;
  const crumb = (title, parents = []) => ({ title, parents });

  if (!section) return crumb('Dashboard');

  if (section === 'family') return crumb(second === 'calendar' ? '家庭资产日历' : '家庭总览', [FAMILY_CHANNEL]);

  if (section === 'alerts') return crumb('提醒规则', [HOME]);

  if (section === 'account') {
    return second === 'users'
      ? crumb('系统设置', [[ROUTES.ACCOUNT, '账户设置']])
      : crumb('账户设置');
  }

  if (section === 'logs') return crumb('运维中心');

  if (section === 'portfolios') {
    if (!second) return crumb('组合列表', [FAMILY_CHANNEL]);
    if (second === 'transactions') return crumb('全部交易', [FAMILY_CHANNEL]);
    if (second === 'new') return crumb('新建组合', [FAMILY_CHANNEL, PORTFOLIO_LIST]);
    if (second === 'view') return crumb(entityLabel || '组合详情', [FAMILY_CHANNEL, PORTFOLIO_LIST]);
    if (second === 'edit') {
      return crumb('编辑组合', [
        FAMILY_CHANNEL, PORTFOLIO_LIST, [ROUTES.PORTFOLIO_TAB(third), entityLabel || '组合详情'],
      ]);
    }
    // /portfolios/:id/transactions/{new,edit/:txId,import}
    if (third === 'transactions' && TX_PAGE_TITLES[fourth]) {
      return crumb(TX_PAGE_TITLES[fourth], [
        FAMILY_CHANNEL, PORTFOLIO_LIST, [ROUTES.PORTFOLIO_TAB(second, 'transactions'), entityLabel || '组合详情'],
      ]);
    }
    return crumb('组合列表', [FAMILY_CHANNEL]);
  }

  if (section === 'brokerage-accounts') {
    if (!second) return crumb('券商账户', [FAMILY_CHANNEL]);
    if (second === 'new') return crumb('新建券商账户', [FAMILY_CHANNEL, ACCOUNT_LIST]);
    const title = { edit: '编辑券商账户', transactions: ACCOUNT_TX_TITLES[fourth] || '流水', transfers: '证券划转' }[third];
    if (title) {
      return crumb(title, [
        FAMILY_CHANNEL, ACCOUNT_LIST, [ROUTES.BROKERAGE_ACCOUNT_DETAIL(second), entityLabel || '账户详情'],
      ]);
    }
    return crumb(entityLabel || '账户详情', [FAMILY_CHANNEL, ACCOUNT_LIST]);
  }

  if (section === 'prices') {
    if (second === 'calendar') return crumb('交易日历', [PRICES_CHANNEL]);
    if (second && third === 'history') return crumb(`价格历史 · ${second}`, [PRICES_CHANNEL, PRICES_TODAY]);
    return crumb('今日行情', [PRICES_CHANNEL]);
  }

  if (section === 'instruments') {
    if (!second) return crumb('标的列表', [PRICES_CHANNEL]);
    if (second === 'new') return crumb('添加标的', [PRICES_CHANNEL, INSTRUMENT_LIST]);
    if (second === 'edit') return crumb('编辑标的', [PRICES_CHANNEL, INSTRUMENT_LIST]);
    return crumb(entityLabel || '标的详情', [PRICES_CHANNEL, INSTRUMENT_LIST]);
  }

  return null;
}
