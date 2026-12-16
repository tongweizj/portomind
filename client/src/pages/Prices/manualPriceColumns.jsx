// 历史价格表的来源、更正审计与更正入口列（#141）。
import { Button } from '../../components/ui';
import { priceSourceLabel } from './priceSource';
import PriceAuditCell from './PriceAuditCell';

/** onCorrect 仅管理员传入。 */
export function manualPriceColumns({ onCorrect } = {}) {
  const columns = [
    { key: 'source', title: '来源', nowrap: true, render: row => priceSourceLabel(row.source) },
    { key: 'audit', title: '手工记录', render: row => <PriceAuditCell row={row} /> }
  ];
  if (onCorrect) {
    columns.push({
      key: 'correct', title: '操作', nowrap: true,
      render: row => (row.source === 'MANUAL'
        ? <Button variant="link" data-testid={`price-correct-${row.date}`} onClick={() => onCorrect(row)}>更正</Button>
        : null)
    });
  }
  return columns;
}
