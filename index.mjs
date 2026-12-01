import { CommunitySession, COMMUNITY_ORIGIN } from "./src/session.mjs";
import { CookieJar } from "./src/cookies.mjs";
import { CommunityClient, parseImageRequest, pointsToMicros } from "./src/community.mjs";
import { CommunityError, errorResponse } from "./src/errors.mjs";
import { launchCommunityBrowser } from "./src/browser-login.mjs";

const PROVIDER = "zhangyu-community";
// This address is never fetched. The custom loader translates every supported request.
const BRIDGE_BASE = "https://zhangyu-community.invalid/v1";

function browserSignInResult(browser, successful) {
  return {
    // Magpie's displayed/manual link must carry the same one-time handoff as
    // the URL already handed to the system browser.
    url: browser.url, opened: true, method: "auto",
    instructions: "已通过系统默认浏览器打开普通标签页。首次须在浏览器扩展页加载本插件的 browser-extension 文件夹，加载后返回 Magpie 重新发起登录。页面右上角出现“连接本机 Magpie”后点击“授权连接”；未登录时在原站完成登录。连接完成后回 Magpie 查看登录结果，浏览器标签页会保留。",
    async callback(_code, { signal } = {}) {
      try { return successful(await browser.waitForSession(signal)); }
      catch (error) { return { type: "failed", error: error instanceof CommunityError ? error.message : "浏览器登录未完成，请重新点击登录。" }; }
    },
  };
}

function normalizeOptions(options = {}) {
  if (!options || typeof options !== "object" || Array.isArray(options)) throw new Error("社区插件选项必须是 JSON 对象。");
  const allowed = new Set(["group", "requireWelfarePoints", "minimumWelfarePoints", "maxImages", "timeoutMs", "pollIntervalMs"]);
  for (const key of Object.keys(options)) if (!allowed.has(key)) throw new Error(`未知社区插件选项：${key}`);
  if (options.group !== undefined && (typeof options.group !== "string" || !options.group.trim())) throw new Error("group 必须是非空分组 ID。");
  if (options.requireWelfarePoints !== undefined && typeof options.requireWelfarePoints !== "boolean") throw new Error("requireWelfarePoints 必须是 true 或 false。");
  const result = { ...options, minimumWelfarePoints: String(options.minimumWelfarePoints ?? "1") };
  if (pointsToMicros(result.minimumWelfarePoints) <= 0n) throw new Error("minimumWelfarePoints 必须大于零。");
  for (const [key, min, max] of [["maxImages", 1, 16], ["timeoutMs", 30_000, 1_800_000], ["pollIntervalMs", 1000, 60_000]]) {
    if (options[key] !== undefined && (!Number.isInteger(options[key]) || options[key] < min || options[key] > max)) throw new Error(`${key} 必须是 ${min}–${max} 范围内的整数。`);
  }
  return result;
}

function listedModels(items) {
  return Object.fromEntries(items.map(model => [model.id, {
    id: model.id,
    name: `${model.name || model.id} · 社区积分`,
    limit: { context: 32768, output: 1 },
    tool_call: false,
    reasoning: false,
    // Magpie recognizes an OpenAI-compatible, image-only model as a drawer.
    modalities: { input: ["text", "image"], output: ["image"] },
    // No price/free claim: the community wallet is the billing authority.
  }]));
}

async function server({ client } = {}, options) {
  const settings = normalizeOptions(options);
  const createSession = (auth, getAuth) => CommunitySession.fromKey(auth?.key, {
    ...(client?.auth?.set && getAuth ? { onChange: async key => {
      const current = await getAuth();
      if (current?.type === "api" && current.key !== key) {
        await client.auth.set({ path: { id: PROVIDER }, body: { ...current, key } });
      }
    } } : {}),
  });
  const successful = session => ({
    type: "success", key: session.key(), metadata: {
      email: String(session.user.email || session.user.username || session.user.name || session.user.id),
      accountId: String(session.user.accountId || session.user.id),
      source: "zhangyu-community-session",
    },
  });
  return {
    config: async cfg => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: "章鱼社区积分", npm: "@ai-sdk/openai-compatible", api: BRIDGE_BASE,
        models: {},
      };
    },
    auth: {
      provider: PROVIDER,
      maxConcurrency: 1,
      methods: [
        {
          type: "oauth", label: "浏览器登录章鱼社区（推荐）",
          async authorize(_inputs, { signal } = {}) {
            try {
              const browser = await launchCommunityBrowser({ signal });
              return browserSignInResult(browser, successful);
            } catch (error) {
              return { type: "failed", error: error instanceof CommunityError ? error.message : "登录浏览器启动失败，请选择账号密码登录。" };
            }
          },
        },
        {
          type: "api", label: "使用社区账号登录（不需要 API Key）",
          prompts: [
            { type: "text", key: "username", message: "章鱼社区用户名或邮箱" },
            { type: "password", key: "password", message: "社区账号密码（仅用于本次登录，不保存）" },
            { type: "password", key: "otp", message: "两步验证码（未启用两步验证请留空）" },
          ],
          async authorize(inputs, { signal } = {}) {
            try {
              const session = new CommunitySession();
              await session.login(inputs || {}, signal);
              return successful(session);
            } catch (error) {
              return { type: "failed", error: error instanceof CommunityError ? error.message : "社区登录连接失败，请稍后重试。" };
            }
          },
        },
        {
          type: "api", label: "导入已登录的社区会话（需网页登录时使用）",
          prompts: [{ type: "password", key: "cookie", message: "www.zhangyuapi.com 的请求 Cookie（保密输入）" }],
          async authorize(inputs, { signal } = {}) {
            try {
              const session = new CommunitySession();
              session.jar = CookieJar.fromHeader(COMMUNITY_ORIGIN, inputs?.cookie);
              await session.refresh(signal);
              return successful(session);
            } catch (error) {
              return { type: "failed", error: error instanceof CommunityError ? error.message : "社区会话验证失败。" };
            }
          },
        },
      ],
      async loader(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== "api") return {};
        const session = createSession(auth, getAuth);
        const community = new CommunityClient(session, settings);
        return {
          baseURL: BRIDGE_BASE, apiKey: "community-session-handled-by-plugin",
          async fetch(input, init = {}) {
            try {
              const request = await parseImageRequest(input, init);
              if (request.operation === "models") {
                const catalog = await community.models(init.signal);
                return Response.json({ object: "list", data: catalog.items.map(model => ({ id: model.id, object: "model", owned_by: PROVIDER })) });
              }
              return Response.json(await community.generate(request.body, request.references, init.signal ?? (input instanceof Request ? input.signal : undefined)));
            } catch (error) { return errorResponse(error); }
          },
        };
      },
      async usage(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== "api") return { error: "尚未登录章鱼社区。", windows: [] };
        try {
          const session = createSession(auth, getAuth);
          await session.refresh();
          const wallet = await new CommunityClient(session, settings).account();
          return {
            plan: "社区积分 · 福利优先", user: String(session.user.name || session.user.username || session.user.id),
            balance: `福利 ${wallet.charityPoints} / 永久 ${wallet.permanentPoints} 积分`,
            windows: [],
          };
        } catch (error) { return { error: error instanceof CommunityError ? error.message : "社区积分读取失败。", windows: [] }; }
      },
    },
    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        if (auth?.type !== "api") return provider.models;
        const session = createSession(auth);
        const catalog = await new CommunityClient(session, settings).models();
        return listedModels(catalog.items);
      },
    },
  };
}

export default { id: "opencode-zhangyu-community-auth", server };
// An object, not exported helper functions: Magpie loads every function as a plugin.
export const _internal = { PROVIDER, BRIDGE_BASE, normalizeOptions, listedModels, browserSignInResult };
