import { mkdir, writeFile, stat, chmod } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

const options = Object.create(null)
for (let index = 2; index < process.argv.length; index += 2) {
  const name = process.argv[index]
  const value = process.argv[index + 1]
  if (!["--hostname", "--tunnel", "--credentials"].includes(name) || !value || options[name]) throw new Error("Usage: node configure-tunnel.mjs --hostname api.example.com --tunnel UUID [--credentials /absolute/path/UUID.json]")
  options[name] = value
}
const hostname = options["--hostname"] || ""
const tunnel = options["--tunnel"] || ""
if (hostname.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(hostname) || hostname.endsWith(".example") || hostname === "example.com" || hostname.endsWith(".example.com")) throw new Error("Provide your real lowercase DNS hostname, not an example or URL")
if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(tunnel)) throw new Error("Provide the actual named tunnel UUID")
const home = homedir()
let credentials = options["--credentials"] || join(home, ".cloudflared", `${tunnel}.json`)
if (credentials.startsWith("~/")) credentials = join(home, credentials.slice(2))
credentials = resolve(credentials)
if (!(await stat(credentials)).isFile()) throw new Error("Tunnel credential path is not a regular file")
const port = Number(process.env.QODER_PROXY_PORT || 8787)
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Use an unprivileged QODER_PROXY_PORT (1024–65535)")
const directory = join(home, ".config", "qoder-cn-proxy")
await mkdir(directory, { recursive: true, mode: 0o700 })
await chmod(directory, 0o700)
const file = join(directory, "cloudflared.yml")
const yaml = `tunnel: ${JSON.stringify(tunnel)}\ncredentials-file: ${JSON.stringify(credentials)}\ningress:\n  - hostname: ${JSON.stringify(hostname)}\n    service: http://127.0.0.1:${port}\n    originRequest:\n      connectTimeout: 10s\n  - service: http_status:404\n`
await writeFile(file, yaml, { flag: "wx", mode: 0o600 })
console.log(`Created ${file}; existing configurations are never overwritten`)
console.log("No DNS record created and no tunnel started. Validate, authorize publication, then run bash tunnel.sh start config.")
