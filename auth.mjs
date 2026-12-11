import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { createRuntime } from "./runtime.mjs"

const command = process.argv[2] || "status"
if (command === "admin-key") {
  const file = process.env.QODER_PROXY_ENV_FILE || join(homedir(), ".config", "qoder-cn-proxy", "gateway.env")
  const text = await readFile(file, "utf8")
  const key = /^QODER_PROXY_ADMIN_KEY=(.+)$/m.exec(text)?.[1]?.trim()
  if (!key) throw new Error("No log-admin key is configured; run node setup.mjs, then restart the gateway")
  console.log(key)
} else {
  const runtime = await createRuntime()
  if (command === "status") {
    console.log(JSON.stringify(await runtime.status(), null, 2))
  } else if (command === "login") {
    const flow = await runtime.login()
    console.log("Open this official Qoder CN URL in your own browser and authorize:")
    console.log(flow.url)
    console.log("Waiting for authorization (up to 15 minutes). No tokens will be printed.")
    const result = await flow.callback()
    if (result.type !== "success" || !result.access || !result.uid) throw new Error("Qoder CN authorization did not return a complete credential")
    await runtime.replaceAuth(result)
    console.log("Qoder CN authorization saved successfully. Restart is not required.")
  } else {
    throw new Error("Usage: node auth.mjs [login|status|admin-key]")
  }
}
