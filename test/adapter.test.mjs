import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import plugin, { _internal } from "../index.mjs";
import { CommunitySession } from "../src/session.mjs";
import { CookieJar } from "../src/cookies.mjs";
import { CommunityClient, pointsToMicros, parseImageRequest, validateDownloadUrl, readLimited } from "../src/community.mjs";
import { RequestJournal } from "../src/journal.mjs";
import { CommunityError, errorResponse } from "../src/errors.mjs";

const ORIGIN = "https://www.zhangyuapi.com";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lS8AAAAASUVORK5CYII=";
const USER = { id: "123", accountId: "123", username: "fixture-user" };
const COOKIES = [{ name: "session", value: "test-session", domain: "www.zhangyuapi.com", path: "/", secure: true }];
const IMAGE = { model: "gpt-image-2.5", prompt: "A blue square", n: 1, size: "1024x1024" };
class MemoryJournal {
  records = new Map();
  async save(record) { this.records.set(record.requestId, structuredClone(record)); }
  async read(id) { return structuredClone(this.records.get(id)); }
}

function fixture({ version = 2, welfare = "1000", permanent = "5000", generation, query, account, groups, models, fetchExtra, options = {}, loggedIn = true } = {}) {
  const calls = [];
  const journal = new MemoryJournal();
  let logged = loggedIn;
  let needs2fa = false;
  const fetchImpl = async (input, init = {}) => {
    init.signal?.throwIfAborted();
    const url = new URL(input);
    const headers = new Headers(init.headers);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const call = { path: url.pathname, search: url.search, method: init.method || "GET", headers, body };
    calls.push(call);
    if (fetchExtra) { const response = await fetchExtra(call); if (response) return response; }
    switch (url.pathname) {
      case "/api/session": return Response.json({ user: logged ? USER : null, csrfToken: logged ? "csrf-fixture" : "guest-csrf" });
      case "/api/new-api/login": {
        if (body.password === "wrong") return Response.json({ success: false, message: "密码错误" });
        if (body.username === "2fa") { needs2fa = true; return Response.json({ success: true, data: { requires2fa: true } }, { headers: { "Set-Cookie": "login=stage1; Path=/; Secure" } }); }
        logged = true;
        return Response.json({ success: true, data: { authenticated: true } }, { headers: { "Set-Cookie": "session=logged-in; Path=/; Secure; HttpOnly" } });
      }
      case "/api/new-api/login-2fa": {
        assert.equal(needs2fa, true);
        assert.match(headers.get("cookie"), /login=stage1/);
        assert.equal(body.code, "123456");
        logged = true;
        return Response.json({ success: true, data: { authenticated: true } }, { headers: { "Set-Cookie": "session=two-factor; Path=/; Secure; HttpOnly" } });
      }
      case "/api/account/session": return Response.json({ ok: true });
      case "/api/account": return Response.json(account || { linked: true, subject: "123", walletEnabled: true, points: { enabled: true, charityPoints: welfare, permanentPoints: permanent } });
      case "/api/new-api/model-groups": return Response.json({ success: true, data: groups || { groups: [{ id: "auto" }], selectedGroup: "auto", contractVersion: version } });
      case "/api/creation/models": return Response.json(models || {
        group: "auto", contractVersion: version, ...(version === 1 ? { tokenId: 456 } : {}),
        items: [{ id: "gpt-image-2.5", name: "GPT Image 2.5", kinds: ["image"], apiFormat: "openai", protocol: "sync" }, { id: "chat-model", kinds: ["text"] }],
      });
      case "/api/creation/generate": return generation ? generation(call) : Response.json({ requestId: body.requestId, status: "succeeded", outputs: [{ b64_json: PNG }] });
      default:
        if (url.pathname.startsWith("/api/creation/requests/")) return query ? query(call) : Response.json({ requestId: decodeURIComponent(url.pathname.split("/").at(-1)), status: "succeeded", outputs: [{ b64_json: PNG }] });
        if (url.pathname === "/api/creation/media") return new Response(Buffer.from(PNG, "base64"), { headers: { "Content-Type": "image/png" } });
        throw new Error(`Unexpected fixture request: ${call.method} ${call.path}`);
    }
  };
  const session = new CommunitySession({ cookies: COOKIES, fetchImpl });
  const client = new CommunityClient(session, { journal, fetchImpl, pollIntervalMs: 0, timeoutMs: 5000, ...options });
  return { session, client, calls, journal, fetchImpl };
}

test("cookie scope, expiry, domain rejection and credential isolation", () => {
  const jar = new CookieJar(ORIGIN);
  jar.absorb(new Response("", { headers: [
    ["Set-Cookie", "session=one; Path=/; Secure; HttpOnly"],
    ["Set-Cookie", "narrow=two; Path=/api/creation; Secure"],
    ["Set-Cookie", "bad=stolen; Domain=other.example; Path=/"],
  ] }), ORIGIN + "/api/login");
  assert.equal(jar.header(ORIGIN + "/api/creation/models"), "narrow=two; session=one");
  assert.equal(jar.header(ORIGIN + "/api/creations"), "session=one");
  assert.equal(jar.header("https://cdn.example/image"), "");
  assert.equal(jar.header("http://www.zhangyuapi.com/api/creation"), "");
  assert.doesNotMatch(jar.header(ORIGIN + "/"), /bad/);
  jar.absorb(new Response("", { headers: { "Set-Cookie": "session=; Path=/; Max-Age=0" } }), ORIGIN + "/api/login");
  assert.equal(jar.header(ORIGIN + "/"), "");
});

test("session import rejects malformed input and never serializes password", async () => {
  assert.throws(() => CommunitySession.fromKey("not-a-session"), { code: "COMMUNITY_LOGIN_REQUIRED" });
  assert.throws(() => CookieJar.fromHeader(ORIGIN, "evil\r\nheader: injection"));
  const f = fixture({ loggedIn: false });
  await f.session.login({ username: "fixture-user", password: "test-only-secret" });
  assert.equal(f.session.user.id, "123");
  assert.match(f.session.key(), /logged-in/);
  assert.doesNotMatch(f.session.key(), /test-only-secret|password|csrf-fixture/);
  assert.ok(f.calls.every(call => call.path !== "/api/creation/generate"));
});

test("password login supports required two-factor step with its cookie", async () => {
  const f = fixture({ loggedIn: false });
  await f.session.login({ username: "2fa", password: "test-only-secret", otp: "123456" });
  assert.match(f.session.key(), /two-factor/);
  const noOtp = fixture({ loggedIn: false });
  await assert.rejects(noOtp.session.login({ username: "2fa", password: "test-only-secret" }), { code: "TWO_FACTOR_REQUIRED" });
});

test("bad login is reported without trying generation", async () => {
  const f = fixture({ loggedIn: false });
  await assert.rejects(f.session.login({ username: "fixture-user", password: "wrong" }), /密码错误/);
  assert.ok(f.calls.every(call => call.path !== "/api/creation/generate"));
});

test("Zhangyu account-session mode permits a missing CSRF token and still verifies the remote user", async () => {
  const f = fixture({ fetchExtra: call => call.path === "/api/session" ? Response.json({ user: USER, authentication: "zhangyu", accountUrl: "/account", accountSyncRequired: false }) : null });
  const info = await f.client.inspect();
  assert.equal(f.session.user.id, USER.id);
  assert.equal(f.session.csrfToken, "");
  assert.equal(info.generationSubmitted, false);
  assert.deepEqual(info.models.map(row => row.id), ["gpt-image-2.5"]);
  assert.ok(f.calls.every(call => call.method === "GET"));
  // Match the site's optional-token behavior for a session-backed mutation.
  await f.session.json("/api/account/session", { method: "POST", body: {} });
  const call = f.calls.at(-1);
  assert.equal(call.headers.get("origin"), ORIGIN);
  assert.equal(call.headers.get("referer"), ORIGIN + "/create");
  assert.equal(call.headers.get("x-new-api-user"), USER.accountId);
  assert.equal(call.headers.get("x-csrf-token"), null);
  assert.equal(call.headers.get("authorization"), null);
  assert.match(call.headers.get("cookie"), /session=test-session/);
  assert.ok(f.calls.every(call => call.path !== "/api/creation/generate"));
});

test("optional CSRF support keeps supplied tokens and rejects guests or unknown tokenless protocols", async () => {
  const withToken = fixture({ fetchExtra: call => call.path === "/api/session" ? Response.json({ user: USER, authentication: "zhangyu", csrfToken: "present-token" }) : null });
  await withToken.session.refresh();
  await withToken.session.json("/api/account/session", { method: "POST", body: {} });
  assert.equal(withToken.calls.at(-1).headers.get("x-csrf-token"), "present-token");
  for (const user of [null, {}]) {
    const guest = fixture({ fetchExtra: call => call.path === "/api/session" ? Response.json({ user, authentication: "zhangyu" }) : null });
    await assert.rejects(guest.session.refresh(undefined, { sync: false }), { code: "COMMUNITY_LOGIN_EXPIRED" });
    assert.equal(guest.session.user, null);
  }
  const unknown = fixture({ fetchExtra: call => call.path === "/api/session" ? Response.json({ user: USER, authentication: "unknown" }) : null });
  await assert.rejects(unknown.session.refresh(), { code: "COMMUNITY_CSRF_MISSING", status: 409 });
  assert.equal(unknown.session.user, null);
});

test("inspection only reads session, wallet and image catalog", async () => {
  const f = fixture();
  const info = await f.client.inspect();
  assert.equal(info.generationSubmitted, false);
  assert.equal(info.welfarePoints, "1000");
  assert.deepEqual(info.models.map(row => row.id), ["gpt-image-2.5"]);
  assert.ok(f.calls.every(call => call.method === "GET"));
  assert.equal(f.journal.records.size, 0);
});

test("V2 generation sends community contract, CSRF and session, never API authorization", async () => {
  const f = fixture();
  const result = await f.client.generate(IMAGE);
  const submissions = f.calls.filter(call => call.path === "/api/creation/generate");
  assert.equal(submissions.length, 1);
  const call = submissions[0];
  assert.equal(call.body.contractVersion, 2);
  assert.equal(call.body.group, "auto");
  assert.equal(call.body.kind, "image");
  assert.equal(call.body.prompt, IMAGE.prompt);
  assert.equal(call.headers.get("x-csrf-token"), "csrf-fixture");
  assert.equal(call.headers.get("x-new-api-user"), "123");
  assert.equal(call.headers.get("x-new-api-token"), null);
  assert.equal(call.headers.get("authorization"), null);
  assert.match(call.headers.get("cookie"), /session=test-session/);
  assert.equal(result.data[0].b64_json, PNG);
  assert.equal(f.journal.records.get(result._community.request_id).status, "downloaded");
});

test("V1 uses the community-prepared group token instead of API Key", async () => {
  const f = fixture({ version: 1 });
  await f.client.generate(IMAGE);
  const models = f.calls.find(call => call.path === "/api/creation/models");
  assert.equal(models.method, "POST");
  assert.deepEqual(models.body, { group: "auto" });
  const call = f.calls.find(call => call.path === "/api/creation/generate");
  assert.equal(call.headers.get("x-new-api-token"), "456");
  assert.equal(call.headers.get("x-new-api-group"), "auto");
  assert.equal(call.body.contractVersion, undefined);
});

test("image parameters use the community schema and retain exact dimensions", async () => {
  const f = fixture();
  await f.client.generate({ ...IMAGE, size: "1536x1024", quality: "high", background: "transparent", output_format: "webp", output_compression: "80", resolution: "2K" });
  const body = f.calls.find(call => call.path === "/api/creation/generate").body;
  assert.equal(body.exactSize, true);
  assert.equal(body.aspect_ratio, "3:2");
  assert.deepEqual(body.imageOptions, {
    seed: "", resolution: "2k", quality: "high", imageOutputFormat: "webp",
    imageBackground: "transparent", imageOutputCompression: 80, imageResponseFormat: "url",
    imageStream: false, imagePartialImages: 1,
  });
  const auto = await f.client.build({ ...IMAGE, size: "auto" }, []);
  assert.equal(auto.payload.aspect_ratio, "auto");
  assert.equal(auto.payload.exactSize, undefined);
  const tier = await f.client.build({ ...IMAGE, size: "4K" }, []);
  assert.equal(tier.payload.imageOptions.resolution, "4k");
  const ratio = await f.client.build({ ...IMAGE, size: "16:9" }, []);
  assert.equal(ratio.payload.aspect_ratio, "16:9");
  assert.equal(ratio.payload.size, "auto");
});

test("unsupported image parameters stop before any paid submission", async () => {
  const f = fixture();
  for (const extra of [{ complexity: "high" }, { quality: "unknown" }, { output_compression: 101 }, { size: "0x1024" }, { resolution: "8K" }]) {
    await assert.rejects(f.client.generate({ ...IMAGE, ...extra }));
  }
  assert.ok(f.calls.every(call => call.path !== "/api/creation/generate"));
});

test("zero welfare stops before submission even if permanent points exist", async () => {
  const f = fixture({ welfare: "0", permanent: "999999" });
  await assert.rejects(f.client.generate(IMAGE), { code: "WELFARE_POINTS_LOW" });
  assert.ok(f.calls.every(call => call.path !== "/api/creation/generate"));
  assert.equal(f.journal.records.size, 0);
});

test("fractional welfare threshold comparison is exact", async () => {
  assert.equal(pointsToMicros("1.000001"), 1000001n);
  const f = fixture({ welfare: "1.000001", options: { minimumWelfarePoints: "1.000002" } });
  await assert.rejects(f.client.generate(IMAGE), { code: "WELFARE_POINTS_LOW" });
  assert.throws(() => pointsToMicros("NaN"));
  assert.throws(() => pointsToMicros("1.0000001"));
});

test("account mismatch and malformed model contract fail closed", async () => {
  const f = fixture({ account: { linked: true, subject: "999", walletEnabled: true } });
  await assert.rejects(f.client.generate(IMAGE), { code: "ACCOUNT_MISMATCH" });
  const g = fixture({ models: { contractVersion: 2, group: "other", items: [] } });
  await assert.rejects(g.client.generate(IMAGE), { code: "CONTRACT_MISMATCH" });
  const h = fixture({ groups: { groups: [{ id: "auto" }], contractVersion: 3 } });
  await assert.rejects(h.client.generate(IMAGE), { code: "CONTRACT_MISMATCH" });
  assert.ok([...f.calls, ...g.calls, ...h.calls].every(call => call.path !== "/api/creation/generate"));
});

test("unknown models and invalid counts never submit", async () => {
  const f = fixture();
  await assert.rejects(f.client.generate({ ...IMAGE, model: "unlisted" }), { code: "MODEL_NOT_AVAILABLE" });
  await assert.rejects(f.client.generate({ ...IMAGE, n: 20 }));
  assert.ok(f.calls.every(call => call.path !== "/api/creation/generate"));
});

test("SSE result is parsed even when frames split across chunks", async () => {
  const f = fixture({ generation: call => {
    const text = `data: ${JSON.stringify({ type: "accepted", requestId: call.body.requestId })}\r\n\r\ndata: ${JSON.stringify({ type: "result", requestId: call.body.requestId, status: "succeeded", outputs: [{ b64_json: PNG }] })}\n\n`;
    return new Response(new ReadableStream({ start(controller) {
      const encoded = new TextEncoder().encode(text);
      controller.enqueue(encoded.slice(0, 8)); controller.enqueue(encoded.slice(8, 50)); controller.enqueue(encoded.slice(50)); controller.close();
    } }), { headers: { "content-type": "text/event-stream" } });
  } });
  const result = await f.client.generate(IMAGE);
  assert.equal(result.data[0].b64_json, PNG);
});

test("pending response polls existing request and never resubmits", async () => {
  const f = fixture({ generation: call => Response.json({ requestId: call.body.requestId, status: "pending", upstreamId: "upstream_1", protocol: "async", tokenId: 777 }) });
  await f.client.generate(IMAGE);
  const query = f.calls.find(call => call.path.startsWith("/api/creation/requests/"));
  assert.match(query.search, /upstreamId=upstream_1/);
  assert.match(query.search, /tokenId=777/);
  assert.equal(f.calls.filter(call => call.path === "/api/creation/generate").length, 1);
});

test("connection loss after submission recovers using the same request ID", async () => {
  const f = fixture({ generation: () => { throw new TypeError("connection reset"); } });
  const result = await f.client.generate(IMAGE);
  assert.equal(result.data[0].b64_json, PNG);
  assert.equal(f.calls.filter(call => call.path === "/api/creation/generate").length, 1);
  assert.equal(f.calls.filter(call => call.path.startsWith("/api/creation/requests/")).length, 1);
});

test("malformed SSE after acceptance queries rather than assuming rejection", async () => {
  const f = fixture({ generation: call => new Response(`data: ${JSON.stringify({ type: "accepted", requestId: call.body.requestId })}\n\ndata: bad json\n\n`, { headers: { "Content-Type": "text/event-stream" } }) });
  const result = await f.client.generate(IMAGE);
  assert.equal(result.data[0].b64_json, PNG);
  assert.equal(f.calls.filter(call => call.path === "/api/creation/generate").length, 1);
});

test("uncertain submission preserves task and returns non-retryable 409", async () => {
  const f = fixture({ generation: () => { throw new Error("connection lost"); }, query: () => Response.json({ error: "not found" }, { status: 404 }) });
  let captured;
  await assert.rejects(f.client.generate(IMAGE), error => { captured = error; return error.code === "SUBMISSION_UNCERTAIN" && error.submitted && !!error.requestId; });
  const response = errorResponse(captured);
  assert.equal(response.status, 409);
  const errorBody = (await response.json()).error;
  assert.equal(errorBody.request_id, captured.requestId);
  assert.ok(errorBody.message.includes(captured.requestId));
  assert.equal(f.journal.records.get(captured.requestId).status, "submission_uncertain");
  assert.equal(f.calls.filter(call => call.path === "/api/creation/generate").length, 1);
});

test("explicit notAccepted response is recorded as rejected without retry", async () => {
  const f = fixture({ generation: () => Response.json({ error: "服务繁忙", notAccepted: true, errorCode: "MODEL_BUSY" }, { status: 429 }) });
  await assert.rejects(f.client.generate(IMAGE), { code: "MODEL_BUSY" });
  assert.equal([...f.journal.records.values()][0].status, "rejected");
  assert.ok(f.calls.every(call => !call.path.startsWith("/api/creation/requests/")));
});

test("resume reads an existing task without a generation POST", async () => {
  const f = fixture();
  const id = "11111111-2222-4333-8444-555555555555";
  await f.journal.save({ requestId: id, accountId: "123", model: IMAGE.model, status: "submission_uncertain", createdAt: Date.now() });
  const result = await f.client.resume(id);
  assert.equal(result._community.request_id, id);
  assert.ok(f.calls.every(call => call.path !== "/api/creation/generate"));
  await f.journal.save({ requestId: id, accountId: "different-account" });
  await assert.rejects(f.client.resume(id), /另一个社区账号/);
});

test("remote image fetch receives no community secrets", async () => {
  let headers;
  const f = fixture({
    generation: call => Response.json({ requestId: call.body.requestId, status: "succeeded", outputs: [{ url: "https://cdn.example/image.png" }] }),
    options: { validateRemote: async () => {}, fetchImpl: async (_url, init) => { headers = new Headers(init.headers); return new Response(Buffer.from(PNG, "base64"), { headers: { "Content-Type": "image/png" } }); } },
  });
  await f.client.generate(IMAGE);
  assert.equal(headers.get("cookie"), null);
  assert.equal(headers.get("authorization"), null);
  assert.equal(headers.get("x-csrf-token"), null);
});

test("failed image download preserves recoverable ID", async () => {
  const f = fixture({ generation: call => Response.json({ requestId: call.body.requestId, status: "succeeded", outputs: [] }) });
  let task;
  await assert.rejects(f.client.generate(IMAGE), error => { task = error.requestId; return error.code === "IMAGE_DOWNLOAD_FAILED"; });
  assert.equal(f.journal.records.get(task).status, "download_failed");
  assert.equal((await f.client.resume(task)).data[0].b64_json, PNG);
  assert.equal(f.calls.filter(call => call.path === "/api/creation/generate").length, 1);
});

test("authenticated redirects never forward cookies to a different host", async () => {
  const f = fixture({ fetchExtra: call => call.path === "/api/session" ? new Response(null, { status: 302, headers: { Location: "https://other.example/steal" } }) : null });
  await assert.rejects(f.session.refresh(), { code: "COMMUNITY_LOGIN_EXPIRED" });
  assert.equal(f.calls.length, 1);
});

test("JSON reference and multipart reference requests are normalized", async () => {
  const parsed = await parseImageRequest("https://adapter.invalid/v1/images/edits", {
    method: "POST", body: JSON.stringify({ ...IMAGE, images: [{ image_url: `data:image/png;base64,${PNG}` }] }),
  });
  assert.equal(parsed.references.length, 1);
  const form = new FormData();
  form.set("model", IMAGE.model); form.set("prompt", IMAGE.prompt); form.set("n", "1");
  form.set("image", new Blob([Buffer.from(PNG, "base64")], { type: "image/png" }), "fixture.png");
  const request = new Request("https://adapter.invalid/v1/images/edits", { method: "POST", body: form });
  const multipart = await parseImageRequest(request.url, { method: "POST", headers: request.headers, body: await request.arrayBuffer() });
  assert.equal(multipart.references[0], `data:image/png;base64,${PNG}`);
  const f = fixture();
  await f.client.generate(multipart.body, multipart.references);
  assert.equal(f.calls.find(call => call.path === "/api/creation/generate").body.referenceUrls.length, 1);
});

test("standard fetch Request and URL objects are supported", async () => {
  const parsed = await parseImageRequest(new Request("https://adapter.invalid/v1/images/generations", { method: "POST", body: JSON.stringify(IMAGE) }));
  assert.equal(parsed.body.prompt, IMAGE.prompt);
  const models = await parseImageRequest(new URL("https://adapter.invalid/v1/models"));
  assert.equal(models.operation, "models");
});

test("unsupported endpoint, mask and unsafe downloads fail without network access", async () => {
  await assert.rejects(parseImageRequest("https://adapter.invalid/v1/chat/completions", { method: "POST", body: "{}" }), { code: "UNSUPPORTED_ENDPOINT" });
  await assert.rejects(parseImageRequest("https://adapter.invalid/v1/images/edits", { method: "POST", body: JSON.stringify({ ...IMAGE, mask: "x" }) }));
  for (const address of ["https://127.0.0.1/image", "https://[::1]/image", "https://10.0.0.1/x", "http://public.example/image", "https://localhost/image"]) await assert.rejects(validateDownloadUrl(address));
  await assert.rejects(readLimited(new Response("long", { headers: { "Content-Length": "1000" } }), 10), { code: "IMAGE_TOO_LARGE" });
});

test("already cancelled requests never submit", async () => {
  const f = fixture();
  await assert.rejects(f.client.generate(IMAGE, [], AbortSignal.abort()));
  assert.ok(f.calls.every(call => call.path !== "/api/creation/generate"));
});

test("plugin manifest, actual image models and option validation", async () => {
  const hooks = await plugin.server({});
  const cfg = {};
  await hooks.config(cfg);
  assert.equal(cfg.provider["zhangyu-community"].npm, "@ai-sdk/openai-compatible");
  assert.deepEqual(cfg.provider["zhangyu-community"].models, {});
  assert.equal(hooks.auth.methods[0].type, "oauth");
  assert.equal(hooks.auth.methods.find(method => method.prompts?.some(prompt => prompt.key === "password")).prompts[1].type, "password");
  assert.equal(hooks.auth.maxConcurrency, 1);
  const models = _internal.listedModels([{ id: "gpt-image-2.5" }]);
  assert.deepEqual(models["gpt-image-2.5"].modalities.output, ["image"]);
  assert.equal(models["gpt-image-2.5"].free, undefined);
  assert.throws(() => _internal.normalizeOptions({ origin: "https://other.example" }));
  assert.throws(() => _internal.normalizeOptions({ requireWelfarePoints: "false" }));
  assert.throws(() => _internal.normalizeOptions({ maxImages: 100 }));
  const unsigned = await hooks.auth.loader(async () => null);
  assert.deepEqual(unsigned, {});
});

test("native loader rejects unrelated requests without any upstream call", async () => {
  const hooks = await plugin.server({});
  const key = JSON.stringify({ schema: 1, cookies: COOKIES });
  const loader = await hooks.auth.loader(async () => ({ type: "api", key }));
  const response = await loader.fetch("https://zhangyu-community.invalid/v1/chat/completions", { method: "POST", body: "{}" });
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error.code, "UNSUPPORTED_ENDPOINT");
});

test("native plugin model discovery and loader round-trip use mocked community only", async t => {
  const base = resolve(tmpdir());
  const folder = await mkdtemp(join(base, "zhangyu-adapter-test-"));
  const previousFetch = globalThis.fetch;
  const previousConfig = process.env.XDG_CONFIG_HOME;
  t.after(async () => {
    globalThis.fetch = previousFetch;
    if (previousConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousConfig;
    const checked = resolve(folder);
    assert.ok(checked.startsWith(base + sep) && checked.includes("zhangyu-adapter-test-"));
    await rm(checked, { recursive: true, force: true });
  });
  process.env.XDG_CONFIG_HOME = folder;
  const f = fixture();
  globalThis.fetch = f.fetchImpl;
  const hooks = await plugin.server({});
  const auth = { type: "api", key: JSON.stringify({ schema: 1, cookies: COOKIES }) };
  const models = await hooks.provider.models({ models: {} }, { auth });
  assert.ok(models[IMAGE.model]);
  const loader = await hooks.auth.loader(async () => auth);
  const list = await loader.fetch("https://zhangyu-community.invalid/v1/models");
  assert.equal((await list.json()).data[0].id, IMAGE.model);
  const response = await loader.fetch("https://zhangyu-community.invalid/v1/images/generations", { method: "POST", body: JSON.stringify(IMAGE) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data[0].b64_json, PNG);
  assert.equal(f.calls.filter(call => call.path === "/api/creation/generate").length, 1);
});

test("journal persists only task metadata and refuses path traversal", async t => {
  const base = resolve(tmpdir());
  const folder = await mkdtemp(join(base, "zhangyu-adapter-test-"));
  t.after(async () => {
    const checked = resolve(folder);
    assert.ok(checked.startsWith(base + sep) && checked.includes("zhangyu-adapter-test-"));
    await rm(checked, { recursive: true, force: true });
  });
  const journal = new RequestJournal(folder);
  const id = "11111111-2222-4333-8444-555555555555";
  await journal.save({ requestId: id, model: IMAGE.model, accountId: "123", prompt: "private prompt", cookie: "private cookie", password: "private password" });
  const raw = await readFile(journal.path(id), "utf8");
  assert.doesNotMatch(raw, /private|prompt|cookie|password/);
  await journal.save({ requestId: id, status: "downloaded" });
  assert.equal((await journal.read(id)).status, "downloaded");
  assert.throws(() => journal.path("../../escape"));
});
