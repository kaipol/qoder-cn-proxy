import { readFile, writeFile, rename, readdir, stat, unlink } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { homedir } from "node:os"
import { join } from "node:path"
const run = promisify(execFile)
const updates = [
  { name: "server.mjs", expected: "38fae28e4bc982fdd2f07d4c0af681c8a92ae4195aaf1d168af0cecda7dd9fa7" },
  { name: "runtime.mjs", expected: "e9dea1c85f1b4276ef726fb6c13ed34563f81eede3e809de5937823ca3a68649" },
  { name: "logging.mjs", expected: "06b42010fc2616c8ab0136937e4b13ea042b5e03ee2ae92d1ca043660906816f" },
  { name: "auth.mjs", expected: "ab3d1e010cd11f3f19c330eb70cf3f67763b928853202fd761318769562a02a1" },
  { name: "manage.sh", expected: "7474e6d504b8f69c233d5139de25d4fcda3d955e86077a21c52603728928824f" },
  { name: "login-and-start.sh", expected: "894f4b2d1eae5e3446a051b6987d581e596b1cd711556ae28afd627e87c5e2eb" },
  { name: "gateway.test.mjs", expected: "c2331f0388a28eb8bfcdb14ecd86a364b8c2d37d2ef3b19b8d8133fb2cbf5d66" },
  { name: "README.md", expected: "8347ef97e3ffef62b637b12fbe5ad5379d2ee61db92545bd03544bd86eb3c17d" },
  { name: "admin-panel.html", expected: "7c9e7eed907b93dca72b9f7c83c9572549b97b1a2fa6979603580e31e1d2f497" },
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
  const passing = /(?:^|\n)(?:# pass|ℹ pass)\s+18\b/m.test(tests.stdout)
  const failing = /(?:^|\n)(?:# fail|ℹ fail)\s+0\b/m.test(tests.stdout)
  if (!passing || !failing) throw new Error(`Remote regression suite did not report eighteen passing and zero failing tests. Output: ${tests.stdout.slice(-5000)}${tests.stderr ? `\n${tests.stderr.slice(-1000)}` : ""}`)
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
    tests: "pass 18",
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
