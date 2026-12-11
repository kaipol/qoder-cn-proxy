import { appendFile, lstat, mkdir, readFile, writeFile, chmod } from "node:fs/promises"
import { randomBytes } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"

if (process.platform !== "linux") throw new Error("Run setup.mjs on the Linux server")
if (Number(process.versions.node.split(".")[0]) < 22) throw new Error("Node.js 22 or newer is required")
const config = join(homedir(), ".config", "qoder-cn-proxy")
const state = join(homedir(), ".local", "state", "qoder-cn-proxy")
for (const directory of [config, state]) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await chmod(directory, 0o700)
}
const file = join(config, "gateway.env")
const gatewayKey = `sk-qcn-${randomBytes(32).toString("base64url")}`
try {
  const adminKey = `sk-qcn-admin-${randomBytes(32).toString("base64url")}`
  await writeFile(file, `QODER_PROXY_API_KEY=${gatewayKey}\nQODER_PROXY_ADMIN_KEY=${adminKey}\nQODER_PROXY_PORT=8787\nQODER_PROXY_CONCURRENCY=2\nQODER_PROXY_REQUESTS_PER_MINUTE=30\n`, { flag: "wx", mode: 0o600 })
  console.log(`Created private gateway and log-admin keys in ${file} (values not printed)`)
} catch (error) {
  if (error.code !== "EEXIST") throw error
  const info = await lstat(file)
  if (info.isSymbolicLink() || !info.isFile()) throw new Error("Gateway environment path must be a regular file")
  const text = await readFile(file, "utf8")
  const currentApi = /^QODER_PROXY_API_KEY=(.+)$/m.exec(text)?.[1]?.trim()
  const currentAdmin = /^QODER_PROXY_ADMIN_KEY=(.+)$/m.exec(text)?.[1]?.trim()
  if (currentAdmin) {
    if (currentAdmin.length < 32 || currentAdmin.length > 256 || !/^[\x21-\x7e]+$/.test(currentAdmin) || currentAdmin === currentApi) throw new Error("Existing request-log admin key is invalid or matches the gateway key")
    console.log("Existing gateway and log-admin keys preserved")
  } else {
    if (!currentApi || currentApi.length < 32) throw new Error("Existing gateway key is invalid; admin key was not added")
    const adminKey = `sk-qcn-admin-${randomBytes(32).toString("base64url")}`
    await appendFile(file, `${text.endsWith("\n") ? "" : "\n"}QODER_PROXY_ADMIN_KEY=${adminKey}\n`, { flag: "a", mode: 0o600 })
    console.log("Generated a separate private log-admin key; its value was not printed")
  }
}
await chmod(file, 0o600)
console.log(`Credential state directory: ${state}`)
