// 通用表格组件（3.0 原型 table.tb 的唯一实现）。
// 新表格一律用它，不要再手写 <table> 样式；样式见 ./DataTable.css。
//
// 用法：
//   <DataTable
//     columns={[
//       { key: 'date', title: '日期', nowrap: true },
//       { key: 'price', title: '价格', align: 'right', render: row => fmt(row.price) },
//     ]}
//     rows={list}
//     rowKey="_id"
//     onRowClick={row => navigate(...)}
//     empty="暂无记录"
//     footer={<TablePager page={page} totalPages={n} onPageChange={setPage} />}
//   />
import { Fragment } from 'react';
import './DataTable.css';

/**
 * @typedef {Object} DataTableColumn
 * @property {string} key                      列标识；未提供 render 时按 row[key] 取值
 * @property {import('react').ReactNode} title 表头
 * @property {'left'|'right'|'center'} [align] 对齐，数值列用 right
 * @property {boolean} [nowrap]                单元格不换行
 * @property {string|number} [width]           列宽
 * @property {string} [className]              额外 td className
 * @property {(row:any, index:number) => import('react').ReactNode} [render]
 * @property {(row:any) => string|undefined} [cellTitle] 单元格悬停提示
 * @property {(row:any) => Object} [cellProps]  额外 td 属性（如 data-testid）
 * @property {string} [sortKey]                 提供则表头可点击排序，点击时回调 onSortChange(sortKey)
 */

const alignClass = { right: 'dt-r', center: 'dt-c' };

function cellClass(column) {
  return [alignClass[column.align], column.nowrap && 'dt-nowrap', column.className].filter(Boolean).join(' ') || undefined;
}

function resolveKey(rowKey, row, index) {
  if (typeof rowKey === 'function') return rowKey(row, index);
  if (rowKey && row?.[rowKey] != null) return row[rowKey];
  return index;
}

function Rows({ rows, columns, rowKey, onRowClick, rowTone, rowProps, renderExpanded, expandedProps, keyPrefix = '' }) {
  return rows.map((row, index) => {
    const key = `${keyPrefix}${resolveKey(rowKey, row, index)}`;
    const tone = rowTone?.(row);
    const className = [onRowClick && 'dt-rowlink', tone && `dt-tone-${tone}`].filter(Boolean).join(' ') || undefined;
    const expanded = renderExpanded?.(row);
    const clickProps = onRowClick ? {
      onClick: () => onRowClick(row),
      onKeyDown: (event) => { if (event.key === 'Enter') onRowClick(row); },
      tabIndex: 0,
    } : {};
    return (
      <Fragment key={key}>
        <tr className={className} {...rowProps?.(row)} {...clickProps}>
          {columns.map(column => (
            <td
              key={column.key}
              className={cellClass(column)}
              title={column.cellTitle?.(row)}
              {...column.cellProps?.(row)}
            >
              {column.render ? column.render(row, index) : (row?.[column.key] ?? '—')}
            </td>
          ))}
        </tr>
        {expanded ? (
          <tr className="dt-detail"><td colSpan={columns.length} {...expandedProps?.(row)}>{expanded}</td></tr>
        ) : null}
      </Fragment>
    );
  });
}

/**
 * @param {Object} props
 * @param {DataTableColumn[]} props.columns
 * @param {Array} [props.rows]                      数据行（与 sections 二选一）
 * @param {{key:string, label?:import('react').ReactNode, rows:Array}[]} [props.sections]
 *        分组：每组前插一行小标题（label 为空则不插），用于「已计入 / 未计入」这类分段列表
 * @param {string|((row:any, index:number)=>string|number)} [props.rowKey] 行 key：字段名或函数
 * @param {(row:any)=>void} [props.onRowClick]       提供则整行可点（含键盘 Enter）
 * @param {(row:any)=>('danger'|'warn'|'highlight'|null|undefined)} [props.rowTone] 行底色
 * @param {(row:any)=>Object} [props.rowProps]     额外 tr 属性（如 data-testid、style）
 * @param {(row:any)=>import('react').ReactNode} [props.renderExpanded] 返回内容则在该行下插入明细行
 * @param {(row:any)=>Object} [props.expandedProps] 明细行 td 的额外属性
 * @param {{key:string, order:'asc'|'desc'}} [props.sort] 当前排序（受控）；列以 sortKey 匹配
 * @param {(sortKey:string)=>void} [props.onSortChange] 点击可排序表头时回调
 * @param {import('react').ReactNode} [props.empty]  无数据时的空态行内容；传 null 则不渲染空态行
 * @param {import('react').ReactNode} [props.footer] 底栏（说明文字或 TablePager）
 * @param {'standalone'|'plain'} [props.variant]     standalone：自带白卡外框；plain：放进已有卡片/弹窗时用
 * @param {'default'|'compact'} [props.density]
 * @param {string|number} [props.maxHeight]          设置后表体可滚动、表头吸顶
 * @param {number} [props.minWidth]                  表格最小宽度（窄屏横向滚动）
 * @param {string} [props.label]                     表格 aria-label
 * @param {string} [props.className]                 额外 table className
 * @param {string} [props.testId]                    table 的 data-testid
 */
export function DataTable({
  columns,
  rows,
  sections,
  rowKey,
  onRowClick,
  rowTone,
  rowProps,
  renderExpanded,
  expandedProps,
  sort,
  onSortChange,
  empty = '暂无数据',
  footer,
  variant = 'standalone',
  density = 'default',
  maxHeight,
  minWidth,
  label,
  className,
  testId,
}) {
  const groups = sections || [{ key: '', rows: rows || [] }];
  const total = groups.reduce((sum, group) => sum + group.rows.length, 0);
  const rowOptions = { columns, rowKey, onRowClick, rowTone, rowProps, renderExpanded, expandedProps };
  const tableClass = ['dt', density === 'compact' && 'dt-compact', className].filter(Boolean).join(' ');

  const table = (
    <div
      className={`dt-scroll${maxHeight ? ' dt-sticky' : ''}`}
      style={maxHeight ? { maxHeight } : undefined}
    >
      <table className={tableClass} aria-label={label} data-testid={testId} style={minWidth ? { minWidth } : undefined}>
        <thead>
          <tr>
            {columns.map(column => {
              const sorted = column.sortKey && sort?.key === column.sortKey ? sort.order : null;
              return (
                <th
                  key={column.key}
                  className={alignClass[column.align]}
                  style={column.width ? { width: column.width } : undefined}
                  aria-sort={sorted ? (sorted === 'asc' ? 'ascending' : 'descending') : undefined}
                >
                  {column.sortKey && onSortChange ? (
                    <button type="button" className="dt-sort" onClick={() => onSortChange(column.sortKey)}>
                      {column.title}
                      <span aria-hidden="true">{sorted === 'asc' ? ' ↑' : sorted === 'desc' ? ' ↓' : ' ↕'}</span>
                    </button>
                  ) : column.title}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {total === 0 && empty !== null ? (
            <tr><td className="dt-empty" colSpan={columns.length}>{empty}</td></tr>
          ) : groups.map(group => (
            <Fragment key={group.key}>
              {group.label && group.rows.length > 0 ? (
                <tr className="dt-section"><td colSpan={columns.length}>{group.label}</td></tr>
              ) : null}
              <Rows rows={group.rows} keyPrefix={group.key} {...rowOptions} />
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );

  if (variant === 'plain') {
    return (
      <>
        {table}
        {footer ? <div className="dt-foot">{footer}</div> : null}
      </>
    );
  }
  return (
    <div className="dt-wrap">
      {table}
      {footer ? <div className="dt-foot">{footer}</div> : null}
    </div>
  );
}

/**
 * 表格底栏分页。文案固定为「上一页 / 第 X / Y 页 / 下一页」（e2e 脚本按此定位）。
 * @param {Object} props
 * @param {number} props.page
 * @param {number} props.totalPages
 * @param {(page:number)=>void} props.onPageChange
 * @param {import('react').ReactNode} [props.summary] 左侧说明，如「共 120 条」
 * @param {{prev?:string, next?:string, info?:string, summary?:string}} [props.testIds] 各元素的 data-testid
 */
export function TablePager({ page, totalPages, onPageChange, summary, testIds = {} }) {
  const pages = Math.max(1, totalPages || 1);
  return (
    <>
      {summary ? <span data-testid={testIds.summary}>{summary}</span> : null}
      <div className="dt-pager">
        <button type="button" data-testid={testIds.prev} onClick={() => onPageChange(page - 1)} disabled={page <= 1}>‹ 上一页</button>
        <span className="dt-pager-text" data-testid={testIds.info}>第 {page} / {pages} 页</span>
        <button type="button" data-testid={testIds.next} onClick={() => onPageChange(page + 1)} disabled={page >= pages}>下一页 ›</button>
      </div>
    </>
  );
}
