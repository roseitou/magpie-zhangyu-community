const ORIGIN = "https://www.zhangyuapi.com";
const PROTOCOL = "zhangyu-community-login-v1";
const ERRORS = {
  INVALID_HANDOFF: "登录连接无效，请从 Magpie 重新开始登录。",
  INVALID_SENDER: "只允许章鱼社区当前顶层标签页连接。",
  LOCAL_UNREACHABLE: "无法连接本机 Magpie。请返回 Magpie 取消本次登录，再重新发起。",
  LOCAL_EXPIRED: "本机登录连接已过期，请返回 Magpie 重新登录。",
  LOCAL_REJECTED: "本机 Magpie 拒绝了此次连接，请重新发起登录。",
  CONSENT_REQUIRED: "请先点击授权连接，再完成社区登录。",
  COOKIE_STORE_FAILED: "无法确定当前标签页的会话范围，请在普通社区标签页重新登录。",
  COOKIE_READ_FAILED: "浏览器未允许读取社区会话，请检查扩展的章鱼站点访问权限并重新加载扩展。",
  COOKIE_EMPTY: "未读到社区登录会话。请检查扩展的章鱼站点访问权限，并确认当前标签页已登录。",
  SESSION_INVALID: "浏览器传回的会话格式无效，请重新加载扩展并重新登录。",
  SESSION_EXPIRED: "社区未认可传回的登录会话，请在原站重新登录后授权。",
  SESSION_INCOMPLETE: "社区未返回完整的登录校验信息，请在原站重新登录后授权。",
  ACCOUNT_MISMATCH: "社区账号校验不一致，请重新登录后授权。",
  VALIDATION_TIMEOUT: "Magpie 校验社区登录超时，请检查此提供方的代理设置后重新授权。",
  VALIDATION_NETWORK: "Magpie 无法连接社区校验登录，请检查此提供方的代理设置。",
  UPSTREAM_REJECTED: "社区拒绝了 Magpie 的会话校验请求，请检查原站登录和提供方代理设置。",
  LOCAL_BUSY: "Magpie 正在处理上一次授权，请稍后重试。",
  CONNECTION_FAILED: "连接未完成，请重新加载扩展并从 Magpie 重新登录。",
};

class LoginError extends Error {
  constructor(code, status) { super(ERRORS[code] || ERRORS.CONNECTION_FAILED); this.code = code; this.status = status; }
}

// Never forward browser exceptions, upstream payloads, or request URLs: they may
// contain cookies or the one-time bearer. Only our fixed messages leave here.
export function loginErrorResponse(error) {
  const code = error instanceof LoginError && Object.hasOwn(ERRORS, error.code) ? error.code : "CONNECTION_FAILED";
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : undefined;
  return { error: `${ERRORS[code]} [${code}${status ? ` / HTTP ${status}` : ""}]`, code, ...(status ? { status } : {}) };
}

async function at(code, fn) {
  try { return await fn(); } catch (error) { if (error instanceof LoginError) throw error; throw new LoginError(code); }
}

function rejected(response, answer) {
  const code = Object.hasOwn(ERRORS, answer?.code) ? answer.code
    : response.status === 410 ? "LOCAL_EXPIRED" : response.status === 409 ? "LOCAL_BUSY" : "LOCAL_REJECTED";
  return new LoginError(code, Number.isInteger(answer?.upstreamStatus) && answer.upstreamStatus >= 400 && answer.upstreamStatus <= 599 ? answer.upstreamStatus : response.status);
}

export function parseHandoff(value, now = Date.now()) {
  const match = /^([0-9]{4,5})\.([a-f0-9]{64})$/.exec(String(value || ""));
  if (!match || Number(match[1]) < 1024 || Number(match[1]) > 65535) throw new LoginError("INVALID_HANDOFF");
  return { port: Number(match[1]), nonce: match[2], expiresAt: now + 10 * 60_000, consented: false };
}

export function sessionCookies(items, now = Date.now()) {
  return [...new Map(items.filter(c => ["zhangyuapi.com", "www.zhangyuapi.com"].includes(String(c.domain).replace(/^\./, ""))
    && typeof c.value === "string" && c.value.length > 0
    && (!c.expirationDate || c.expirationDate * 1000 > now))
    .map(c => [`${c.domain}\n${c.path}\n${c.name}`, { name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure === true, ...(c.expirationDate ? { expires: c.expirationDate } : {}) }])).values()];
}

export async function handleMessage(message, sender, { chromeApi = globalThis.chrome, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  let source;
  try { source = new URL(sender.url); } catch { throw new LoginError("INVALID_SENDER"); }
  if (source.origin !== ORIGIN || !Number.isInteger(sender.tab?.id) || sender.frameId !== 0) throw new LoginError("INVALID_SENDER");
  const key = `pending:${sender.tab.id}`;
  if (message?.type === "begin") {
    const pending = parseHandoff(message.handoff, now());
    const check = await at("LOCAL_UNREACHABLE", () => fetchImpl(`http://127.0.0.1:${pending.port}/challenge`, { headers: { Authorization: `Bearer ${pending.nonce}` }, signal: AbortSignal.timeout(5000), redirect: "error", cache: "no-store" }));
    const answer = await at("LOCAL_REJECTED", () => check.json());
    if (!check.ok) throw rejected(check, answer);
    if (answer.protocol !== PROTOCOL || !(answer.expiresAt > now()) || answer.expiresAt > pending.expiresAt + 5000) throw new LoginError("LOCAL_EXPIRED");
    pending.expiresAt = Math.min(pending.expiresAt, answer.expiresAt);
    await chromeApi.storage.session.set({ [key]: pending });
    return { pending: true, consented: false };
  }
  const pending = (await chromeApi.storage.session.get(key))[key];
  if (!pending || pending.expiresAt <= now()) {
    await chromeApi.storage.session.remove(key);
    return { pending: false };
  }
  if (message.type === "status") return { pending: true, consented: pending.consented === true };
  if (message.type === "cancel") { await chromeApi.storage.session.remove(key); return { pending: false }; }
  if (message.type === "consent") {
    pending.consented = true;
    await chromeApi.storage.session.set({ [key]: pending });
    return { pending: true, consented: true };
  }
  if (message.type !== "ready" || pending.consented !== true || !message.userId || String(message.userId).length > 200) throw new LoginError("CONSENT_REQUIRED");
  // Select this tab's cookie store, then request only community API cookies.
  const stores = await at("COOKIE_STORE_FAILED", () => chromeApi.cookies.getAllCookieStores());
  const store = stores.find(item => item.tabIds?.includes(sender.tab.id));
  if (!store) throw new LoginError("COOKIE_STORE_FAILED");
  const groups = await at("COOKIE_READ_FAILED", () => Promise.all(["/api/session", "/api/account", "/api/creation/models"].map(path => chromeApi.cookies.getAll({ url: ORIGIN + path, storeId: store.id }))));
  const cookies = sessionCookies(groups.flat(), now());
  if (!cookies.length) throw new LoginError("COOKIE_EMPTY");
  const response = await at("LOCAL_UNREACHABLE", () => fetchImpl(`http://127.0.0.1:${pending.port}/session`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${pending.nonce}` },
    body: JSON.stringify({ userId: String(message.userId), cookies }), signal: AbortSignal.timeout(30_000), redirect: "error", cache: "no-store" }));
  const answer = await at("LOCAL_REJECTED", () => response.json());
  if (!response.ok || answer?.ok !== true) throw rejected(response, answer);
  await chromeApi.storage.session.remove(key);
  return { ok: true };
}

if (globalThis.chrome?.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    handleMessage(message, sender).then(sendResponse, error => sendResponse(loginErrorResponse(error)));
    return true;
  });
  chrome.tabs.onRemoved.addListener(tabId => { void chrome.storage.session.remove(`pending:${tabId}`); });
}
