import { readFile, writeFile, rename } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { homedir } from "node:os"
import { join } from "node:path"
const run = promisify(execFile)
const updates = [
  { name: "server.mjs", expected: "9e2477d4df2e66b0a15746b004a02c7fd7175b20d96c2ad00c7505f822510210" },
  { name: "gateway.test.mjs", expected: "c6c6208df129d92703f5ae4c9c19ad34b4ceab741452ef424a2d5d9d0d95cce4" },
  { name: "README.md", expected: "03dc8b384340aba6233a8aa1aec12bfb4cc2cacd771cb962f61e47ba3b5edc7a" },
  { name: "admin-panel.html", expected: "MISSING" },
]
const hash = value => createHash("sha256").update(value).digest("hex")
const app = join(homedir(), "qoder-cn-proxy")
process.chdir(app)
for (const update of updates) {
  const content = await readFile(join(process.env.ADMIN_PANEL_STAGE || ".admin-panel-stage", update.name), "utf8")
  update.content = content
  let old
  try { old = await readFile(update.name, "utf8") } catch (error) { if (error.code !== "ENOENT") throw error }
  if (update.expected === "MISSING" ? old !== undefined && hash(old) !== hash(content) : old === undefined || hash(old) !== update.expected) {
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
const stopped = await run("bash", ["manage.sh", "stop"], { cwd: app, timeout: 60000, maxBuffer: 65536 })
const started = await run("bash", ["manage.sh", "start"], { cwd: app, timeout: 30000, maxBuffer: 65536 })
console.log(JSON.stringify({ changed, stop: stopped.stdout.trim(), start: started.stdout.trim(), backup_preserved: true }, null, 2))
