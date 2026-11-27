// 协作方通道客户端：封装幂等发送与回查，网络错误以结构化异常上抛。
export class VendorError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export function createVendorClient(baseUrl, { fetchImpl = fetch } = {}) {
  async function request(method, path, { key, body, headers } = {}) {
    const head = { 'content-type': 'application/json', ...(headers ?? {}) };
    if (key) head['Idempotency-Key'] = key;
    let response;
    try {
      response = await fetchImpl(new URL(path, baseUrl).href, {
        method,
        headers: head,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      // 连接丢失不等于指令失败：调用方须用同一 key 回查。
      throw new VendorError(`vendor_unreachable:${error.message}`, 503);
    }
    const value = await response.json().catch(() => ({}));
    if (response.status === 404) throw new VendorError('vendor_unknown_command', 404);
    if (response.status === 409) throw new VendorError('vendor_key_payload_conflict', 409);
    if (response.status >= 400) throw new VendorError(value.error ?? 'vendor_error', response.status);
    return value;
  }

  return {
    baseUrl,
    send(provider, key, payload, options) {
      return request('POST', `/vendors/${provider}/commands`, { key, body: payload, headers: options?.headers });
    },
    query(provider, key) {
      return request('GET', `/vendors/${provider}/commands/${key}`);
    },
  };
}
