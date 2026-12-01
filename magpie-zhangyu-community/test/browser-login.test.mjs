import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { runInNewContext } from "node:vm";
import { _internal } from "../index.mjs";
import { CommunityError } from "../src/errors.mjs";
import { CommunitySession } from "../src/session.mjs";
import { openDefaultBrowser, launchCommunityBrowser, startLoginBridge, communityCookies, LOGIN_URL, BRIDGE_PROTOCOL } from "../src/browser-login.mjs";
import { handleMessage, parseHandoff, sessionCookies, loginErrorResponse } from "../browser-extension/background.mjs";

const EXTENSION = "chrome-extension://" + "a".repeat(32);
const COOKIE = { name: "session", value: "fixture-only", domain: ".zhangyuapi.com", path: "/", secure: true };
const SENDER = { url: LOGIN_URL, frameId: 0, tab: { id: 7 } };
const USER_ID = "123";
function endpoint(bridge) {
  const handoff = new URL(bridge.url).hash.split("=")[1];
  const { port, nonce } = parseHandoff(handoff);
  return { handoff, base: `http://127.0.0.1:${port}`, headers: { Origin: EXTENSION, Authorization: `Bearer ${nonce}`, "Content-Type": "application/json" } };
}
async function fixture(t, options = {}) {
  let refreshCount = 0;
  const bridge = await startLoginBridge({ sessionFactory: cookies => ({ user: { id: USER_ID }, cookies, async refresh() { refreshCount++; } }), ...options });
  t.after(() => bridge.close());
  return { bridge, ...endpoint(bridge), refreshCount: () => refreshCount };
}
function extensionFixture(baseFetch = fetch) {
  const values = {}, reads = [], requests = [];
  const chromeApi = {
    storage: { session: {
      async get(key) { return { [key]: values[key] && structuredClone(values[key]) }; },
      async set(items) { Object.assign(values, structuredClone(items)); },
      async remove(key) { delete values[key]; },
    } },
    cookies: {
      async getAllCookieStores() { return [{ id: "unrelated", tabIds: [99] }, { id: "this-tab", tabIds: [7] }]; },
      async getAll(query) { reads.push(query); return [COOKIE, { ...COOKIE, domain: "other.example" }]; },
    },
  };
  const fetchImpl = (url, options = {}) => { requests.push({ url, options }); return baseFetch(url, { ...options, headers: { ...options.headers, Origin: EXTENSION } }); };
  return { values, reads, requests, chromeApi, fetchImpl };
}

test("Windows opens the URL with the system handler in the ordinary browser", async () => {
  let called = 0;
  await openDefaultBrowser(LOGIN_URL, { platform: "win32", run: async (file, args, options) => {
    called++;
    assert.equal(file, "powershell.exe");
    assert.deepEqual(args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
    const command = Buffer.from(args[3], "base64").toString("utf16le");
    assert.match(command, /UseShellExecute=\$true/);
    assert.match(command, /Diagnostics.Process\]::Start/);
    assert.ok(command.includes(Buffer.from(LOGIN_URL).toString("base64")));
    assert.doesNotMatch(command, /chrome\.exe|msedge|user-data-dir|remote-debugging|UserChoice|ProgramFiles/);
    assert.equal(options.windowsHide, true);
    assert.equal(options.shell, undefined);
  } });
  assert.equal(called, 1);
});

test("macOS and Linux use their own system URL openers", async () => {
  for (const [platform, file] of [["darwin", "/usr/bin/open"], ["linux", "xdg-open"]]) {
    await openDefaultBrowser(LOGIN_URL, { platform, run: async (actual, args) => { assert.equal(actual, file); assert.deepEqual(args, [LOGIN_URL]); } });
  }
});

test("the URL opener refuses unrelated origins and cancelled launches", async () => {
  const run = async () => assert.fail("must not launch anything");
  for (const url of ["https://other.example/account", "file:///C:/file", "https://www.zhangyuapi.com/create"]) await assert.rejects(openDefaultBrowser(url, { run }));
  await assert.rejects(openDefaultBrowser(LOGIN_URL, { run, signal: AbortSignal.abort() }));
  await assert.rejects(openDefaultBrowser(LOGIN_URL, { run: async () => { throw Error("private output"); } }), error => error.code === "BROWSER_START_FAILED" && !/private/.test(error.message));
});

test("a failed OS launch disposes its pending local listener", async () => {
  let base;
  await assert.rejects(launchCommunityBrowser({ open: async url => { base = endpoint({ url }).base; throw Error("launch fixture"); } }), /launch fixture/);
  await assert.rejects(fetch(base + "/challenge"));
});

test("the local bridge advertises only a short-lived community login challenge", async t => {
  const f = await fixture(t);
  const response = await fetch(f.base + "/challenge", { headers: f.headers });
  const value = await response.json();
  assert.equal(value.protocol, BRIDGE_PROTOCOL);
  assert.ok(value.expiresAt > Date.now() && value.expiresAt <= Date.now() + 600_000);
  assert.equal(response.headers.get("access-control-allow-origin"), EXTENSION);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(f.refreshCount(), 0);
  assert.deepEqual(Object.keys(value).sort(), ["expiresAt", "protocol"]);
});

test("Magpie's manual sign-in link preserves the active handoff and completes its callback", async t => {
  const f = await fixture(t);
  const result = _internal.browserSignInResult(f.bridge, session => ({ type: "success", fixtureAccount: session.user.id }));
  assert.equal(result.url, f.bridge.url);
  assert.equal(endpoint(result).handoff, f.handoff);
  assert.equal(result.opened, true);
  const waiting = result.callback();
  const reply = await fetch(f.base + "/session", { method: "POST", headers: f.headers, body: JSON.stringify({ userId: USER_ID, cookies: [COOKIE] }) });
  assert.equal(reply.status, 200);
  assert.deepEqual(await waiting, { type: "success", fixtureAccount: USER_ID });
});

test("a failed extension startup stays visible and retry does not grant consent", async () => {
  const source = await readFile(new URL("../browser-extension/content.js", import.meta.url), "utf8");
  const elements = [], historyCalls = [], messages = [];
  let sessionFetches = 0;
  const create = tag => {
    const node = { tag, style: {}, children: [], listeners: {}, append(...children) { this.children.push(...children); },
      attachShadow() { return create("shadow"); }, addEventListener(event, fn) { this.listeners[event] = fn; }, remove() {} };
    elements.push(node);
    return node;
  };
  const window = {};
  window.top = window;
  const handoff = "54321." + "a".repeat(64);
  const context = { window, location: { origin: "https://www.zhangyuapi.com", pathname: "/account", search: "?returnTo=%2Fcreate", hash: "#magpie-community=" + handoff },
    history: { state: null, replaceState(...args) { historyCalls.push(args); } },
    document: { body: create("body"), createElement: create },
    chrome: { runtime: { async sendMessage(message) { messages.push(message); if (messages.length === 1) return { error: "本机连接失败，请重新开始登录。" }; return { pending: true, consented: false }; } } },
    setInterval() { return 1; }, clearInterval() {}, fetch: async () => { sessionFetches++; throw Error("must not fetch before consent"); },
  };
  await runInNewContext(source, context);
  const paragraph = elements.find(node => node.tag === "p");
  const button = elements.find(node => node.tag === "button");
  assert.match(paragraph.textContent, /本机连接失败/);
  assert.equal(button.textContent, "重试连接");
  assert.equal(historyCalls.length, 0);
  await button.listeners.click({ isTrusted: false });
  assert.equal(messages.length, 1);
  await button.listeners.click({ isTrusted: true });
  assert.equal(button.textContent, "授权连接");
  assert.equal(historyCalls.length, 1);
  assert.equal(messages.length, 2);
  assert.ok(messages.every(message => message.type === "begin"));
  assert.equal(sessionFetches, 0);
});

test("web origins, wrong hosts and wrong nonces cannot use the bridge", async t => {
  const f = await fixture(t);
  for (const headers of [
    { ...f.headers, Origin: "https://www.zhangyuapi.com" },
    { ...f.headers, Origin: "http://evil.example" },
    { ...f.headers, Authorization: "Bearer " + "b".repeat(64) },
    { Origin: EXTENSION },
  ]) assert.equal((await fetch(f.base + "/challenge", { headers })).status, 403);
  const wrongHost = await new Promise((resolve, reject) => {
    const request = httpRequest(f.base + "/challenge", { headers: { ...f.headers, Host: "evil.example" } }, response => { response.resume(); resolve(response.statusCode); });
    request.on("error", reject);
    request.end();
  });
  assert.equal(wrongHost, 403);
  assert.equal(f.refreshCount(), 0);
});

test("CORS preflight is extension-scoped and routes and content types are bounded", async t => {
  const f = await fixture(t);
  const preflight = await fetch(f.base + "/session", { method: "OPTIONS", headers: { Origin: EXTENSION } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), EXTENSION);
  assert.equal((await fetch(f.base + "/unknown", { headers: f.headers })).status, 404);
  assert.equal((await fetch(f.base + "/session", { headers: f.headers })).status, 405);
  assert.equal((await fetch(f.base + "/session", { method: "POST", headers: { ...f.headers, "Content-Type": "text/plain" }, body: "{}" })).status, 415);
});

test("malformed, oversized, off-site and expired sessions are rejected before validation", async t => {
  const f = await fixture(t);
  const bad = ["{", JSON.stringify({ userId: USER_ID, cookies: [] }), JSON.stringify({ userId: USER_ID, cookies: [{ ...COOKIE, domain: "other.example" }] }), JSON.stringify({ userId: USER_ID, cookies: [{ ...COOKIE, expires: 1 }] })];
  for (const body of bad) assert.equal((await fetch(f.base + "/session", { method: "POST", headers: f.headers, body })).status, 400);
  assert.equal((await fetch(f.base + "/session", { method: "POST", headers: f.headers, body: "x".repeat(70_000) })).status, 413);
  assert.equal(f.refreshCount(), 0);
});

test("account mismatch keeps the bridge open for a correct single-use handoff", async t => {
  const f = await fixture(t);
  const send = id => fetch(f.base + "/session", { method: "POST", headers: f.headers, body: JSON.stringify({ userId: id, cookies: [COOKIE] }) });
  assert.equal((await send("another-user")).status, 401);
  assert.equal((await send(USER_ID)).status, 200);
  assert.equal((await f.bridge.waitForSession()).user.id, USER_ID);
  assert.equal(f.refreshCount(), 2);
  await assert.rejects(fetch(f.base + "/challenge", { headers: f.headers }));
});

test("browser extension and real local HTTP bridge complete a mocked account handoff", async t => {
  const f = await fixture(t);
  const ext = extensionFixture();
  assert.deepEqual(await handleMessage({ type: "begin", handoff: f.handoff }, SENDER, ext), { pending: true, consented: false });
  await assert.rejects(handleMessage({ type: "ready", userId: USER_ID }, SENDER, ext), /授权/);
  assert.equal(ext.reads.length, 0);
  assert.equal(f.refreshCount(), 0);
  await handleMessage({ type: "consent" }, SENDER, ext);
  assert.equal(JSON.stringify(ext.values).includes("fixture-only"), false);
  assert.deepEqual(await handleMessage({ type: "ready", userId: USER_ID }, SENDER, ext), { ok: true });
  const session = await f.bridge.waitForSession();
  assert.equal(session.user.id, USER_ID);
  assert.equal(session.cookies.length, 1);
  assert.equal(session.cookies[0].domain, "www.zhangyuapi.com");
  assert.equal(f.refreshCount(), 1);
  assert.ok(ext.reads.every(query => query.url.startsWith("https://www.zhangyuapi.com/api/") && query.storeId === "this-tab"));
  assert.equal(ext.requests.filter(r => r.options.method === "POST").length, 1);
  assert.deepEqual(ext.values, {});
});

test("unrelated pages, iframes and other tabs cannot export a session", async t => {
  const f = await fixture(t);
  const ext = extensionFixture();
  for (const sender of [{ ...SENDER, url: "https://other.example/" }, { ...SENDER, frameId: 1 }, { ...SENDER, tab: {} }]) await assert.rejects(handleMessage({ type: "begin", handoff: f.handoff }, sender, ext));
  await handleMessage({ type: "begin", handoff: f.handoff }, SENDER, ext);
  await handleMessage({ type: "consent" }, SENDER, ext);
  assert.deepEqual(await handleMessage({ type: "ready", userId: USER_ID }, { ...SENDER, tab: { id: 99 } }, ext), { pending: false });
  assert.equal(ext.reads.length, 0);
});

test("cancel and expiry erase extension state without reading cookies", async t => {
  const f = await fixture(t);
  const ext = extensionFixture();
  await handleMessage({ type: "begin", handoff: f.handoff }, SENDER, ext);
  assert.deepEqual(await handleMessage({ type: "cancel" }, SENDER, ext), { pending: false });
  await handleMessage({ type: "begin", handoff: f.handoff }, SENDER, ext);
  assert.deepEqual(await handleMessage({ type: "status" }, SENDER, { ...ext, now: () => Date.now() + 700_000 }), { pending: false });
  assert.equal(ext.reads.length, 0);
  assert.deepEqual(ext.values, {});
});

test("login timeout and cancellation stop the local listener", async t => {
  const f = await fixture(t, { timeoutMs: 35 });
  await assert.rejects(f.bridge.waitForSession(), { code: "BROWSER_LOGIN_TIMEOUT" });
  await assert.rejects(fetch(f.base + "/challenge", { headers: f.headers }));
  const cancelled = await fixture(t);
  const controller = new AbortController();
  const waiting = cancelled.bridge.waitForSession(controller.signal);
  controller.abort();
  await assert.rejects(waiting, { code: "BROWSER_LOGIN_CANCELLED" });
  await assert.rejects(startLoginBridge({ signal: AbortSignal.abort() }));
});

test("cookie imports are bounded, deduplicated and scoped to community only", () => {
  assert.equal(sessionCookies([COOKIE, COOKIE, { ...COOKIE, domain: "other.example" }, { ...COOKIE, name: "expired", expirationDate: 1 }, { ...COOKIE, name: "empty", value: "" }]).length, 1);
  assert.equal(communityCookies([COOKIE])[0].domain, "www.zhangyuapi.com");
  for (const c of [{ ...COOKIE, name: "bad\r\n" }, { ...COOKIE, value: "bad;value" }, { ...COOKIE, path: "relative" }, { ...COOKIE, expires: Infinity }]) assert.throws(() => communityCookies([c]));
  for (const value of ["1." + "a".repeat(64), "65536." + "a".repeat(64), "9999.invalid", "https://evil.example/"]) assert.throws(() => parseHandoff(value));
});

test("extension permissions and consent UI are limited to the login flow", async () => {
  const manifest = JSON.parse(await readFile(new URL("../browser-extension/manifest.json", import.meta.url), "utf8"));
  assert.deepEqual(manifest.permissions, ["cookies", "storage"]);
  assert.deepEqual(manifest.host_permissions, ["*://www.zhangyuapi.com/*", "*://zhangyuapi.com/*", "http://127.0.0.1/*"]);
  assert.equal(manifest.content_scripts[0].all_frames, false);
  assert.equal(manifest.externally_connectable, undefined);
  const content = await readFile(new URL("../browser-extension/content.js", import.meta.url), "utf8");
  assert.match(content, /event\.isTrusted/);
  assert.match(content, /mode: "closed"/);
  assert.doesNotMatch(content, /querySelector|localStorage|document\.cookie|postMessage|chrome\.cookies/);
});

test("permission-filtered root-domain and non-secure cookie fixtures reach the local validator", async t => {
  const manifest = JSON.parse(await readFile(new URL("../browser-extension/manifest.json", import.meta.url), "utf8"));
  const permitted = cookie => {
    const host = cookie.domain.replace(/^\./, "");
    const scheme = cookie.secure ? "https" : "http";
    return manifest.host_permissions.includes(`${scheme}://${host}/*`) || manifest.host_permissions.includes(`*://${host}/*`);
  };
  for (const cookie of [COOKIE, { ...COOKIE, secure: false }, { ...COOKIE, domain: "www.zhangyuapi.com", secure: false }]) {
    const f = await fixture(t);
    const ext = extensionFixture();
    ext.chromeApi.cookies.getAll = async () => [cookie].filter(permitted);
    await handleMessage({ type: "begin", handoff: f.handoff }, SENDER, ext);
    await handleMessage({ type: "consent" }, SENDER, ext);
    assert.deepEqual(await handleMessage({ type: "ready", userId: USER_ID }, SENDER, ext), { ok: true });
    assert.equal((await f.bridge.waitForSession()).cookies.length, 1);
  }
  assert.equal(permitted({ ...COOKIE, domain: "unrelated.example" }), false);
});

test("cookie-store, permission, empty-cookie and transport failures expose distinct safe codes", async t => {
  for (const [code, setup] of [
    ["COOKIE_STORE_FAILED", ext => { ext.chromeApi.cookies.getAllCookieStores = async () => []; }],
    ["COOKIE_READ_FAILED", ext => { ext.chromeApi.cookies.getAll = async () => { throw Error("private cookie value"); }; }],
    ["COOKIE_EMPTY", ext => { ext.chromeApi.cookies.getAll = async () => []; }],
    ["LOCAL_UNREACHABLE", ext => { ext.fetchImpl = async () => { throw Error("private bearer in URL"); }; }],
  ]) {
    const f = await fixture(t);
    const ext = extensionFixture();
    await handleMessage({ type: "begin", handoff: f.handoff }, SENDER, ext);
    await handleMessage({ type: "consent" }, SENDER, ext);
    setup(ext);
    let result;
    try { await handleMessage({ type: "ready", userId: USER_ID }, SENDER, ext); assert.fail("expected failure"); }
    catch (error) { result = loginErrorResponse(error); }
    assert.equal(result.code, code);
    assert.match(result.error, new RegExp(code));
    assert.doesNotMatch(JSON.stringify(result), /private|fixture-only|Bearer/);
    assert.equal(f.refreshCount(), 0);
  }
  assert.equal(loginErrorResponse(Error("private cookie value")).code, "CONNECTION_FAILED");
  assert.doesNotMatch(JSON.stringify(loginErrorResponse(Error("private cookie value"))), /private/);
});

test("bridge validation failures retain safe stage and HTTP status through extension responses", async t => {
  for (const [error, code, status] of [
    [new CommunityError("private upstream payload", { status: 403, code: "UPSTREAM_PRIVATE_CODE" }), "UPSTREAM_REJECTED", 403],
    [new CommunityError("private session", { status: 401, code: "COMMUNITY_LOGIN_EXPIRED" }), "SESSION_EXPIRED", 401],
    [new CommunityError("private csrf", { status: 409, code: "COMMUNITY_CSRF_MISSING" }), "SESSION_INCOMPLETE", 409],
    [new DOMException("private URL", "TimeoutError"), "VALIDATION_TIMEOUT", 502],
    [new TypeError("private proxy URL"), "VALIDATION_NETWORK", 502],
  ]) {
    const f = await fixture(t, { sessionFactory: () => ({ async refresh(signal) { assert.ok(signal instanceof AbortSignal); throw error; } }) });
    const ext = extensionFixture();
    await handleMessage({ type: "begin", handoff: f.handoff }, SENDER, ext);
    await handleMessage({ type: "consent" }, SENDER, ext);
    await assert.rejects(handleMessage({ type: "ready", userId: USER_ID }, SENDER, ext), error => {
      const result = loginErrorResponse(error);
      assert.equal(result.code, code);
      assert.equal(result.status, status);
      assert.doesNotMatch(JSON.stringify(result), /private|fixture-only|UPSTREAM_PRIVATE_CODE/);
      return true;
    });
    // A failed validation remains retryable and doesn't complete the login.
    assert.equal((await fetch(f.base + "/challenge", { headers: f.headers })).status, 200);
  }
});

test("the session class accepts the site's tokenless Zhangyu shape through a mocked extension handoff", async t => {
  const upstream = [];
  const f = await fixture(t, { sessionFactory: cookies => new CommunitySession({ cookies, fetchImpl: async (url, options) => {
    upstream.push({ url, headers: new Headers(options.headers) });
    return Response.json({ user: { id: USER_ID }, authentication: "zhangyu", accountUrl: "/account", accountSyncRequired: false });
  } }) });
  const ext = extensionFixture();
  await handleMessage({ type: "begin", handoff: f.handoff }, SENDER, ext);
  await handleMessage({ type: "consent" }, SENDER, ext);
  // Removing the CSRF requirement must not remove the account-match check.
  await assert.rejects(handleMessage({ type: "ready", userId: "another-user" }, SENDER, ext), error => loginErrorResponse(error).code === "ACCOUNT_MISMATCH");
  assert.deepEqual(await handleMessage({ type: "ready", userId: USER_ID }, SENDER, ext), { ok: true });
  const session = await f.bridge.waitForSession();
  assert.equal(session.user.id, USER_ID);
  assert.equal(session.csrfToken, "");
  assert.equal(upstream.length, 2);
  assert.ok(upstream.every(call => call.url === "https://www.zhangyuapi.com/api/session"));
  assert.ok(upstream.every(call => call.headers.get("cookie") === "session=fixture-only"));
  assert.ok(upstream.every(call => !call.headers.has("authorization")));
});

test("a consented page shows progress and surfaces the extension's diagnostic code", async () => {
  const source = await readFile(new URL("../browser-extension/content.js", import.meta.url), "utf8");
  const elements = [], messages = [];
  const create = tag => {
    const node = { tag, style: {}, children: [], listeners: {}, append(...children) { this.children.push(...children); }, attachShadow() { return create("shadow"); }, addEventListener(event, fn) { this.listeners[event] = fn; }, remove() {} };
    elements.push(node); return node;
  };
  const window = {}; window.top = window;
  let release;
  const fetched = new Promise(resolve => { release = resolve; });
  const context = { window, AbortSignal,
    location: { origin: "https://www.zhangyuapi.com", pathname: "/create", search: "", hash: "" },
    document: { body: create("body"), createElement: create },
    chrome: { runtime: { async sendMessage(message) { messages.push(message); return message.type === "ready" ? { error: "会话读取失败 [COOKIE_EMPTY]" } : { pending: true, consented: message.type === "consent" }; } } },
    setInterval() { return 1; }, clearInterval() {}, fetch: async (_url, options) => { assert.ok(options.signal instanceof AbortSignal); return fetched; },
  };
  await runInNewContext(source, context);
  const paragraph = elements.find(node => node.tag === "p");
  const button = elements.find(node => node.tag === "button");
  assert.match(elements.find(node => node.tag === "strong").textContent, /0\.3\.2/);
  const clicked = button.listeners.click({ isTrusted: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(paragraph.textContent, /正在读取/);
  assert.equal(button.disabled, true);
  release({ ok: true, json: async () => ({ user: { id: USER_ID } }) });
  await clicked;
  assert.match(paragraph.textContent, /COOKIE_EMPTY/);
  assert.equal(button.disabled, false);
  assert.deepEqual(messages.map(m => m.type), ["status", "consent", "ready"]);
});
