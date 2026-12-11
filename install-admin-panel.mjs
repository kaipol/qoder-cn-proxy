import { readFile, writeFile, rename, readdir } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { homedir } from "node:os"
import { join } from "node:path"
const run = promisify(execFile)
const updates = [
  { name: "server.mjs", expected: "bfad193401cc530e559d10576fba5492aa211a6b9c7d87c5d5533e9bc6607777" },
  { name: "runtime.mjs", expected: "5c414beeb96733f0729e4783a3720aaa76179c40c53b4c0bd22a8efd5bf85eb3" },
  { name: "gateway.test.mjs", expected: "e83a4ee101496809c36f15a9b64957c157e8fd848cc6fbfd002aa2339594d1f8" },
  { name: "README.md", expected: "7ec17badb72b6112ad2409209d0bd2f19e6c6e36a9789ac69cdca4ebc9f25cbc" },
  { name: "admin-panel.html", expected: "5f33c050e49eea3874e6f65c39f3b2fa42f8c438e27cddfa65189b9108feee5d" },
]
const hash = value => createHash("sha256").update(value).digest("hex")
const app = join(homedir(), "qoder-cn-proxy")
const logDirectory = join(homedir(), ".local", "state", "qoder-cn-proxy", "requests")
const countChatLogs = async () => (await readdir(logDirectory).catch(() => [])).filter(name => /^requests-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).length
const chatLogCountBefore = await countChatLogs()
process.chdir(app)
for (const update of updates) {
  const content = await readFile(join(process.env.ADMIN_PANEL_STAGE || ".admin-panel-stage", update.name), "utf8")
  update.content = content
  let old
  try { old = await readFile(update.name, "utf8") } catch (error) { if (error.code !== "ENOENT") throw error }
  update.old = old
  if (old === undefined || hash(old) !== update.expected) {
    if (old === undefined || hash(old) !== hash(content)) throw new Error(`Refusing to overwrite locally modified ${update.name}`)
  }
}
const changed = []
for (const update of updates) {
  const target = join(app, update.name)
  let old
  try { old = await readFile(target, "utf8") } catch (error) { if (error.code !== "ENOENT") throw error }
  if (old !== undefined && hash(old) === hash(update.content)) { changed.push(`${update.name}:already`); continue }
  if (old !== undefined) {
    const backup = `${target}.pre-admin-panel.bak`
    try { await writeFile(backup, old, { flag: "wx", mode: 0o600 }) } catch (error) { if (error.code !== "EEXIST") throw error }
  }
  const temporary = `${target}.${randomUUID()}.tmp`
  await writeFile(temporary, update.content, { flag: "wx", mode: 0o600 })
  await rename(temporary, target)
  changed.push(`${update.name}:updated`)
}
const restore = async () => {
  for (const update of updates) {
    if (update.old === undefined) continue
    const temporary = `${update.name}.${randomUUID()}.rollback.tmp`
    await writeFile(temporary, update.old, { flag: "wx", mode: 0o600 })
    await rename(temporary, update.name)
  }
}
let tests
try {
  tests = await run(process.execPath, ["--test", "gateway.test.mjs"], { cwd: app, timeout: 120000, maxBuffer: 2097152 })
  if (!/# pass 15\b/.test(tests.stdout)) throw new Error("Remote regression suite did not report fifteen passing tests")
} catch (error) {
  await restore()
  throw error
}
let stopped = { stdout: "Not stopped" }
let started
try {
  stopped = await run("bash", ["manage.sh", "stop"], { cwd: app, timeout: 60000, maxBuffer: 65536 })
  started = await run("bash", ["manage.sh", "start"], { cwd: app, timeout: 30000, maxBuffer: 65536 })
  let health
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      health = await fetch("http://127.0.0.1:8787/healthz", { signal: AbortSignal.timeout(3000) })
      if (health.ok) break
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  const denied = await fetch("http://127.0.0.1:8787/v1/models")
  const panel = await fetch("http://127.0.0.1:8787/admin/logs")
  const html = await panel.text()
  const env = await readFile(join(homedir(), ".config", "qoder-cn-proxy", "gateway.env"), "utf8")
  const gatewayKey = /^QODER_PROXY_API_KEY=(.+)$/m.exec(env)?.[1]?.trim()
  const adminKey = /^QODER_PROXY_ADMIN_KEY=(.+)$/m.exec(env)?.[1]?.trim()
  if (!gatewayKey || !adminKey || gatewayKey === adminKey) throw new Error("Separate gateway/Admin keys missing")
  const creditResponse = await fetch("http://127.0.0.1:8787/admin/api/credits", { headers: { "X-Admin-Key": adminKey }, signal: AbortSignal.timeout(30000) })
  const creditData = await creditResponse.json().catch(() => null)
  if (creditResponse.status === 401) throw new Error("Admin credits API rejected the configured Admin Key")
  const chatLogCount = await countChatLogs()
  if (chatLogCount !== chatLogCountBefore) throw new Error("Chat audit log files changed during dashboard deployment")
  if (!health?.ok || denied.status !== 401 || panel.status !== 200 || !html.includes("creditWindows") || !html.includes("refreshCredits")) throw new Error("Post-deploy health, authentication, or dashboard check failed")
  console.log(JSON.stringify({
    changed,
    tests: "pass 15",
    stop: stopped.stdout.trim(),
    start: started.stdout.trim(),
    health_status: health.status,
    unauthenticated_models_status: denied.status,
    admin_panel_status: panel.status,
    credit_api_status: creditResponse.status,
    credit_window_count: Array.isArray(creditData?.windows) ? creditData.windows.length : null,
    chat_log_file_count: chatLogCount,
    existing_chat_logs_preserved: true,
    real_inference_sent: false,
  }, null, 2))
} catch (error) {
  await restore()
  await run("bash", ["manage.sh", "start"], { cwd: app, timeout: 30000, maxBuffer: 65536 }).catch(() => {})
  throw error
}
