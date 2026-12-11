import { readFile, writeFile, rename, readdir, stat, unlink } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { homedir } from "node:os"
import { join } from "node:path"
const run = promisify(execFile)
const updates = [
  { name: "server.mjs", expected: "7e5cd067f49b9f9374c22a5b42cd8218462749473d898a31bd8b6b3dea14fd63" },
  { name: "runtime.mjs", expected: "1968c880058c294390cbcbffad7a5c40afdc060d12443a8d716ccc8c889232d2" },
  { name: "logging.mjs", expected: "14a1171446cb470c17e694cbbca459129318cabd7bb9be11d27b32aad4471228" },
  { name: "auth.mjs", expected: "75fffa8b4fe15b4ff41267401e7fb693186606b4d7eb500e6ba957935d5b8761" },
  { name: "manage.sh", expected: "842c35154ea9f0ec0e8bab9d8e0d8083b585baf0668e0d5a0493b04af391641f" },
  { name: "login-and-start.sh", expected: "6376642870b548e2bc8eff5ddcc003e244de9f5295ad5af3260442186e3b5c57" },
  { name: "gateway.test.mjs", expected: "49ccf53a8adde07047b572b7ab94e7ee9dc961038f1cf4e4f7ed12c57d7127b9" },
  { name: "login-and-start.sh", expected: "6376642870b548e2bc8eff5ddcc003e244de9f5295ad5af3260442186e3b5c57" },
  { name: "README.md", expected: "f206f59becda9e5ae79ed71962b633da3c2c6a0a3bc21ad3d8bf9b534c85d1ba" },
  { name: "admin-panel.html", expected: "b1ce97ee81357136f6f1bc6153acc3b9a9710faa26f96e5eed21e1c26add10e0" },
]
const hash = value => createHash("sha256").update(value).digest("hex")
const app = join(homedir(), "qoder-cn-proxy")
const logDirectory = join(homedir(), ".local", "state", "qoder-cn-proxy", "requests")
const chatLogSnapshot = async () => {
  const names = (await readdir(logDirectory).catch(() => [])).filter(name => /^requests-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort()
  return Promise.all(names.map(async name => {
    const info = await stat(join(logDirectory, name))
    return { name, size: info.size, modified: info.mtimeMs }
  }))
}
const chatLogsBefore = await chatLogSnapshot()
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
const updated = []
const restore = async () => {
  for (const update of [...updated].reverse()) {
    const temporary = `${update.name}.${randomUUID()}.rollback.tmp`
    try {
      await writeFile(temporary, update.old, { flag: "wx", mode: 0o600 })
      await rename(temporary, update.name)
    } finally { await unlink(temporary).catch(() => {}) }
  }
}
try {
  for (const update of updates) {
    const target = join(app, update.name)
    if (hash(update.old) === hash(update.content)) { changed.push(`${update.name}:already`); continue }
    const backup = `${target}.pre-admin-panel.bak`
    try { await writeFile(backup, update.old, { flag: "wx", mode: 0o600 }) } catch (error) { if (error.code !== "EEXIST") throw error }
    const temporary = `${target}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, update.content, { flag: "wx", mode: 0o600 })
      await rename(temporary, target)
      updated.push(update)
      changed.push(`${update.name}:updated`)
    } finally { await unlink(temporary).catch(() => {}) }
  }
} catch (error) {
  await restore()
  throw error
}
let tests
try {
  tests = await run(process.execPath, ["--test", "gateway.test.mjs"], { cwd: app, timeout: 120000, maxBuffer: 2097152 })
  const passing = /(?:^|\n)(?:# pass|ℹ pass)\s+17\b/m.test(tests.stdout)
  const failing = /(?:^|\n)(?:# fail|ℹ fail)\s+0\b/m.test(tests.stdout)
  if (!passing || !failing) throw new Error(`Remote regression suite did not report seventeen passing and zero failing tests. Output: ${tests.stdout.slice(-5000)}${tests.stderr ? `\n${tests.stderr.slice(-1000)}` : ""}`)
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
  if (![200, 503].includes(creditResponse.status) || (creditResponse.status === 503 && !creditData?.error?.code)) throw new Error("Admin credits API failed its post-deploy check")
  const accountsResponse = await fetch("http://127.0.0.1:8787/admin/api/accounts", { headers: { "X-Admin-Key": adminKey }, signal: AbortSignal.timeout(10000) })
  const accountData = await accountsResponse.json().catch(() => null)
  if (accountsResponse.status !== 200) throw new Error("Admin account API failed its post-deploy check")
  const accountWindowCount = Array.isArray(creditData?.accounts) ? creditData.accounts.reduce((sum, account) => sum + (Array.isArray(account.windows) ? account.windows.length : 0), 0) : 0
  const chatLogsAfter = await chatLogSnapshot()
  const afterByName = new Map(chatLogsAfter.map(item => [item.name, item]))
  if (chatLogsBefore.some(item => !afterByName.has(item.name) || afterByName.get(item.name).size < item.size)) throw new Error("Previously retained chat audit logs were removed or truncated during dashboard deployment")
  if (!health?.ok || denied.status !== 401 || panel.status !== 200 || !html.includes("accountAddForm") || !html.includes("creditWindows")) throw new Error("Post-deploy health, authentication, or dashboard check failed")
  console.log(JSON.stringify({
    changed,
    tests: "pass 17",
    stop: stopped.stdout.trim(),
    start: started.stdout.trim(),
    health_status: health.status,
    unauthenticated_models_status: denied.status,
    admin_panel_status: panel.status,
    credit_api_status: creditResponse.status,
    admin_accounts_api_status: accountsResponse.status,
    account_count: Array.isArray(accountData?.accounts) ? accountData.accounts.length : null,
    strategy: accountData?.strategy ?? null,
    credit_window_count: accountWindowCount,
    chat_log_file_count: chatLogsAfter.length,
    existing_chat_logs_preserved: true,
    real_inference_sent: false,
  }, null, 2))
} catch (error) {
  try {
    await run("bash", ["manage.sh", "stop"], { cwd: app, timeout: 60000, maxBuffer: 65536 })
    await restore()
    const restored = await run("bash", ["manage.sh", "start"], { cwd: app, timeout: 30000, maxBuffer: 65536 })
    let recoveredHealth
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        recoveredHealth = await fetch("http://127.0.0.1:8787/healthz", { signal: AbortSignal.timeout(3000) })
        if (recoveredHealth.ok) break
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    if (!recoveredHealth?.ok) throw new Error("Restored files were written, but the previous gateway version did not pass health check")
    console.error(`Update failed; prior files restored and gateway restarted (${restored.stdout.trim()}).`)
  } catch (rollbackError) {
    throw new AggregateError([error, rollbackError], "Account dashboard deployment failed and automatic rollback could not be verified")
  }
  throw error
}
