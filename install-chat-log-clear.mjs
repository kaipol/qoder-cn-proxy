import { readFile, writeFile, rename } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { homedir } from "node:os"
import { join } from "node:path"
const run = promisify(execFile)
const updates = [
  { name: "server.mjs", expected: "0e9d0b08d91cc2f15970d5cc519022251465461ea5ae1e3ff99114b8d78d8f8b" },
  { name: "logging.mjs", expected: "0eb7cc5141747deeb29f1932ae56be3d4f8d5d67f4a553e98b6437037de71722" },
  { name: "admin-panel.html", expected: "14f12539a1359ff309fbd62d8d349359bed31a8b88ec0ad5765849bed2eac075" },
  { name: "README.md", expected: "36d06bd7a119e4eb57ff215275dcc985991a0f7f902926f77e0bca718fcb1c58" },
]
const hash = value => createHash("sha256").update(value).digest("hex")
const app = join(homedir(), "qoder-cn-proxy")
const stage = process.env.CHAT_LOG_STAGE || ".chat-log-clear-stage"
process.chdir(app)
for (const update of updates) {
  const content = await readFile(join(stage, update.name), "utf8")
  update.content = content
  const old = await readFile(update.name, "utf8")
  if (hash(old) !== update.expected && hash(old) !== hash(content)) throw new Error(`Refusing to overwrite locally modified ${update.name}`)
}
const changed = []
for (const update of updates) {
  const target = join(app, update.name)
  const old = await readFile(target, "utf8")
  if (hash(old) === hash(update.content)) { changed.push(`${update.name}:already`); continue }
  const backup = `${target}.pre-chat-log-clear.bak`
  try { await writeFile(backup, old, { flag: "wx", mode: 0o600 }) } catch (error) { if (error.code !== "EEXIST") throw error }
  const temporary = `${target}.${randomUUID()}.tmp`
  await writeFile(temporary, update.content, { flag: "wx", mode: 0o600 })
  await rename(temporary, target)
  changed.push(`${update.name}:updated`)
}
let stopped = "Not running"
try { stopped = (await run("bash", ["manage.sh", "stop"], { cwd: app, timeout: 60000, maxBuffer: 65536 })).stdout.trim() } catch (error) { if (error.code !== 1) throw error }
const started = await run("bash", ["manage.sh", "start"], { cwd: app, timeout: 30000, maxBuffer: 65536 })
console.log(JSON.stringify({ changed, stop: stopped, start: started.stdout.trim(), tests_run: false, existing_jsonl_preserved: true }, null, 2))
