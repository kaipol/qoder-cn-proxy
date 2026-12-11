import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { createAccountPool } from "./runtime.mjs"

const command = process.argv[2] || "status"
if (command === "admin-key") {
  const file = process.env.QODER_PROXY_ENV_FILE || join(homedir(), ".config", "qoder-cn-proxy", "gateway.env")
  const text = await readFile(file, "utf8")
  const key = /^QODER_PROXY_ADMIN_KEY=(.+)$/m.exec(text)?.[1]?.trim()
  if (!key) throw new Error("No log-admin key is configured; run node setup.mjs, then restart the gateway")
  console.log(key)
} else {
  const environmentFile = process.env.QODER_PROXY_ENV_FILE || join(homedir(), ".config", "qoder-cn-proxy", "gateway.env")
  let environmentText = ""
  try { environmentText = await readFile(environmentFile, "utf8") } catch (error) { if (error.code !== "ENOENT") throw error }
  const configuredMax = Number(process.env.QODER_PROXY_MAX_ACCOUNTS || /^QODER_PROXY_MAX_ACCOUNTS=([0-9]+)$/m.exec(environmentText)?.[1] || 20)
  if (!Number.isSafeInteger(configuredMax) || configuredMax < 1 || configuredMax > 100) throw new Error("QODER_PROXY_MAX_ACCOUNTS must be between 1 and 100")
  const runtime = await createAccountPool(undefined, { maxAccounts: configuredMax })
  if (command === "status") {
    console.log(JSON.stringify(await runtime.status(), null, 2))
  } else if (command === "accounts") {
    console.log(JSON.stringify(await runtime.accounts(), null, 2))
  } else if (command === "login" || command === "add-account") {
    const label = process.argv.slice(3).join(" ").trim() || (command === "login" ? "Qoder CN account" : "")
    if (!label) throw new Error("Usage: node auth.mjs add-account <label>")
    const flow = await runtime.startAccountLogin(label)
    console.log("Open this official Qoder CN URL in your own browser and authorize:")
    console.log(flow.url)
    console.log("Waiting for authorization (up to 15 minutes). No tokens will be printed.")
    await runtime.waitForAccountLogin(flow.id)
    console.log(`Qoder CN account '${flow.label}' authorized and saved. Restart is not required.`)
  } else {
    throw new Error("Usage: node auth.mjs [login [label]|add-account <label>|accounts|status|admin-key]")
  }
}
