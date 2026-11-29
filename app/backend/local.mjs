// 扩展里没有服务器：页面的接口请求直接交给本机的 routes.mjs 处理。
import { db } from './db.mjs';
import { application } from './routes.mjs';

class BackendError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

const handle = application({ db, BackendError });

// 返回 JSON；失败时抛出 "HTTP 状态码 · 错误码"，由 aiErrorText 换成用户能看懂的话。
export async function apiJson(path, init = {}) {
  const headers = init.body ? { 'Content-Type': 'application/json' } : {};
  const request = new Request(`https://eliac.invalid/api${path}`, { ...init, headers });
  try {
    return await (await handle(request)).json();
  } catch (error) {
    if (!error?.code || !Number.isInteger(error.status)) {
      console.error('处理请求时出错', path, error);
      throw new Error('HTTP 500 · internal_error', { cause: error });
    }
    throw new Error(`HTTP ${error.status} · ${error.code}${error.detail ? ` · ${error.detail}` : ''}`, { cause: error });
  }
}
