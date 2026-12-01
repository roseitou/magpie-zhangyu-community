// Isolated extension world; no page-message listener or password/form access.
(async () => {
  if (window.top !== window || location.origin !== "https://www.zhangyuapi.com") return;
  const prefix = "#magpie-community=";
  const handoff = location.hash.startsWith(prefix) ? location.hash.slice(prefix.length) : "";
  const send = async message => {
    const answer = await chrome.runtime.sendMessage(message);
    if (answer?.error) throw Error(answer.error);
    return answer;
  };
  let state, startupError = "";
  try { state = handoff ? await send({ type: "begin", handoff }) : await send({ type: "status" }); }
  catch (error) {
    if (!handoff) return;
    // A failed local handshake used to remove all evidence of the extension.
    // Keep the failure visible and preserve the handoff for an explicit retry.
    startupError = error.message || "扩展未能连接本机 Magpie，请确认应用仍在等待登录。";
    state = { pending: true, consented: false };
  }
  if (!state?.pending) return;
  if (handoff && !startupError) history.replaceState(history.state, "", location.pathname + location.search);
  if (!document.body) await new Promise(resolve => document.addEventListener("DOMContentLoaded", resolve, { once: true }));
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;top:16px;right:16px;z-index:2147483647;max-width:360px";
  const root = host.attachShadow({ mode: "closed" });
  const panel = document.createElement("div");
  panel.style.cssText = "background:#fff;color:#182126;border:1px solid #bcc7c4;border-radius:12px;padding:16px;box-shadow:0 4px 24px #0003;font:14px/1.6 system-ui,sans-serif";
  const title = document.createElement("strong");
  title.textContent = "连接本机 Magpie · 0.3.2";
  const text = document.createElement("p");
  const consentText = "允许把此标签页的章鱼社区登录会话交给本机 Magpie？本次授权有效期 10 分钟。";
  text.textContent = startupError || consentText;
  const connect = document.createElement("button");
  connect.textContent = startupError ? "重试连接" : "授权连接";
  connect.style.cssText = "background:#215b48;color:white;border:0;border-radius:6px;padding:8px 14px;cursor:pointer;font:inherit";
  const cancel = document.createElement("button");
  cancel.textContent = "取消";
  cancel.style.cssText = "margin-left:12px;background:none;border:0;color:#444;cursor:pointer;font:inherit";
  panel.append(title, text, connect, cancel);
  root.append(panel);
  document.body.append(host);
  let consented = state.consented === true, busy = false, completed = false;
  const started = Date.now();
  const check = async () => {
    if (busy || completed) return;
    if (Date.now() - started > 10 * 60_000) { completed = true; clearInterval(timer); text.textContent = "连接已过期，请返回 Magpie 重新登录。"; return; }
    if (!consented) return;
    busy = true;
    text.textContent = "正在读取当前社区登录状态…";
    try {
      const response = await fetch("/api/session", { credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(12_000) });
      if (!response.ok) throw Error(`社区登录状态读取失败 [PAGE_SESSION / HTTP ${response.status}]，请刷新原站后重新授权。`);
      const session = await response.json().catch(() => { throw Error("社区未返回有效登录数据 [PAGE_SESSION_INVALID]，请刷新原站后重新授权。"); });
      if (!session?.user?.id) { text.textContent = "已授权。请在此标签页完成章鱼社区登录，插件会自动连接。"; return; }
      text.textContent = "正在把登录会话交给本机 Magpie 校验，请稍候…";
      const answer = await send({ type: "ready", userId: String(session.user.id) });
      if (answer?.ok) { completed = true; clearInterval(timer); text.textContent = "Magpie 已连接，可以返回应用。此标签页可以保留或关闭。"; connect.hidden = true; cancel.textContent = "关闭提示"; }
      else { completed = true; clearInterval(timer); text.textContent = "连接已过期，请返回 Magpie 重新登录。"; }
    } catch (error) {
      consented = false;
      connect.disabled = false;
      text.textContent = error.name === "TimeoutError" || error.name === "AbortError" ? "读取社区登录状态超时 [PAGE_SESSION_TIMEOUT]，请确认原站能够正常打开后重新授权。" : error.message || "连接未完成，请重新授权。";
    } finally { busy = false; }
  };
  const timer = setInterval(() => { void check(); }, 1500);
  connect.addEventListener("click", async event => {
    if (!event.isTrusted || busy || completed) return;
    connect.disabled = true;
    if (startupError) {
      try {
        const answer = await send({ type: "begin", handoff });
        if (!answer?.pending) throw Error("连接已过期，请从 Magpie 重新开始登录。");
        startupError = "";
        history.replaceState(history.state, "", location.pathname + location.search);
        connect.textContent = "授权连接";
        text.textContent = consentText;
      } catch (error) { text.textContent = error.message || "连接未完成，请确认 Magpie 正在等待登录。"; }
      finally { connect.disabled = false; }
      return;
    }
    text.textContent = "正在连接本机 Magpie…";
    try { const answer = await send({ type: "consent" }); consented = answer?.consented === true; if (!consented) throw Error("登录请求已过期"); await check(); }
    catch { connect.disabled = false; text.textContent = "连接已过期，请从 Magpie 重新开始登录。"; }
  });
  cancel.addEventListener("click", event => {
    if (!event.isTrusted) return;
    completed = true;
    clearInterval(timer);
    if (!consented || !connect.hidden) void send({ type: "cancel" }).catch(() => {});
    host.remove();
  });
  if (consented) { connect.disabled = true; await check(); }
})().catch(() => {});
