import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { CommunitySession, COMMUNITY_ORIGIN } from "./session.mjs";
import { CommunityError } from "./errors.mjs";

export const LOGIN_URL = COMMUNITY_ORIGIN + "/account?returnTo=%2Fcreate";
export const BRIDGE_PROTOCOL = "zhangyu-community-login-v1";
const runFile = promisify(execFile);
const LOGIN_MS = 10 * 60_000;
const LIMIT = 64 * 1024;

// Use the OS URL handler in the user's ordinary browser. No browser selection,
// new profile, debug port, or access to a browser's files is involved.
export async function openDefaultBrowser(url, { platform = process.platform, run = runFile, signal } = {}) {
  signal?.throwIfAborted();
  const target = new URL(url);
  if (target.origin !== COMMUNITY_ORIGIN || target.pathname !== "/account") throw new CommunityError("拒绝打开社区登录以外的地址。");
  try {
    if (platform === "win32") {
      const encodedUrl = Buffer.from(target.href, "utf8").toString("base64");
      const command = `$ErrorActionPreference='Stop'; $url=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedUrl}')); $launch=New-Object Diagnostics.ProcessStartInfo; $launch.FileName=$url; $launch.UseShellExecute=$true; [Diagnostics.Process]::Start($launch) | Out-Null`;
      await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")], { windowsHide: true, timeout: 20_000, maxBuffer: 64 * 1024, signal });
    } else {
      await run(platform === "darwin" ? "/usr/bin/open" : "xdg-open", [target.href], { timeout: 20_000, maxBuffer: 64 * 1024, signal });
    }
  } catch {
    if (signal?.aborted) throw signal.reason;
    throw new CommunityError("无法打开系统默认浏览器，请检查系统的 HTTPS 默认应用设置。", { code: "BROWSER_START_FAILED" });
  }
}

export function communityCookies(input, now = Date.now()) {
  if (!Array.isArray(input) || !input.length || input.length > 128) throw new CommunityError("社区会话数据无效。", { status: 400 });
  return input.map(cookie => {
    if (!cookie || !["zhangyuapi.com", "www.zhangyuapi.com"].includes(String(cookie.domain).replace(/^\./, ""))
      || typeof cookie.name !== "string" || !cookie.name || /[\s;=]/.test(cookie.name)
      || typeof cookie.value !== "string" || !cookie.value || /[\r\n;]/.test(cookie.value)
      || typeof cookie.path !== "string" || !cookie.path.startsWith("/") || /[\r\n]/.test(cookie.path)
      || (cookie.expires != null && (!Number.isFinite(cookie.expires) || (cookie.expires > 0 && cookie.expires * 1000 <= now)))) {
      throw new CommunityError("社区会话数据无效或已过期。", { status: 400 });
    }
    return { name: cookie.name, value: cookie.value, domain: "www.zhangyuapi.com", path: cookie.path,
      secure: cookie.secure === true, ...(cookie.expires > 0 ? { expires: cookie.expires * 1000 } : {}) };
  });
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let size = 0, exceeded = false;
    const chunks = [];
    request.on("data", chunk => {
      size += chunk.length;
      if (size > LIMIT) {
        if (!exceeded) reject(new CommunityError("会话数据过大。", { status: 413 }));
        exceeded = true;
        chunks.length = 0;
      } else if (!exceeded) chunks.push(chunk);
    });
    request.on("end", () => {
      if (exceeded) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { reject(new CommunityError("会话数据格式无效。", { status: 400 })); }
    });
    request.on("error", reject);
    request.on("aborted", () => reject(new CommunityError("会话传输中断。", { status: 400 })));
  });
}

export async function startLoginBridge({ signal, timeoutMs = LOGIN_MS, sessionFactory = cookies => new CommunitySession({ cookies }) } = {}) {
  signal?.throwIfAborted();
  const nonce = randomBytes(32).toString("hex");
  const lifetime = new AbortController();
  let settled = false, inFlight = false, timer, port, resolveResult, rejectResult;
  const result = new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
  // The browser can close before Magpie starts awaiting its callback.
  result.catch(() => {});
  const stop = error => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancelled);
    lifetime.abort(error);
    rejectResult(error);
    server.close();
    server.closeIdleConnections?.();
  };
  const cancelled = () => stop(new CommunityError("浏览器登录已取消。", { code: "BROWSER_LOGIN_CANCELLED" }));
  const expiresAt = Date.now() + timeoutMs;
  const server = createServer((request, response) => {
    const origin = request.headers.origin || "";
    const reply = (status, body) => {
      if (response.destroyed || response.writableEnded) return;
      response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
        ...(/^chrome-extension:\/\/[a-p]{32}$/.test(origin) ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {}) });
      response.end(JSON.stringify(body));
    };
    void (async () => {
      // Privileged extension fetches may omit Origin. They still need the
      // unguessable single-use bearer; ordinary web origins are always denied.
      if (request.headers.host !== `127.0.0.1:${port}` || (origin && !/^chrome-extension:\/\/[a-p]{32}$/.test(origin))) return reply(403, { ok: false });
      if (!["/challenge", "/session"].includes(request.url)) return reply(404, { ok: false });
      if (request.method === "OPTIONS") {
        response.writeHead(204, { "Access-Control-Allow-Origin": origin, Vary: "Origin", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Max-Age": "60", "Cache-Control": "no-store" });
        return response.end();
      }
      const supplied = String(request.headers.authorization || "");
      const expected = `Bearer ${nonce}`;
      if (supplied.length !== expected.length || !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) return reply(403, { ok: false });
      if (settled || lifetime.signal.aborted) return reply(410, { ok: false });
      if (request.method === "GET" && request.url === "/challenge") return reply(200, { protocol: BRIDGE_PROTOCOL, expiresAt });
      if (request.method !== "POST" || request.url !== "/session") return reply(405, { ok: false });
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] || "")) return reply(415, { ok: false });
      if (inFlight) return reply(409, { ok: false });
      inFlight = true;
      try {
        const body = await readJson(request);
        const userId = body?.userId == null ? "" : String(body.userId);
        if (!userId || userId.length > 200) return reply(400, { ok: false });
        const session = sessionFactory(communityCookies(body.cookies));
        // Return a diagnostic before the extension's 30-second handoff times
        // out. This also bounds a provider proxy that cannot reach the site.
        await session.refresh(AbortSignal.any([lifetime.signal, AbortSignal.timeout(20_000)]));
        if (String(session.user?.id) !== userId) return reply(401, { ok: false, code: "ACCOUNT_MISMATCH" });
        if (settled) return reply(410, { ok: false });
        reply(200, { ok: true });
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancelled);
        resolveResult(session);
        server.close();
        server.closeIdleConnections?.();
      } catch (error) {
        // Fixed codes only: upstream error messages can contain private data.
        const known = error instanceof CommunityError;
        const code = known && error.code === "COMMUNITY_LOGIN_EXPIRED" ? "SESSION_EXPIRED"
          : known && error.code === "COMMUNITY_CSRF_MISSING" ? "SESSION_INCOMPLETE"
          : error?.name === "TimeoutError" || error?.name === "AbortError" ? "VALIDATION_TIMEOUT"
          : known && error.code === "COMMUNITY_ERROR" && [400, 413].includes(error.status) ? "SESSION_INVALID"
          : known ? "UPSTREAM_REJECTED" : "VALIDATION_NETWORK";
        const status = code === "SESSION_INVALID" ? error.status : code === "SESSION_INCOMPLETE" ? 409
          : code === "SESSION_EXPIRED" ? 401 : 502;
        reply(status, { ok: false, code, ...(code === "UPSTREAM_REJECTED" ? { upstreamStatus: error.status } : {}) });
      } finally { inFlight = false; }
    })().catch(() => reply(400, { ok: false }));
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.maxHeadersCount = 30;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  port = server.address().port;
  const url = `${LOGIN_URL}#magpie-community=${port}.${nonce}`;
  timer = setTimeout(() => stop(new CommunityError("浏览器登录等待超时，请先加载配套扩展，再重新登录。", { code: "BROWSER_LOGIN_TIMEOUT" })), timeoutMs);
  timer.unref?.();
  signal?.addEventListener("abort", cancelled, { once: true });
  if (signal?.aborted) cancelled();
  return { url, close: cancelled, async waitForSession(callbackSignal) {
    callbackSignal?.addEventListener("abort", cancelled, { once: true });
    if (callbackSignal?.aborted) cancelled();
    try { return await result; }
    finally { callbackSignal?.removeEventListener("abort", cancelled); }
  } };
}

export async function launchCommunityBrowser({ signal, open = openDefaultBrowser, ...bridgeOptions } = {}) {
  const bridge = await startLoginBridge({ signal, ...bridgeOptions });
  try { await open(bridge.url, { signal }); return bridge; }
  catch (error) { bridge.close(); throw error; }
}
