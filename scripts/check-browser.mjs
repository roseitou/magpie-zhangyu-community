// Local transport smoke check with an in-memory synthetic account only.
// No browser is opened, no real session is read, no generation is submitted.
import { startLoginBridge } from "../src/browser-login.mjs";
import { handleMessage } from "../browser-extension/background.mjs";

let bridge;
try {
  let validated = 0;
  bridge = await startLoginBridge({ sessionFactory: () => ({ user: { id: "smoke-fixture" }, async refresh() { validated++; } }) });
  const state = {};
  const chromeApi = {
    storage: { session: {
      async get(key) { return { [key]: state[key] }; },
      async set(value) { Object.assign(state, value); },
      async remove(key) { delete state[key]; },
    } },
    cookies: {
      async getAllCookieStores() { return [{ id: "fixture", tabIds: [1] }]; },
      async getAll() { return [{ name: "session", value: "synthetic-fixture-only", domain: "www.zhangyuapi.com", path: "/", secure: true }]; },
    },
  };
  const options = { chromeApi, fetchImpl: (url, init = {}) => fetch(url, { ...init, headers: { ...init.headers, Origin: "chrome-extension://" + "a".repeat(32) } }) };
  const sender = { url: "https://www.zhangyuapi.com/create", frameId: 0, tab: { id: 1 } };
  await handleMessage({ type: "begin", handoff: new URL(bridge.url).hash.split("=")[1] }, sender, options);
  await handleMessage({ type: "consent" }, sender, options);
  const response = await handleMessage({ type: "ready", userId: "smoke-fixture" }, sender, options);
  await bridge.waitForSession();
  if (!response.ok || validated !== 1 || Object.keys(state).length) throw Error("fixture handoff failed");
  console.log(JSON.stringify({ ok: true, transport: "loopback-http", syntheticAccount: true, browserOpened: false, communityAccountRead: false, generationSubmitted: false }, null, 2));
} catch {
  console.error(JSON.stringify({ ok: false, error: "本机登录回传连接检查失败。", generationSubmitted: false }, null, 2));
  process.exitCode = 1;
} finally { bridge?.close(); }
