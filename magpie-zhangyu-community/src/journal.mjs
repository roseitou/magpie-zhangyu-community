import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { CommunityError } from "./errors.mjs";

export function defaultDataDir() {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie", "zhangyu-community");
}

export class RequestJournal {
  constructor(directory = defaultDataDir()) { this.directory = directory; }
  path(id) {
    if (!/^[a-f0-9-]{36}$/i.test(id)) throw new CommunityError("任务编号无效。");
    return join(this.directory, "requests", id + ".json");
  }
  async save(record) {
    const path = this.path(record.requestId);
    await mkdir(join(this.directory, "requests"), { recursive: true, mode: 0o700 });
    // Only task metadata is journaled: no prompt, image, password or cookie.
    const safe = Object.fromEntries(["requestId", "model", "accountId", "group", "protocol", "tokenId", "upstreamId", "status", "createdAt", "updatedAt"]
      .filter(k => record[k] !== undefined).map(k => [k, record[k]]));
    safe.updatedAt = Date.now();
    const temporary = path + "." + randomUUID() + ".tmp";
    await writeFile(temporary, JSON.stringify(safe, null, 2) + "\n", { mode: 0o600 });
    await rename(temporary, path);
  }
  async read(id) {
    try { return JSON.parse(await readFile(this.path(id), "utf8")); }
    catch (error) {
      if (error.code === "ENOENT") throw new CommunityError("没有找到本机保存的任务编号。", { code: "TASK_NOT_FOUND", status: 404 });
      throw error;
    }
  }
}
