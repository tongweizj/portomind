// src/services/importInstrumentChannel.js
// #111（Spec #109）：导入页与「去添加」打开的标的添加页之间的跨标签页通知。
// 添加页保存成功后广播 { run, key, symbol, market, currency }；导入页只接收本页 run 的消息，
// 把对应组标为「已保存 · 待重新预览」。只传展示信息：是否匹配仍以重新预览时服务端的判定为准。
// 首选 BroadcastChannel（同源、不依赖 window.opener）；不支持时退回 localStorage 的 storage 事件。

const CHANNEL_NAME = 'portomind:import-instrument';
const STORAGE_KEY = 'portomind:import-instrument-saved';
const MESSAGE_TYPE = 'instrument-saved';

function parse(data) {
  return data && data.type === MESSAGE_TYPE && data.run && data.key ? data : null;
}

/** 生成本导入页实例的标识，用于区分同时打开的多个导入页。 */
export function createImportRunId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** 添加页保存成功后调用。 */
export function notifyInstrumentSaved({ run, key, symbol, market, currency }) {
  const message = { type: MESSAGE_TYPE, run, key, symbol, market, currency };
  if (typeof BroadcastChannel !== 'undefined') {
    const channel = new BroadcastChannel(CHANNEL_NAME);
    channel.postMessage(message);
    channel.close();
    return;
  }
  try {
    // 写入即触发其它标签页的 storage 事件；随即移除，不留存任何数据
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...message, at: Date.now() }));
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // 存储不可用：导入页收不到通知，重新预览时仍以服务端为准
  }
}

/**
 * 导入页订阅本 run 的保存通知。
 * @returns {() => void} 取消订阅
 */
export function subscribeInstrumentSaved(run, onSaved) {
  const handle = (data) => {
    const message = parse(data);
    if (message && message.run === run) onSaved(message);
  };
  if (typeof BroadcastChannel !== 'undefined') {
    const channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = event => handle(event.data);
    return () => channel.close();
  }
  const onStorage = (event) => {
    if (event.key !== STORAGE_KEY || !event.newValue) return;
    try { handle(JSON.parse(event.newValue)); } catch { /* 忽略无法解析的值 */ }
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
}
