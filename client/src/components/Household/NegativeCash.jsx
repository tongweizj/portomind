// 现金为负的（账户, 币种）：照实计入家庭总资产，这里标明出处。常见原因是买入前的入金没有录入。
import { Link } from 'react-router';
import { ROUTES } from '../../constants/routes';
import { formatCurrencyAmount } from '../../utils/priceDisplay';
import { Banner } from '../ui';

export default function NegativeCash({ items }) {
  if (items.length === 0) return null;
  return (
    <Banner tone="warning" title="以下账户现金为负，已照实从家庭总资产中扣除">
      <ul className="list-disc pl-5">
        {items.map(item => (
          <li key={`${item.accountId}-${item.currency}`}>
            <Link to={ROUTES.BROKERAGE_ACCOUNT_DETAIL(item.accountId)} className="underline">{item.accountName}</Link>
            {' · '}{item.currency}：{formatCurrencyAmount(item.amount, item.currency)}
          </li>
        ))}
      </ul>
      <p className="mt-1">如果是买入前的入金或期初现金没有记录，请在对应账户新增「现金划入」补记。</p>
    </Banner>
  );
}
