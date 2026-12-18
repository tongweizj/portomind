// 遮蔽账号与受益人姓名（待处理 CSV 导出与来源标识共用，保证两处看到的是同一份遮蔽后的文本）。

function maskAccount(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  return `****${text.replace(/\s+/g, '').slice(-4)}`;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 受益人 / 收款人标签后的姓名（到逗号、分号、换行或结尾）
const NAME_LABEL = /\b(beneficiary|payee|recipient)\b(\s*[:：=]?\s*)[^,;\n\r]+|(受益人|收款人)(\s*[:：=]?\s*)[^,;，；\n\r]+/gi;

function scrub(text, accountNumbers) {
  let out = String(text ?? '');
  for (const number of accountNumbers) {
    if (number) out = out.replace(new RegExp(escapeRegExp(number), 'g'), maskAccount(number));
  }
  return out.replace(NAME_LABEL, (match, label, sep, cnLabel, cnSep) => `${label || cnLabel}${sep ?? cnSep ?? ''}***`);
}

module.exports = { maskAccount, scrub };
