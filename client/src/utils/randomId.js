/** 页面内生成的随机标识。自托管常以 http 局域网地址访问，此时浏览器不提供 crypto.randomUUID。 */
export function createRandomId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
