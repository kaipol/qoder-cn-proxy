const port = Number(process.env.QODER_PROXY_PORT || 8787)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid QODER_PROXY_PORT")
const base = `http://127.0.0.1:${port}`
const status = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(5000) })
if (!status.ok || (await status.json()).status !== "ok") throw new Error("Gateway health check failed")
const denied = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(5000) })
if (denied.status !== 401) throw new Error("Unauthenticated model request was not refused")
console.log("Health check passed; unauthenticated /v1/models returned 401")
if (process.argv.includes("--models")) {
  if (!process.env.QODER_PROXY_API_KEY) throw new Error("Gateway key must be provided through the environment")
  const response = await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${process.env.QODER_PROXY_API_KEY}` }, signal: AbortSignal.timeout(45000) })
  if (!response.ok) throw new Error(`Live model catalog failed: HTTP ${response.status}`)
  const listing = await response.json()
  if (listing.object !== "list" || !Array.isArray(listing.data)) throw new Error("Invalid model catalog")
  console.log(JSON.stringify({ object: "list", data: listing.data }, null, 2))
}
