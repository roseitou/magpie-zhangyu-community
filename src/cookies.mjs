import { CommunityError } from "./errors.mjs";

export class CookieJar {
  constructor(origin, entries = []) {
    this.origin = new URL(origin).origin;
    const host = new URL(origin).hostname;
    this.entries = entries.filter(c => c && typeof c.name === "string" && typeof c.value === "string"
      && c.domain === host && typeof c.path === "string" && c.path.startsWith("/")
      && !/[\r\n;]/.test(c.name + c.value));
  }

  static fromHeader(origin, header) {
    if (typeof header !== "string" || /[\r\n]/.test(header)) throw new CommunityError("Cookie 格式无效。");
    const jar = new CookieJar(origin);
    for (const pair of header.replace(/^Cookie:\s*/i, "").split(";")) {
      const at = pair.indexOf("=");
      if (at <= 0) continue;
      const name = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      if (name && value) jar.entries.push({ name, value, domain: new URL(origin).hostname, path: "/", secure: origin.startsWith("https:") });
    }
    if (!jar.entries.length) throw new CommunityError("没有读取到有效的社区 Cookie。");
    return jar;
  }

  absorb(response, requestUrl) {
    const url = new URL(requestUrl);
    if (url.origin !== this.origin) throw new CommunityError("拒绝接收其他站点的登录 Cookie。");
    const values = response.headers.getSetCookie?.() ?? [];
    for (const value of values) {
      const [pair, ...attributes] = value.split(";");
      const split = pair.indexOf("=");
      if (split < 1) continue;
      const cookie = {
        name: pair.slice(0, split).trim(), value: pair.slice(split + 1).trim(),
        domain: url.hostname, path: url.pathname.slice(0, url.pathname.lastIndexOf("/")) || "/", secure: false,
      };
      let valid = true;
      for (const raw of attributes) {
        const [name, ...rest] = raw.trim().split("=");
        const data = rest.join("=");
        switch (name.toLowerCase()) {
          case "domain": {
            const domain = data.replace(/^\./, "").toLowerCase();
            if (url.hostname !== domain && !url.hostname.endsWith("." + domain)) valid = false;
            // Cookies are deliberately scoped to the community origin only.
            break;
          }
          case "path": cookie.path = data.startsWith("/") ? data : "/"; break;
          case "secure": cookie.secure = true; break;
          case "expires": { const time = Date.parse(data); if (Number.isFinite(time)) cookie.expires = time; break; }
          case "max-age": if (/^-?\d+$/.test(data)) cookie.maxAge = Number(data); break;
        }
      }
      if (!valid || /[\r\n;]/.test(cookie.name + cookie.value)) continue;
      if (cookie.maxAge !== undefined) cookie.expires = Date.now() + cookie.maxAge * 1000;
      delete cookie.maxAge;
      this.entries = this.entries.filter(c => !(c.name === cookie.name && c.path === cookie.path));
      if (cookie.value && (!cookie.expires || cookie.expires > Date.now())) this.entries.push(cookie);
    }
  }

  header(requestUrl) {
    const url = new URL(requestUrl);
    if (url.origin !== this.origin) return "";
    return this.entries.filter(c => (!c.expires || c.expires > Date.now())
      && (!c.secure || url.protocol === "https:")
      && (url.pathname === c.path || url.pathname.startsWith(c.path.endsWith("/") ? c.path : c.path + "/")))
      .sort((a, b) => b.path.length - a.path.length).map(c => `${c.name}=${c.value}`).join("; ");
  }

  serialize() { return this.entries.map(c => ({ ...c })); }
}
