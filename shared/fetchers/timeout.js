// 行情请求超时保护：所有外部调用必须受 MARKET_DATA_TIMEOUT_MS 限制。
// 本文件是全仓唯一实现（server 与 cron-worker 共用），不存在需要同步的第二份拷贝。

const { MARKET_DATA_ERROR, MarketDataError, classifyMarketDataError } = require('./errors');
const { acquireProvider } = require('./providerGate');

const configuredTimeout = Number(process.env.MARKET_DATA_TIMEOUT_MS);
const MARKET_DATA_TIMEOUT_MS = Number.isFinite(configuredTimeout) && configuredTimeout > 0
  ? configuredTimeout
  : 10000;

async function withMarketDataTimeout(provider, operation, timeoutMs = MARKET_DATA_TIMEOUT_MS) {
  // 限速等待与熔断判断在计时开始之前。
  const settle = await acquireProvider(provider);
  let timer;
  let failure;
  try {
    return await Promise.race([
      operation(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new MarketDataError(
          MARKET_DATA_ERROR.TIMEOUT,
          provider,
          `${provider} request timed out after ${timeoutMs}ms`
        )), timeoutMs);
      })
    ]);
  } catch (error) {
    failure = classifyMarketDataError(error, provider);
    throw failure;
  } finally {
    clearTimeout(timer);
    settle(failure);
  }
}

module.exports = { MARKET_DATA_TIMEOUT_MS, withMarketDataTimeout };
