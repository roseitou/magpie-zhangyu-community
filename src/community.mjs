import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { setTimeout as pause } from "node:timers/promises";
import { CommunityError, errorMessage } from "./errors.mjs";
import { RequestJournal } from "./journal.mjs";

const MAX_FILE = 32 * 1024 * 1024;
const MAX_BODY = 27 * 1024 * 1024;
const TERMINAL_FAILURES = new Set(["failed", "error", "indeterminate", "save_failed", "expired"]);

// Field names come from the community's image-options schema, not /v1/images.
function imageParameters(body) {
  for (const key of ["complexity", "moderation"]) {
    if (body[key] !== undefined && body[key] !== "") throw new CommunityError(`社区当前图片协议不支持 ${key}，已停止提交。`);
  }
  const imageOptions = {
    seed: "", resolution: "auto", quality: "auto", imageOutputFormat: "png",
    imageBackground: "auto", imageOutputCompression: 100, imageResponseFormat: "url",
    imageStream: false, imagePartialImages: 1,
  };
  for (const [input, output, allowed] of [
    ["quality", "quality", ["auto", "low", "medium", "high", "xhigh", "max"]],
    ["background", "imageBackground", ["auto", "opaque", "transparent"]],
    ["output_format", "imageOutputFormat", ["png", "jpeg", "webp"]],
    ["style", "style", ["natural", "vivid"]],
  ]) {
    if (body[input] === undefined || body[input] === "") continue;
    if (!allowed.includes(body[input])) throw new CommunityError(`社区不支持所选 ${input} 参数。`);
    imageOptions[output] = body[input];
  }
  if (body.output_compression !== undefined) {
    const value = Number(body.output_compression);
    if (!Number.isInteger(value) || value < 0 || value > 100) throw new CommunityError("图片压缩质量须为 0–100 的整数。");
    imageOptions.imageOutputCompression = value;
  }
  if (body.resolution !== undefined && body.resolution !== "") {
    const value = String(body.resolution).toLowerCase();
    if (!["auto", "1k", "2k", "4k"].includes(value)) throw new CommunityError("社区分辨率须为 auto、1K、2K 或 4K。");
    imageOptions.resolution = value;
  }
  let size = body.size || "auto";
  let ratio = body.aspect_ratio || "auto";
  if (typeof size !== "string" || !/^(?:auto|[1-9]\d{0,4}x[1-9]\d{0,4}|[124][kK]|[1-9]\d{0,2}:[1-9]\d{0,2})$/.test(size)) throw new CommunityError("图片尺寸格式应为 auto、宽x高、比例或 1K/2K/4K。");
  if (typeof ratio !== "string" || !/^(?:auto|[1-9]\d{0,2}:[1-9]\d{0,2})$/.test(ratio)) throw new CommunityError("图片比例格式无效。");
  if (/^[124][kK]$/.test(size)) {
    imageOptions.resolution = size.toLowerCase();
    size = "auto";
  } else if (size.includes(":")) {
    ratio = size;
    size = "auto";
  }
  const dimensions = /^(\d+)x(\d+)$/.exec(size);
  if (dimensions) {
    const gcd = (a, b) => b ? gcd(b, a % b) : a;
    const [w, h] = dimensions.slice(1).map(Number);
    const divisor = gcd(w, h);
    ratio = w / divisor <= 999 && h / divisor <= 999 ? `${w / divisor}:${h / divisor}`
      : ["1:1", "3:2", "2:3", "16:9", "9:16", "4:3", "3:4", "21:9"].reduce((best, next) => {
        const distance = value => { const [a, b] = value.split(":").map(Number); return Math.abs(Math.log(w / h / (a / b))); };
        return distance(next) < distance(best) ? next : best;
      });
  }
  return { size, aspect_ratio: ratio, ...(dimensions ? { exactSize: true } : {}), imageOptions };
}

export function pointsToMicros(value) {
  if (typeof value !== "string" || !/^\d{1,18}(?:\.\d{1,6})?$/.test(value)) {
    throw new CommunityError("社区返回的积分金额无效，已停止提交。", { code: "INVALID_WALLET" });
  }
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
}

export async function readLimited(response, limit = MAX_FILE) {
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel().catch(() => {});
    throw new CommunityError("社区返回的文件超过大小上限。", { status: 409, code: "IMAGE_TOO_LARGE" });
  }
  const chunks = [];
  let length = 0;
  const reader = response.body?.getReader();
  if (!reader) throw new CommunityError("社区返回了空文件。", { status: 409 });
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      length += item.value.byteLength;
      if (length > limit) throw new CommunityError("社区返回的文件超过大小上限。", { status: 409, code: "IMAGE_TOO_LARGE" });
      chunks.push(Buffer.from(item.value));
    }
  } catch (error) { await reader.cancel().catch(() => {}); throw error; }
  finally { reader.releaseLock(); }
  return Buffer.concat(chunks);
}

export async function* events(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new CommunityError("社区返回了空事件流。", { status: 409 });
  const decoder = new TextDecoder();
  let pending = "";
  const parse = block => {
    const data = block.split(/\r?\n/).filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).replace(/^ /, "")).join("\n");
    if (!data || data === "[DONE]") return null;
    try { return JSON.parse(data); }
    catch { throw new CommunityError("社区事件流格式无效；请查询原任务。", { status: 409, code: "INVALID_EVENT_STREAM" }); }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      pending += done ? decoder.decode() : decoder.decode(value, { stream: true });
      // A single result event may contain a base64 image.
      if (pending.length > MAX_FILE * 1.5) throw new CommunityError("社区事件流超过大小上限。", { status: 409 });
      for (;;) {
        const match = /\r?\n\r?\n/.exec(pending);
        if (!match) break;
        const event = parse(pending.slice(0, match.index));
        pending = pending.slice(match.index + match[0].length);
        if (event) yield event;
      }
      if (done) { if (pending.trim()) { const event = parse(pending); if (event) yield event; } break; }
    }
  } catch (error) { await reader.cancel().catch(() => {}); throw error; }
  finally { reader.releaseLock(); }
}

function isPrivateAddress(address) {
  const lower = address.toLowerCase();
  if (lower.includes(":")) {
    if (lower.startsWith("::ffff:")) {
      const tail = lower.slice(7);
      if (tail.includes(".")) return isPrivateAddress(tail);
      return true;
    }
    return lower === "::" || lower === "::1" || lower.startsWith("fc") || lower.startsWith("fd")
      || lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")
      || lower.startsWith("ff") || lower.startsWith("2001:db8:");
  }
  const [a, b] = address.split(".").map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
    || (a === 198 && (b === 18 || b === 19));
}

export async function validateDownloadUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new CommunityError("社区返回了无效的图片地址。", { status: 409 }); }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) {
    throw new CommunityError("只允许读取公开 HTTPS 图片地址。", { status: 409, code: "UNSAFE_IMAGE_URL" });
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || /\.(?:localhost|local|internal)$/.test(host)) throw new CommunityError("拒绝读取本地网络地址。", { status: 409 });
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (!addresses.length || addresses.some(item => isPrivateAddress(item.address))) throw new CommunityError("拒绝读取本地或私有网络地址。", { status: 409 });
  return url;
}

export async function parseImageRequest(input, init = {}) {
  if (input instanceof Request) {
    init = { method: input.method, headers: input.headers, signal: input.signal,
      ...(input.method !== "GET" && input.method !== "HEAD" && init.body === undefined ? { body: await input.arrayBuffer() } : {}), ...init };
  }
  const method = (init.method || "GET").toUpperCase();
  const path = new URL(typeof input === "string" || input instanceof URL ? input : input.url).pathname;
  if (method === "GET" && path.endsWith("/models")) return { operation: "models" };
  if (method !== "POST" || !/\/images\/(generations|edits)$/.test(path)) {
    throw new CommunityError("此提供方只支持社区图片生成和改图。", { status: 404, code: "UNSUPPORTED_ENDPOINT" });
  }
  const headers = new Headers(init.headers);
  let body;
  const references = [];
  if (headers.get("content-type")?.includes("multipart/form-data")) {
    const form = await new Request("https://adapter.invalid/", { method: "POST", headers, body: init.body, duplex: "half" }).formData();
    body = {};
    for (const [key, value] of form.entries()) {
      if (typeof value !== "string") {
        if (!/^image(?:\[\d*\])?$/.test(key)) throw new CommunityError("暂不支持遮罩或其他上传字段。");
        if (!value.type.startsWith("image/") || value.size > MAX_FILE) throw new CommunityError("参考图必须是 32 MB 以内的图片。");
        references.push(`data:${value.type};base64,${Buffer.from(await value.arrayBuffer()).toString("base64")}`);
      } else body[key] = value;
    }
  } else {
    try { body = typeof init.body === "string" ? JSON.parse(init.body) : JSON.parse(Buffer.from(init.body ?? "").toString("utf8")); }
    catch { throw new CommunityError("图片请求不是有效 JSON。"); }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new CommunityError("图片请求必须是对象。");
  if (body.mask || body.stream === true || body.partial_images) throw new CommunityError("此适配器暂不支持遮罩或客户端图片流。");
  for (const image of [...(Array.isArray(body.images) ? body.images : []), ...(body.image ? [body.image] : [])]) {
    const url = typeof image === "string" ? image : image?.image_url?.url ?? image?.image_url ?? image?.url;
    if (typeof url !== "string" || !/^(data:image\/[\w.+-]+;base64,|https:\/\/)/.test(url)) throw new CommunityError("参考图必须为 HTTPS 图片或图片 data URL。");
    if (url.startsWith("https:")) await validateDownloadUrl(url);
    references.push(url);
  }
  if (references.length > 16) throw new CommunityError("一次最多支持 16 张参考图。");
  return { operation: "image", body, references };
}

export class CommunityClient {
  constructor(session, {
    group, requireWelfarePoints = true, minimumWelfarePoints = "1", maxImages = 4,
    timeoutMs = 1_800_000, pollIntervalMs = 3000, journal = new RequestJournal(),
    fetchImpl = globalThis.fetch, validateRemote = validateDownloadUrl,
  } = {}) {
    this.session = session;
    this.options = { group, requireWelfarePoints, minimumWelfarePoints: String(minimumWelfarePoints), maxImages, timeoutMs, pollIntervalMs };
    pointsToMicros(this.options.minimumWelfarePoints);
    this.journal = journal;
    this.fetchImpl = fetchImpl;
    this.validateRemote = validateRemote;
    this.catalog = null;
  }

  async account(signal) {
    const data = await this.session.json("/api/account", { signal });
    const expected = String(this.session.user.accountId || this.session.user.id);
    if (!data.linked || String(data.subject) !== expected) throw new CommunityError("社区账号关联不匹配，已停止提交。", { status: 403, code: "ACCOUNT_MISMATCH" });
    if (!data.walletEnabled || data.points?.enabled !== true) throw new CommunityError("社区积分钱包未启用，已停止提交。", { code: "WALLET_UNAVAILABLE" });
    pointsToMicros(data.points.charityPoints);
    pointsToMicros(data.points.permanentPoints);
    return data.points;
  }

  async models(signal, { refresh = false } = {}) {
    if (!this.session.user) await this.session.refresh(signal);
    if (!refresh && this.catalog && Date.now() - this.catalog.fetchedAt < 60_000) return this.catalog;
    const envelope = await this.session.json("/api/new-api/model-groups", { signal });
    const groups = envelope.data ?? envelope;
    if (groups.contractVersion !== undefined && ![1, 2].includes(groups.contractVersion)) throw new CommunityError("社区模型协议版本已变化，已停止提交。", { status: 409, code: "CONTRACT_MISMATCH" });
    if (!Array.isArray(groups.groups) || !groups.groups.length) throw new CommunityError("社区没有返回可用模型分组。", { code: "NO_MODEL_GROUPS" });
    const wanted = this.options.group;
    const group = wanted || groups.selectedGroup || (groups.groups.some(g => g.id === "auto") ? "auto" : groups.groups[0].id);
    if (!groups.groups.some(item => item.id === group)) throw new CommunityError("指定的社区模型分组不可用。", { code: "GROUP_UNAVAILABLE" });
    const version = groups.contractVersion === 2 ? 2 : 1;
    const path = "/api/creation/models" + (version === 2 ? "?group=" + encodeURIComponent(group) : "");
    const result = await this.session.json(path, {
      ...(version === 1 ? { method: "POST", body: { group } } : {}), signal,
    });
    const rows = result.items ?? result.data;
    if (result.prepared === false || !Array.isArray(rows)) throw new CommunityError("社区模型分组尚未就绪，请稍后刷新。", { status: 409, code: "MODELS_NOT_READY" });
    if (version === 2 && (result.contractVersion !== 2 || result.group !== group)) {
      throw new CommunityError("社区模型分组协议已变化，未继续提交。", { status: 409, code: "CONTRACT_MISMATCH" });
    }
    if (version === 1 && (!Number.isSafeInteger(result.tokenId) || result.tokenId <= 0)) {
      throw new CommunityError("社区没有返回旧版协议所需的分组令牌。", { code: "GROUP_TOKEN_MISSING" });
    }
    const items = rows.filter(row => row && typeof row.id === "string"
      && (row.configuredKind ? row.configuredKind === "image" : Array.isArray(row.kinds) && row.kinds.includes("image")));
    this.catalog = { items, group, contractVersion: version, tokenId: version === 1 ? result.tokenId : null, fetchedAt: Date.now() };
    return this.catalog;
  }

  async inspect(signal) {
    await this.session.refresh(signal);
    const wallet = await this.account(signal);
    const catalog = await this.models(signal, { refresh: true });
    return {
      authenticated: true, account: String(this.session.user.name || this.session.user.username || this.session.user.id),
      group: catalog.group, contractVersion: catalog.contractVersion,
      welfarePoints: wallet.charityPoints, permanentPoints: wallet.permanentPoints,
      models: catalog.items.map(row => ({ id: row.id, name: row.name || row.id })),
      billing: "社区福利优先；服务端仍可能使用永久积分。", generationSubmitted: false,
    };
  }

  async build(body, references, signal) {
    if (typeof body.model !== "string" || !body.model.trim() || typeof body.prompt !== "string" || !body.prompt.trim()) throw new CommunityError("必须选择社区模型并填写提示词。");
    const n = body.n === undefined ? 1 : Number(body.n);
    if (!Number.isInteger(n) || n < 1 || n > this.options.maxImages) throw new CommunityError(`单次图片数量必须在 1–${this.options.maxImages} 之间。`);
    await this.session.refresh(signal);
    const wallet = await this.account(signal);
    if (this.options.requireWelfarePoints && pointsToMicros(wallet.charityPoints) < pointsToMicros(this.options.minimumWelfarePoints)) {
      throw new CommunityError(`福利积分低于提交阈值 ${this.options.minimumWelfarePoints}，已停止；不会切换到 API Key 通道。`, { status: 402, code: "WELFARE_POINTS_LOW" });
    }
    const catalog = await this.models(signal);
    const model = catalog.items.find(item => item.id === body.model);
    if (!model) throw new CommunityError("该模型不在当前社区图片模型列表中。", { status: 404, code: "MODEL_NOT_AVAILABLE" });
    const payload = {
      kind: "image", model: model.id, prompt: body.prompt.trim(), n,
      ...imageParameters(body), protocol: "auto", apiFormat: "auto", referenceUrls: references,
      ...(catalog.contractVersion === 2 ? { contractVersion: 2, group: catalog.group } : {}),
    };
    if (Buffer.byteLength(JSON.stringify(payload)) > MAX_BODY - 100) throw new CommunityError("图片和提示词合计超过社区 27 MiB 请求上限。");
    return { payload, catalog, wallet };
  }

  async generate(body, references = [], signal) {
    const combined = signal ? AbortSignal.any([signal, AbortSignal.timeout(this.options.timeoutMs)]) : AbortSignal.timeout(this.options.timeoutMs);
    const { payload, catalog } = await this.build(body, references, combined);
    combined.throwIfAborted();
    const record = {
      requestId: randomUUID(), model: payload.model, accountId: String(this.session.user.accountId || this.session.user.id),
      group: catalog.group, protocol: "openai", tokenId: catalog.tokenId, createdAt: Date.now(), status: "prepared",
    };
    await this.journal.save(record);
    combined.throwIfAborted();
    record.status = "submission_started";
    await this.journal.save(record);
    const headers = catalog.contractVersion === 1 ? {
      "X-New-Api-Token": String(catalog.tokenId), "X-New-Api-Group": encodeURIComponent(catalog.group),
    } : {};
    let result;
    try {
      // Deliberately exactly one POST. On failure, only the existing request is queried.
      const response = await this.session.raw("/api/creation/generate", {
        method: "POST", body: { ...payload, requestId: record.requestId }, headers,
        signal: combined, timeoutMs: this.options.timeoutMs,
      });
      const tokenId = Number(response.headers.get("X-New-Api-Token"));
      if (Number.isSafeInteger(tokenId) && tokenId > 0) record.tokenId = tokenId;
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        const notAccepted = typeof data.notAccepted === "boolean" ? data.notAccepted : [400, 401, 403, 413, 422, 429].includes(response.status);
        throw new CommunityError(errorMessage(data, `社区提交返回 HTTP ${response.status}。`), {
          status: response.status === 401 ? 401 : 409, code: data.errorCode || "COMMUNITY_SUBMIT_FAILED", submitted: !notAccepted, notAccepted,
        });
      }
      if (response.headers.get("content-type")?.includes("text/event-stream")) {
        for await (const event of events(response)) {
          if (event.type === "accepted") {
            if (event.requestId !== record.requestId) throw new CommunityError("社区受理了不同的任务编号。", { status: 409, submitted: true });
            record.status = "pending";
            await this.journal.save(record);
          }
          if (event.type === "result") result = event;
          if (event.type === "error") throw new CommunityError(errorMessage(event, "社区生成事件失败。"), {
            status: 409, code: event.errorCode || "COMMUNITY_GENERATION_ERROR", submitted: event.notAccepted !== true, notAccepted: event.notAccepted === true,
          });
        }
        if (!result) throw Object.assign(new Error("stream ended"), { submitted: true });
      } else result = await response.json();
    } catch (error) {
      if (error instanceof CommunityError && error.notAccepted === true) {
        record.status = "rejected";
        await this.journal.save(record);
        error.requestId = record.requestId;
        throw error;
      }
      record.status = "submission_uncertain";
      await this.journal.save(record);
      if (combined.aborted) throw new CommunityError("等待已停止，上游可能已受理。请查询原任务，不要重新生成。", {
        status: 409, code: "SUBMISSION_UNCERTAIN", requestId: record.requestId, submitted: true,
      });
      try { result = await this.query(record, combined); }
      catch { throw new CommunityError("提交结果暂不明确。已保存任务编号，请先查询，勿重新提交。", {
        status: 409, code: "SUBMISSION_UNCERTAIN", requestId: record.requestId, submitted: true,
      }); }
    }
    return this.finish(record, result, combined);
  }

  async query(record, signal) {
    const params = new URLSearchParams();
    if (record.upstreamId) {
      params.set("kind", "image"); params.set("upstreamId", record.upstreamId);
      params.set("protocol", record.protocol || "openai");
      if (record.tokenId) params.set("tokenId", String(record.tokenId));
    }
    return this.session.json(`/api/creation/requests/${encodeURIComponent(record.requestId)}${params.size ? "?" + params : ""}`, { signal });
  }

  async resume(requestId, signal) {
    const record = await this.journal.read(requestId);
    await this.session.refresh(signal);
    if (record.accountId !== String(this.session.user.accountId || this.session.user.id)) throw new CommunityError("此任务属于另一个社区账号。", { status: 403 });
    const combined = signal ? AbortSignal.any([signal, AbortSignal.timeout(this.options.timeoutMs)]) : AbortSignal.timeout(this.options.timeoutMs);
    return this.finish(record, await this.query(record, combined), combined);
  }

  async finish(record, result, signal) {
    for (;;) {
      if (!result || typeof result !== "object") throw new CommunityError("社区返回了无效的任务结果。", { status: 409, requestId: record.requestId, submitted: true });
      if (result.requestId && result.requestId !== record.requestId) throw new CommunityError("任务编号不匹配，未读取其他任务结果。", { status: 409, requestId: record.requestId, submitted: true });
      if (typeof result.upstreamId === "string") record.upstreamId = result.upstreamId;
      if (typeof result.protocol === "string") record.protocol = result.protocol;
      if (Number.isSafeInteger(result.tokenId) && result.tokenId > 0) record.tokenId = result.tokenId;
      record.status = result.status || "unknown";
      await this.journal.save(record);
      if (TERMINAL_FAILURES.has(result.status)) throw new CommunityError(errorMessage(result, "社区任务未成功完成。请核对消费记录。"), {
        status: 409, code: result.errorCode || "COMMUNITY_TASK_FAILED", requestId: record.requestId, submitted: true,
      });
      if (result.status === "succeeded") {
        try {
          const data = await this.images(result, record, signal);
          record.status = "downloaded";
          await this.journal.save(record);
          return { created: Math.floor(Date.now() / 1000), data, _community: { request_id: record.requestId, billing: "community-welfare-first" } };
        } catch (error) {
          record.status = "download_failed";
          await this.journal.save(record);
          throw new CommunityError("生成已完成，但图片读取失败。请使用原任务编号恢复下载，勿重新生图。", {
            status: 409, code: "IMAGE_DOWNLOAD_FAILED", requestId: record.requestId, submitted: true,
          });
        }
      }
      if (result.status !== "pending") throw new CommunityError("社区返回了未知任务状态；请核对原任务。", {
        status: 409, code: "UNKNOWN_TASK_STATE", requestId: record.requestId, submitted: true,
      });
      try {
        await pause(this.options.pollIntervalMs, undefined, { signal });
        result = await this.query(record, signal);
      } catch (error) {
        throw new CommunityError("任务查询已停止，请使用原任务编号恢复。", {
          status: 409, code: "TASK_QUERY_PAUSED", requestId: record.requestId, submitted: true,
        });
      }
    }
  }

  async images(result, record, signal) {
    const sources = [];
    for (const output of Array.isArray(result.outputs) ? result.outputs : []) {
      if (typeof output?.b64_json === "string") sources.push({ base64: output.b64_json });
      else if (typeof output?.url === "string") sources.push({ url: output.url });
    }
    if (!sources.length && typeof result.mediaPath === "string") {
      const path = result.mediaPath;
      if (path.startsWith("https://") || path.startsWith("/api/creation/") || path.startsWith("/legacy-files/")) sources.push({ url: path });
      else {
        const params = new URLSearchParams({ path, kind: "image", protocol: record.protocol });
        if (record.tokenId) params.set("tokenId", String(record.tokenId));
        sources.push({ url: "/api/creation/media?" + params });
      }
    }
    if (!sources.length || sources.length > 16) throw new CommunityError("社区任务没有返回可读取的图片。", { status: 409 });
    const results = [];
    for (const source of sources) {
      let buffer;
      if (source.base64 !== undefined || source.url?.startsWith("data:image/")) {
        const data = source.base64 ?? source.url.slice(source.url.indexOf(",") + 1);
        if (data.length > MAX_FILE * 1.4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new CommunityError("社区图片的 base64 数据无效。", { status: 409 });
        buffer = Buffer.from(data, "base64");
      } else {
        let response;
        const url = new URL(source.url, this.session.origin);
        if (url.origin === this.session.origin) response = await this.session.raw(url.pathname + url.search, { signal });
        else {
          let address = url.href;
          for (let redirects = 0; redirects < 5; redirects++) {
            await this.validateRemote(address);
            // No community cookie, key or CSRF token is ever sent to a CDN.
            response = await this.fetchImpl(address, { signal, redirect: "manual", headers: { Accept: "image/*" } });
            if (response.status >= 300 && response.status < 400) {
              const location = response.headers.get("location");
              await response.body?.cancel().catch(() => {});
              if (!location) throw new CommunityError("图片重定向没有目标地址。", { status: 409 });
              address = new URL(location, address).href;
              response = null;
              continue;
            }
            break;
          }
        }
        if (!response?.ok || !response.headers.get("content-type")?.toLowerCase().startsWith("image/")) throw new CommunityError("图片地址未返回有效图片。", { status: 409 });
        buffer = await readLimited(response);
      }
      if (!buffer.length || buffer.length > MAX_FILE) throw new CommunityError("图片文件大小无效。", { status: 409 });
      results.push({ b64_json: buffer.toString("base64") });
    }
    return results;
  }
}
