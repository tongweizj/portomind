// src/constants/design-tokens.js
// 设计 token：对齐 docs/prototypes/3.0/portomind-prototype.html 的 `:root`（3.0 视觉）。
// 同一组值在 src/index.css 的 `:root` / `@theme` 里有 CSS 变量版本，改一处须改另一处。

export const colors = {
  // 背景 / 卡片
  bgPage: '#F5F5F7',
  bgCard: '#FFFFFF',
  sidebarBg: '#E4E4E4',
  navActive: '#D4D4D4',   // 侧栏激活项底色
  controlBg: '#E8E8E9',   // 顶栏搜索框、分段控件底色
  hoverBg: '#EFEFF1',
  rowLine: '#F1F1F3',     // 表格行分隔
  theadBg: '#F8F8FA',     // 表头底色

  // 边框 / 分隔
  border: '#E4E4E7',
  borderStrong: '#D4D4D7',

  // 文本
  textPrimary: '#1D1D1F',
  textSecondary: '#464649',
  textMuted: '#636366',
  textInverse: '#FFFFFF',

  // 主色（控件蓝）
  brand: '#0A6CE0',
  brandHover: '#085BBF',
  brandSurface: '#E4EDFC', // 浅蓝背景（激活态、tag）
  brandSurfaceHover: '#D8E6FC',

  // 品牌字标深墨色（仅 BrandLogo 使用）
  brandInk: '#1A1F36',

  // 状态色
  up: '#DF1B41', // A 股 涨红
  down: '#0E9F6E', // A 股 跌绿
  warn: '#F5A524',
  warnText: '#B26A00',
  warnBg: '#FEF6E7',
  danger: '#E0254B',

  // 系统健康状态色（TASK-056 / FS C-04）：**仅用于 cron 看板**
  // 语义：绿=好、红=坏，与上面行情 up/down（A 股红涨绿跌）**相反**，禁止互相复用。
  statusOk: '#166534',   // 正常 / 达标 / 数据齐全
  statusWarn: '#854D0E', // 部分完成 / 需关注
  statusBad: '#B91C1C',  // 失败 / 缺数据
  statusIdle: '#475569', // 未运行 / 跳过 / 无数据（灰）

  // 资产类型色（对齐设计稿）
  stock: '#0284C7', // 股票蓝
  etfOnshore: '#0E9F6E', // ETF-场内绿
};

// 图表分类色：8 色按顺序循环（蓝、灰、绿、紫、青、粉、橙、石板）。
// 系列较多时用 chartColor(index) 取色，不要在组件里另写色板。
export const chartPalette = [
  '#3378F6', '#8E8E93', '#34A86B', '#9A5CE0',
  '#22A2B6', '#ED4C6B', '#EA9638', '#58749E',
];
export const chartColor = (index) => chartPalette[index % chartPalette.length];

export const shadows = {
  // 卡片 / 面板统一阴影
  panel: '0 2px 4px rgba(29,29,31,.025), 0 8px 18px rgba(29,29,31,.04)',
  // 下拉菜单 / 浮层
  popover: '0 12px 32px rgba(10,37,64,.14)',
};

export const radii = {
  sm: '6px',
  md: '9px',
  lg: '14px',
  pill: '999px',
};

export const fontStack = {
  sans: '"Inter", "Microsoft YaHei", "DengXian", "Noto Sans SC", system-ui, sans-serif',
  numeric: '"Inter", "Noto Sans SC", system-ui, sans-serif',
};

export const layout = {
  sidebarWidth: 216,
  topbarHeight: 66,
  contentPaddingX: 34,
  contentPaddingY: 24,
  contentMaxWidth: 1600,
};

// 卡片外观：白底 + 细边 + 大圆角 + 面板阴影。新卡片直接展开此对象。
export const cardStyle = {
  backgroundColor: colors.bgCard,
  border: `1px solid ${colors.border}`,
  borderRadius: radii.lg,
  boxShadow: shadows.panel,
};
