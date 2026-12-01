import { readFile, writeFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { CommunitySession } from "../src/session.mjs";
import { CommunityClient } from "../src/community.mjs";

const args = process.argv.slice(2);
const configDir = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie");
const provider = "zhangyu-community";
const resumeIndex = args.indexOf("--resume");
const outputIndex = args.indexOf("--output");

try {
  const raw = await readFile(join(configDir, "plugin-auth.json"), "utf8").catch(error => {
    if (error.code === "ENOENT") return "{}";
    throw error;
  });
  const all = JSON.parse(raw);
  const candidates = Object.entries(all).filter(([key, value]) => (key === provider || key.startsWith(provider + "#")) && value?.type === "api");
  const accountIndex = args.indexOf("--account");
  const selected = accountIndex >= 0 ? candidates.find(([key]) => key === args[accountIndex + 1]) : candidates[0];
  if (!selected) {
    console.log(JSON.stringify({ authenticated: false, generationSubmitted: false, next: "在 Magpie 的“章鱼社区积分”提供方登录，或执行 magpie plugin login zhangyu-community。" }, null, 2));
    process.exitCode = 2;
  } else {
    const [accountKey, auth] = selected;
    const session = CommunitySession.fromKey(auth.key);
    const community = new CommunityClient(session);
    if (resumeIndex >= 0) {
      if (outputIndex < 0 || !args[outputIndex + 1]) throw new Error("恢复图片需要同时给出 --output 文件夹。");
      const result = await community.resume(args[resumeIndex + 1]);
      const folder = resolve(args[outputIndex + 1]);
      await mkdir(folder, { recursive: true });
      const files = [];
      for (let index = 0; index < result.data.length; index++) {
        const bytes = Buffer.from(result.data[index].b64_json, "base64");
        const extension = bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ? "jpg"
          : bytes.toString("ascii", 0, 4) === "RIFF" ? "webp" : "png";
        const file = join(folder, `${args[resumeIndex + 1]}-${index + 1}.${extension}`);
        await writeFile(file, bytes, { flag: "wx" });
        files.push(file);
      }
      console.log(JSON.stringify({ recovered: true, files, generationSubmitted: false }, null, 2));
    } else console.log(JSON.stringify({ accountKey, ...await community.inspect() }, null, 2));
  }
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: error.message, ...(error.requestId ? { requestId: error.requestId } : {}), generationSubmitted: false }, null, 2));
  process.exitCode = 1;
}
