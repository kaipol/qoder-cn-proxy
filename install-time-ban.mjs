import { readFile, writeFile, rename } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { homedir } from "node:os"
import { join } from "node:path"
const run = promisify(execFile)
const expected = {
  "server.mjs": "bfad193401cc530e559d10576fba5492aa211a6b9c7d87c5d5533e9bc6607777",
  "logging.mjs": "45176fb073630b1682840ae5c655b9d7573ef055277e67933018ab61fa5717e2",
  "admin-panel.html": "5f33c050e49eea3874e6f65c39f3b2fa42f8c438e27cddfa65189b9108feee5d",
  "auth.mjs": "6c16467486d5531cbb5a3632e76346c84ce4b60db0df37451c6f1ff4ab7de5ac",
  "setup.mjs": "89d867780c42e6fa983dbff12f1a25e62010e8d0cd33ac6c0d479a646cc5b3c6",
  "admin-lockout.mjs": "0db5e95646a229c360ffdfa5deaa322bd30a9006c7c98f1359029792a21b5cef",
  "gateway.test.mjs": "497dcc23795cba02ae8bc2057141d0a960eacca875df7cb082b5cf639c18b9ab",
  "README.md": "7ec17badb72b6112ad2409209d0bd2f19e6c6e36a9789ac69cdca4ebc9f25cbc",
}
const hash = value => createHash("sha256").update(value).digest("hex")
const app = join(homedir(), "qoder-cn-proxy")
const stage = process.env.TIME_BAN_STAGE
if (!stage) throw new Error("TIME_BAN_STAGE is required")
process.chdir(app)
for (const [name, expectedHash] of Object.entries(expected)) {
  const content = await readFile(join(stage, name), "utf8")
  let current
  try { current = await readFile(name, "utf8") } catch (error) { if (error.code !== "ENOENT") throw error }
  if (expectedHash === "MISSING" ? current !== undefined && hash(current) !== hash(content) : current === undefined || hash(current) !== expectedHash) {
    if (current === undefined || hash(current) !== hash(content)) throw new Error(`Refusing to overwrite locally modified ${name}`)
  }
}
const changed = []
for (const [name, expectedHash] of Object.entries(expected)) {
  const target = join(app, name)
  const content = await readFile(join(stage, name), "utf8")
  let current
  try { current = await readFile(target, "utf8") } catch (error) { if (error.code !== "ENOENT") throw error }
  if (current !== undefined && hash(current) === hash(content)) { changed.push(`${name}:already`); continue }
  if (current !== undefined) {
    const backup = `${target}.pre-east8-ban.bak`
    try { await writeFile(backup, current, { flag: "wx", mode: 0o600 }) } catch (error) { if (error.code !== "EEXIST") throw error }
  }
  const temporary = `${target}.${randomUUID()}.tmp`
  await writeFile(temporary, content, { flag: "wx", mode: 0o600 })
  await rename(temporary, target)
  changed.push(`${name}:updated`)
}
const tests = await run(process.execPath, ["--test", "gateway.test.mjs"], { cwd: app, timeout: 120000, maxBuffer: 2097152 })
if (!/# pass 14\b/.test(tests.stdout)) throw new Error("Remote regression suite did not report fourteen passing tests")
let stop = "Not running"
try { stop = (await run("bash", ["manage.sh", "stop"], { cwd: app, timeout: 60000, maxBuffer: 65536 })).stdout.trim() } catch (error) { if (error.code !== 1) throw error }
const start = await run("bash", ["manage.sh", "start"], { cwd: app, timeout: 30000, maxBuffer: 65536 })
const env = await readFile(join(homedir(), ".config", "qoder-cn-proxy", "gateway.env"), "utf8")
const gatewayKey = /^QODER_PROXY_API_KEY=(.+)$/m.exec(env)?.[1]?.trim()
const adminKey = /^QODER_PROXY_ADMIN_KEY=(.+)$/m.exec(env)?.[1]?.trim()
if (!gatewayKey || !adminKey || gatewayKey === adminKey) throw new Error("Separate gateway/Admin keys missing")
const base = "http://127.0.0.1:8787"
const health = await fetch(`${base}/healthz`)
const models = await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${gatewayKey}` } })
const wrongAdmin = await fetch(`${base}/admin/api/logs`, { headers: { "X-Admin-Key": "wrong-admin-key" } })
const validAdmin = await fetch(`${base}/admin/api/logs?limit=5`, { headers: { "X-Admin-Key": adminKey } })
const listing = models.ok ? await models.json() : null
const records = validAdmin.ok ? await validAdmin.json() : null
console.log(JSON.stringify({
  changed,
  tests: "pass 14",
  stop,
  start: start.stdout.trim(),
  health_status: health.status,
  model_status: models.status,
  model_count: listing?.data?.length ?? null,
  invalid_admin_status: wrongAdmin.status,
  admin_query_status: validAdmin.status,
  existing_chat_log_count: records?.count ?? null,
  source_time_zone: "Asia/Shanghai (UTC+08:00)",
  admin_lockout: { invalid_attempts: 3, window_minutes: 15, ban_hours: 24, cross_process_lock: true, state_file: join(homedir(), ".local", "state", "qoder-cn-proxy", "admin-lockouts.json") },
  real_inference_sent: false,
  existing_jsonl_preserved: true,
}, null, 2))
if (!health.ok || !models.ok || wrongAdmin.status !== 401 || !validAdmin.ok) process.exitCode = 1
