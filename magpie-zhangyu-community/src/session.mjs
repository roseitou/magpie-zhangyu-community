import { CookieJar } from "./cookies.mjs";
import { CommunityError, errorMessage } from "./errors.mjs";

export const COMMUNITY_ORIGIN = "https://www.zhangyuapi.com";

export class CommunitySession {
  constructor({ origin = COMMUNITY_ORIGIN, cookies = [], fetchImpl = globalThis.fetch, csrfToken = "", user = null, onChange } = {}) {
    this.origin = new URL(origin).origin;
    this.jar = new CookieJar(this.origin, cookies);
    this.fetchImpl = fetchImpl;
    this.csrfToken = csrfToken;
    this.user = user;
    this.onChange = onChange;
  }

  static fromKey(key, options = {}) {
    let value;
    try { value = JSON.parse(key); } catch { /* validated below */ }
    if (value?.schema !== 1 || !Array.isArray(value.cookies) || !value.cookies.length) {
      throw new CommunityError("请先在“章鱼社区积分”提供方登录社区账号。", { status: 401, code: "COMMUNITY_LOGIN_REQUIRED" });
    }
    return new CommunitySession({ ...options, cookies: value.cookies });
  }

  key() { return JSON.stringify({ schema: 1, cookies: this.jar.serialize() }); }

  async raw(path, { method = "GET", body, headers = {}, signal, timeoutMs = 65_000 } = {}) {
    if (!path.startsWith("/api/") && !path.startsWith("/legacy-files/")) throw new CommunityError("拒绝访问社区接口以外的地址。");
    const url = new URL(path, this.origin);
    if (url.origin !== this.origin) throw new CommunityError("拒绝跨站发送社区登录信息。");
    const requestHeaders = new Headers(headers);
    requestHeaders.delete("authorization");
    requestHeaders.set("Accept", "application/json");
    const cookie = this.jar.header(url);
    if (cookie) requestHeaders.set("Cookie", cookie);
    if (method !== "GET" && method !== "HEAD") {
      requestHeaders.set("Origin", this.origin);
      requestHeaders.set("Referer", this.origin + "/create");
      if (this.csrfToken) requestHeaders.set("X-CSRF-Token", this.csrfToken);
    }
    if (this.user) requestHeaders.set("X-New-Api-User", String(this.user.accountId || this.user.id));
    if (body !== undefined) requestHeaders.set("Content-Type", "application/json");
    const previousKey = this.key();
    const response = await this.fetchImpl(url.href, {
      method, headers: requestHeaders, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "manual", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    this.jar.absorb(response, url);
    if (this.onChange && previousKey !== this.key()) await this.onChange(this.key());
    if (response.status >= 300 && response.status < 400) {
      throw new CommunityError("社区接口要求重新登录，未跟随重定向。", { status: 401, code: "COMMUNITY_LOGIN_EXPIRED" });
    }
    return response;
  }

  async json(path, options) {
    const response = await this.raw(path, options);
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.success === false) {
      throw new CommunityError(errorMessage(body, `社区接口返回 HTTP ${response.status}。`), {
        status: response.status === 401 ? 401 : response.status >= 500 ? 409 : response.status >= 400 ? response.status : 400,
        code: body?.errorCode || body?.error?.code || body?.code || "COMMUNITY_REQUEST_FAILED",
      });
    }
    if (!body || typeof body !== "object") throw new CommunityError("社区接口未返回有效 JSON。", { status: 409 });
    return body;
  }

  async refresh(signal, { sync = true } = {}) {
    let session = await this.json("/api/session", { signal });
    this.csrfToken = session.csrfToken || "";
    if (!session.user && sync) {
      await this.json("/api/account/session", { method: "POST", body: {}, signal });
      session = await this.json("/api/session", { signal });
    }
    if (!session.user?.id) throw new CommunityError("社区登录已失效，请在 Magpie 中重新登录。", { status: 401, code: "COMMUNITY_LOGIN_EXPIRED" });
    // The site's Zhangyu account-session mode omits csrfToken. Its frontend
    // accepts that session and only adds X-CSRF-Token when a token is present.
    // The user still comes from the authenticated same-origin /api/session;
    // the browser handoff separately checks it matches the consenting tab.
    if (!session.csrfToken && session.authentication !== "zhangyu") throw new CommunityError("社区登录协议未返回预期的校验信息，请更新适配器。", { status: 409, code: "COMMUNITY_CSRF_MISSING" });
    this.user = session.user;
    this.csrfToken = session.csrfToken || "";
    return this.user;
  }

  async login({ username, password, otp = "", turnstileToken = "" }, signal) {
    if (!username?.trim() || !password) throw new CommunityError("请输入社区账号和密码。");
    await this.json("/api/session", { signal }).then(value => { this.csrfToken = value.csrfToken || ""; });
    const answer = await this.json("/api/new-api/login", {
      method: "POST", body: { username: username.trim(), password, ...(turnstileToken ? { turnstile_token: turnstileToken } : {}) }, signal,
    });
    let data = answer.data ?? answer;
    if (data.requiresIdentitySelection) throw new CommunityError("此账号需要在网站选择身份。请先网页登录，再使用插件的“导入社区会话”登录方式。", { code: "IDENTITY_SELECTION_REQUIRED" });
    if (data.requires2fa) {
      if (!/^\d{6,8}$/.test(otp)) throw new CommunityError("账号启用了两步验证，请重新登录并填写当前验证码。", { code: "TWO_FACTOR_REQUIRED" });
      const second = await this.json("/api/new-api/login-2fa", { method: "POST", body: { code: otp }, signal });
      data = second.data ?? second;
    }
    if (data.authenticated !== true) throw new CommunityError("社区账号登录未完成。", { code: "COMMUNITY_LOGIN_FAILED" });
    await this.json("/api/account/session", { method: "POST", body: {}, signal });
    return this.refresh(signal, { sync: false });
  }
}
