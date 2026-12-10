// 网关地址会直接用于携带凭据的 API 请求；保留本地服务常用的 HTTP。
export function normalizeGatewayUrl(value: string): string | null {
  const text = value.trim();
  if (!/^https?:\/\//i.test(text) || /[?#\\\s]/.test(text)) return null;
  try {
    const url = new URL(text);
    if (url.username || url.password) return null;
    return url.href.replace(/\/+$/, "");
  } catch {
    return null;
  }
}
