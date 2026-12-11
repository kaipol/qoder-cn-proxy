import test from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { randomBytes } from "node:crypto"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { createGateway } from "./server.mjs"
import { createRuntime, createAccountPool } from "./runtime.mjs"
import { _internal } from "./vendor/qoder.mjs"
import { createAdminLockouts } from "./admin-lockout.mjs"
import { formatChinaIso, chinaDayOf, parseChinaTimestamp, newLogEntry, createRequestLog } from "./logging.mjs"
import { mkdtemp, rm, readFile, readdir, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const key = randomBytes(32).toString("hex")
const models = [{ id: "test-model", object: "model", created: 0, owned_by: "qoder-cn" }]

test("gateway authentication, OpenAI routes, validation and SSE", async () => {
  const received = []
  const runtime = {
    status: async () => ({ authenticated: false }),
    models: async () => models,
    chat: async (body, options) => {
      received.push({ body, options })
      if (body.stream) return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } })
      return Response.json({ object: "chat.completion", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] })
    },
  }
  const server = createGateway(runtime, { key, origins: ["https://client.example"], perMinute: 600, concurrency: 2, maxBody: 1024, timeout: 5000 }, () => {})
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const base = `http://127.0.0.1:${server.address().port}`
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }
  try {
    assert.deepEqual(await (await fetch(`${base}/healthz`)).json(), { status: "ok" })
    for (const path of ["/v1/models", "/v1/model", "/status", "/v1/chat/completions"]) {
      const denied = await fetch(base + path)
      assert.equal(denied.status, 401)
      assert.equal((await denied.json()).error.code, "invalid_api_key")
    }
    assert.equal((await fetch(`${base}/v1/models?api_key=${key}`)).status, 401)
    for (const path of ["/v1/models", "/v1/model"]) {
      assert.deepEqual(await (await fetch(base + path, { headers })).json(), { object: "list", data: models })
    }
    assert.equal((await fetch(`${base}/v1/models/test-model`, { headers })).status, 200)
    assert.equal((await fetch(`${base}/v1/models/missing`, { headers })).status, 404)
    assert.equal((await fetch(`${base}/v1/models`, { method: "POST", headers })).status, 405)
    assert.equal((await fetch(`${base}/v1/responses`, { method: "POST", headers })).status, 501)
    assert.equal((await fetch(`${base}/v1/chat/completions`, { method: "POST", headers, body: "{" })).status, 400)
    assert.equal((await fetch(`${base}/v1/chat/completions`, { method: "POST", headers, body: JSON.stringify({ model: "test-model", messages: [], stream: "true" }) })).status, 400)
    assert.equal((await fetch(`${base}/v1/chat/completions`, { method: "POST", headers, body: JSON.stringify({ text: "a".repeat(2000) }) })).status, 413)
    const body = { model: "test-model", messages: [{ role: "user", content: "hello" }] }
    const regular = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { ...headers, Cookie: "never-forward", "X-Untrusted-Header": "never-forward" }, body: JSON.stringify(body) })
    assert.equal(regular.status, 200)
    assert.equal((await regular.json()).choices[0].message.content, "ok")
    assert.deepEqual(received[0].options.headers, { "Content-Type": "application/json" })
    const stream = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers, body: JSON.stringify({ ...body, stream: true }) })
    assert.match(stream.headers.get("content-type"), /text\/event-stream/)
    assert.match(await stream.text(), /data: \[DONE\]/)
    assert.equal((await fetch(`${base}/v1/models`, { method: "OPTIONS", headers: { Origin: "https://bad.example" } })).status, 403)
    const cors = await fetch(`${base}/v1/models`, { method: "OPTIONS", headers: { Origin: "https://client.example" } })
    assert.equal(cors.status, 204)
    assert.equal(cors.headers.get("access-control-allow-origin"), "https://client.example")
    assert.match(cors.headers.get("access-control-allow-methods"), /DELETE/)
    assert.equal((await fetch(`${base}/v1/models`, { headers: { Origin: "https://client.example" } })).status, 401)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test("request logs capture metadata, content, usage and estimates behind a separate admin key", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qoder-request-log-test-"))
  const adminKey = randomBytes(32).toString("hex")
  const factor = 0.8
  const runtime = {
    status: async () => ({ authenticated: true }),
    models: async () => models,
    credits: async () => ({ available: true, plan: "Pro", resets_at: "2026-12-20T00:00:00.000Z", updated_at: "2026-12-11T00:00:00.000Z", windows: [{ name: "Total credits", usage_percent: 25, used: 250, total: 1000, remaining: 750, unit: "credits", aside: false }] }),
    resolveModel: async requested => ({ id: "DeepSeek-Flash", key: "dfmodel", name: "DeepSeek-Flash", rate: factor, rateWas: 1, rateKnown: true, rateWasKnown: true }),
    prepareChat: async (body, options) => ({ response: await runtime.chat(body, options), resolved: await runtime.resolveModel(body.model), account: { id: "test-account-id", label: "audit-account" } }),
    chat: async body => {
      if (body.stream) {
        const frame = value => `data: ${JSON.stringify(value)}\n\n`
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(frame({ choices: [{ delta: { content: "Answer includes Bearer pt-abcdefghijklmno-secret" }, finish_reason: null }] })))
            setTimeout(() => {
              controller.enqueue(new TextEncoder().encode(frame({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500, prompt_tokens_details: { cached_tokens: 100 }, completion_tokens_details: { reasoning_tokens: 50 } } }) + "data: [DONE]\n\n"))
              controller.close()
            }, 10)
          },
        })
        return new Response(stream, { headers: { "content-type": "text/event-stream" } })
      }
      return Response.json({
        id: "chatcmpl-test",
        object: "chat.completion",
        model: "DeepSeek-Flash",
        choices: [{ index: 0, message: { role: "assistant", content: "Answer includes Bearer pt-abcdefghijklmno-secret" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500, prompt_tokens_details: { cached_tokens: 100 }, completion_tokens_details: { reasoning_tokens: 50 } },
      })
    },
  }
  const server = createGateway(runtime, { key, adminKey, origins: [], perMinute: 600, concurrency: 2, maxBody: 1024 * 1024, timeout: 5000, logDir: directory, logRetentionDays: 7, logMaxContent: 2048, logMaxBytesPerDay: 1024 * 1024, logMaxRecordBytes: 64 * 1024 }, () => {})
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const request = { model: "DeepSeek-Flash", messages: [{ role: "user", content: "Use Bearer jt-abcdefghijklmno-secret and api_key=sk-qcn-abcdefghijklmnopqrstuvwxyz0123456789" }], max_tokens: 400, temperature: 0.2, stream: true }
    const modelList = await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${key}` } })
    assert.equal(modelList.status, 200)
    assert.equal((await fetch(`${base}/v1/chat/completions`, { method: "GET", headers: { Authorization: `Bearer ${key}` } })).status, 405)
    const response = await fetch(`${base}/v1/chat/completions?api_key=must-not-be-logged`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.42", "X-Forwarded-For": "198.51.100.77" },
      body: JSON.stringify(request),
    })
    assert.equal(response.status, 200)
    const responseText = await response.text()
    assert.match(responseText, /data: \[DONE\]/)
    const adminPage = await fetch(`${base}/admin/logs`)
    assert.equal(adminPage.status, 200)
    assert.match(adminPage.headers.get("content-type"), /text\/html/)
    assert.match(adminPage.headers.get("content-security-policy"), /frame-ancestors 'none'/)
    const pageText = await adminPage.text()
    assert.match(pageText, /type="password"/)
    assert.match(pageText, /Qoder 管理面板/)
    assert.match(pageText, /id="clearLogs"/)
    assert.match(pageText, /id="refreshCredits"/)
    assert.match(pageText, /id="creditWindows"/)
    assert.match(pageText, /id="accountAddForm"/)
    assert.match(pageText, /id="accountStrategy"/)
    assert.match(pageText, /id="accountList"/)
    assert.match(pageText, /window\.confirm\(/)
    assert.doesNotMatch(pageText, new RegExp(adminKey))
    const deniedWithGatewayKey = await fetch(`${base}/admin/api/logs`, { headers: { Authorization: `Bearer ${key}` } })
    assert.equal(deniedWithGatewayKey.status, 401)
    const deniedCreditsWithGatewayKey = await fetch(`${base}/admin/api/credits`, { headers: { Authorization: `Bearer ${key}` } })
    assert.equal(deniedCreditsWithGatewayKey.status, 401)
    const creditsResponse = await fetch(`${base}/admin/api/credits`, { headers: { "X-Admin-Key": adminKey } })
    assert.equal(creditsResponse.status, 200)
    const credits = await creditsResponse.json()
    assert.equal(credits.object, "account_credits")
    assert.equal(credits.windows[0].remaining, 750)
    assert.equal((await fetch(`${base}/admin/api/credits`, { method: "POST", headers: { "X-Admin-Key": adminKey } })).status, 405)
    const admin = await fetch(`${base}/admin/api/logs?limit=10`, { headers: { "X-Admin-Key": adminKey } })
    assert.equal(admin.status, 200)
    const result = await admin.json()
    assert.equal(result.data.length, 1)
    const entry = result.data.find(item => item.path === "/v1/chat/completions")
    assert.ok(entry)
    assert.equal(entry.client_ip, "203.0.113.42")
    assert.equal(entry.client_ip_source, "cloudflare_cf_connecting_ip")
    assert.equal(entry.forwarded_for_untrusted, "198.51.100.77")
    assert.equal(entry.model_requested, "DeepSeek-Flash")
    assert.equal(entry.model_key, "dfmodel")
    assert.equal(entry.account_id, "test-account-id")
    assert.equal(entry.account_label, "audit-account")
    assert.equal(entry.model_price_factor.current, factor)
    assert.equal(entry.model_price_factor.original, 1)
    assert.equal(entry.duration_ms >= 0, true)
    assert.equal(entry.response_complete, true)
    assert.equal(entry.response_bytes > 0, true)
    assert.equal(entry.performance.time_to_first_byte_ms >= 0, true)
    assert.equal(entry.stream, true)
    assert.equal(entry.performance.speed_basis, "qoder_upstream_usage")
    assert.equal(entry.performance.output_tokens_per_second === null || entry.performance.output_tokens_per_second > 0, true)
    assert.deepEqual(entry.tokens, {
      source: "qoder_upstream_usage",
      prompt: 1200,
      prompt_source: "qoder_upstream_usage",
      completion: 300,
      completion_source: "qoder_upstream_usage",
      total: 1500,
      total_source: "qoder_upstream_usage",
      cached_prompt: 100,
      reasoning: 50,
      prompt_estimate_method: null,
      completion_estimate_method: null,
    })
    assert.equal(entry.billing.actual_credits, null)
    assert.equal(entry.billing.estimated.value, 1200)
    assert.equal(entry.billing.estimated.unit, "price_factor_weighted_tokens")
    assert.equal(typeof entry.user_agent, "string")
    assert.equal(entry.query_keys.includes("api_key"), true)
    const serialized = JSON.stringify(entry)
    assert.doesNotMatch(serialized, /jt-abcdefghijklmno-secret|pt-abcdefghijklmno-secret|sk-qcn-abcdefghijklmnopqrstuvwxyz0123456789|must-not-be-logged/)
    assert.match(serialized, /REDACTED/)
    const files = await readdir(directory)
    assert.equal(files.length, 1)
    const directoryMode = (await stat(directory)).mode & 0o777
    const fileMode = (await stat(join(directory, files[0]))).mode & 0o777
    if (process.platform === "linux") {
      assert.equal(directoryMode, 0o700)
      assert.equal(fileMode, 0o600)
    }
    const file = await readFile(join(directory, files[0]), "utf8")
    assert.equal(file.endsWith("\n"), true)
    assert.equal((await fetch(`${base}/admin/api/logs`, { method: "DELETE", headers: { Authorization: `Bearer ${key}` } })).status, 401)
    const cleared = await fetch(`${base}/admin/api/logs`, { method: "DELETE", headers: { "X-Admin-Key": adminKey } })
    assert.equal(cleared.status, 200)
    assert.deepEqual(await cleared.json(), { object: "deleted", deleted_files: 1 })
    const afterClear = await fetch(`${base}/admin/api/logs?limit=10`, { headers: { "X-Admin-Key": adminKey } })
    assert.deepEqual((await afterClear.json()).data, [])
    assert.equal((await readdir(directory)).some(name => name.endsWith(".jsonl")), false)
    assert.equal((await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${key}` } })).status, 200)
    const afterModelList = await fetch(`${base}/admin/api/logs?limit=10`, { headers: { "X-Admin-Key": adminKey } })
    assert.deepEqual((await afterModelList.json()).data, [])
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  }
})

test("admin key lockout counts per IP, persists, expires, and unlocks", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qoder-admin-lockout-"))
  const file = join(directory, "admin-lockouts.json")
  let now = Date.parse("2026-12-11T00:00:00Z")
  try {
    const locks = await createAdminLockouts({ file, threshold: 3, windowMs: 15 * 60_000, banMs: 24 * 60 * 60_000, now: () => now })
    const otherProcess = await createAdminLockouts({ file, threshold: 3, windowMs: 15 * 60_000, banMs: 24 * 60 * 60_000, now: () => now })
    await locks.fail("198.51.100.12")
    const parallelFailures = await Promise.all([locks.fail("198.51.100.12"), otherProcess.fail("198.51.100.12")])
    assert.equal(parallelFailures.some(result => result.banned), true)
    assert.equal(await locks.remaining("198.51.100.12"), 24 * 60 * 60_000)
    const otherIp = await locks.fail("198.51.100.11")
    assert.equal(otherIp.banned, false)
    const restarted = await createAdminLockouts({ file, threshold: 3, windowMs: 15 * 60_000, banMs: 24 * 60 * 60_000, now: () => now })
    assert.equal(await restarted.remaining("198.51.100.12"), 24 * 60 * 60_000)
    assert.equal(await restarted.remaining("198.51.100.11"), 0)
    assert.deepEqual(await restarted.unlock("198.51.100.12"), { ip: "198.51.100.12", unlocked: true })
    assert.equal(await restarted.remaining("198.51.100.12"), 0)
    for (let i = 0; i < 2; i++) await restarted.fail("198.51.100.12")
    now += 15 * 60_000 + 1
    assert.deepEqual(await restarted.fail("198.51.100.12"), { banned: false, remaining_ms: 0, failures: 1 })
    await assert.rejects(restarted.unlock("not-an-ip"), /valid IP/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("Admin API bans one IP after three bad keys and allows protected local unlock", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qoder-admin-route-ban-"))
  const adminKey = randomBytes(32).toString("hex")
  const lockoutFile = join(directory, "admin-lockouts.json")
  const server = createGateway({ models: async () => models }, {
    key,
    adminKey,
    origins: [],
    perMinute: 600,
    concurrency: 1,
    maxBody: 4096,
    timeout: 5000,
    logDir: join(directory, "logs"),
    adminLockoutPath: lockoutFile,
    adminFailureThreshold: 3,
    adminFailureWindowMs: 60_000,
    adminBanMs: 60_000,
  }, () => {})
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const base = `http://127.0.0.1:${server.address().port}`
  const headers = ip => ({ "X-Admin-Key": adminKey, "CF-Connecting-IP": ip })
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal((await fetch(`${base}/admin/api/logs`, { headers: { ...headers("198.51.100.30"), "X-Admin-Key": "wrong" } })).status, 401)
    }
    assert.equal((await fetch(`${base}/admin/api/logs`, { headers: { ...headers("198.51.100.30"), "X-Admin-Key": "wrong" } })).status, 429)
    const locked = await fetch(`${base}/admin/api/logs`, { headers: headers("198.51.100.30") })
    assert.equal(locked.status, 429)
    assert.ok(Number(locked.headers.get("retry-after")) > 0)
    const modelApiAllowed = await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${key}` } })
    assert.equal(modelApiAllowed.status, 200)
    assert.equal((await fetch(`${base}/admin/api/logs`, { headers: headers("198.51.100.31") })).status, 200)
    for (let attempt = 0; attempt < 3; attempt++) {
      assert.equal((await fetch(`${base}/v1/models`, { headers: { Authorization: "Bearer wrong", "CF-Connecting-IP": "198.51.100.32" } })).status, 401)
    }
    assert.equal((await fetch(`${base}/admin/api/logs`, { headers: headers("198.51.100.32") })).status, 200)
    const remoteUnlock = await fetch(`${base}/admin/unlock-ip`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.30" },
      body: JSON.stringify({ ip: "198.51.100.30" }),
    })
    assert.equal(remoteUnlock.status, 403)
    const unlocked = await fetch(`${base}/admin/unlock-ip`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ip: "198.51.100.30" }),
    })
    assert.equal(unlocked.status, 200)
    assert.deepEqual(await unlocked.json(), { object: "admin_ip_unlock", ip: "198.51.100.30", unlocked: true })
    assert.equal((await fetch(`${base}/admin/api/logs`, { headers: headers("198.51.100.30") })).status, 200)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  }
})

test("admin lockout file byte limit fails closed without writing an unreadable snapshot", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qoder-admin-lockout-cap-"))
  const file = join(directory, "admin-lockouts.json")
  let now = Date.now()
  try {
    const locks = await createAdminLockouts({ file, threshold: 20, windowMs: 60_000, banMs: 60_000, maxRecords: 1000, maxFileBytes: 1024, now: () => now })
    let saturated = false
    let rejectedIp = ""
    for (let index = 0; index < 100; index++) {
      const ip = `192.0.2.${index + 1}`
      try { await locks.fail(ip) } catch (error) {
        assert.match(error.message, /size limit/)
        saturated = true
        rejectedIp = ip
        break
      }
    }
    assert.equal(saturated, true)
    const before = (await stat(file)).size
    assert.ok(before <= 1024)
    const restarted = await createAdminLockouts({ file, threshold: 20, windowMs: 60_000, banMs: 60_000, maxRecords: 1000, maxFileBytes: 1024, now: () => now })
    assert.equal(await restarted.remaining("192.0.2.1"), 0)
    assert.equal(await restarted.remaining(rejectedIp), 0)
    assert.ok((await stat(file)).size <= 1024)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("audit JSONL pagination retains same-millisecond records and date-only filters use UTC+08", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qoder-log-pagination-"))
  const requestLog = createRequestLog({ dir: directory, maxBytesPerDay: 1024 * 1024 })
  const started = "2026-12-11T00:30:00.000+08:00"
  try {
    for (const id of ["id-a", "id-b", "id-c"]) await requestLog.append({ request_id: id, started_at: started, method: "POST", path: "/v1/chat/completions", status: 200 })
    const first = await requestLog.list({ limit: 2, from: "2026-12-11", to: "2026-12-11" })
    assert.deepEqual(first.data.map(item => item.request_id), ["id-c", "id-b"])
    assert.ok(first.next_before.startsWith("c2."))
    const second = await requestLog.list({ limit: 2, from: "2026-12-11", to: "2026-12-11", before: first.next_before })
    assert.deepEqual(second.data.map(item => item.request_id), ["id-a"])
    const outside = await requestLog.list({ from: "2026-12-12", to: "2026-12-12" })
    assert.deepEqual(outside.data, [])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("audit pagination reads recent JSONL records from the file tail", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qoder-log-tail-page-"))
  const file = join(directory, "requests-2026-12-11.jsonl")
  const records = Array.from({ length: 120 }, (_, index) => ({
    request_id: `request-${String(index).padStart(4, "0")}`,
    started_at: `2026-12-11T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000+08:00`,
    status: 200,
    model_requested: "qwen4-test",
    request: { messages: [{ role: "user", content: "u".repeat(4096) }] },
    content: "a".repeat(2048),
  }))
  await writeFile(file, records.map(record => JSON.stringify(record)).join("\n") + "\n")
  const bytes = (await stat(file)).size
  const requestLog = createRequestLog({ dir: directory, maxBytesPerDay: 32 * 1024 * 1024 })
  try {
    const first = await requestLog.list({ limit: 10, model: "qwen4-test" })
    assert.equal(first.data.length, 10)
    assert.equal(first.data[0].request_id, "request-0119")
    assert.equal(first.data.at(-1).request_id, "request-0110")
    assert.ok(first.scanned_bytes < bytes / 3, `expected tail scan ${first.scanned_bytes} to be much smaller than ${bytes}`)
    assert.ok(first.next_before.startsWith("c2."))
    const second = await requestLog.list({ limit: 10, model: "qwen4-test", before: first.next_before })
    assert.equal(second.data.length, 10)
    assert.equal(second.data[0].request_id, "request-0109")
    assert.equal(second.data.at(-1).request_id, "request-0100")
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("audit timestamps and day rotation use China Standard Time", () => {
  const instant = Date.parse("2026-12-10T16:30:00.000Z")
  assert.equal(formatChinaIso(instant), "2026-12-11T00:30:00.000+08:00")
  assert.equal(chinaDayOf(instant), "2026-12-11")
  assert.equal(parseChinaTimestamp("2026-12-11T00:30"), instant)
  assert.equal(parseChinaTimestamp("2026-12-10T16:30:00Z"), instant)
  const request = { method: "POST", headers: {}, socket: { remoteAddress: "127.0.0.1" } }
  const entry = newLogEntry({ id: "tz", began: instant, req: request, url: new URL("http://localhost/v1/chat/completions"), socketIp: "127.0.0.1" })
  assert.equal(entry.started_at, "2026-12-11T00:30:00.000+08:00")
})

test("admin lockout uses Cloudflare IP only from a loopback connector", async () => {
  const { adminClientIp } = await import("./admin-lockout.mjs")
  assert.equal(adminClientIp({ socket: { remoteAddress: "127.0.0.1" }, headers: { "cf-connecting-ip": "203.0.113.20" } }), "203.0.113.20")
  assert.equal(adminClientIp({ socket: { remoteAddress: "198.51.100.3" }, headers: { "cf-connecting-ip": "203.0.113.20" } }), "198.51.100.3")
  assert.equal(adminClientIp({ socket: { remoteAddress: "127.0.0.1" }, headers: { "cf-connecting-ip": "203.0.113.20, 198.51.100.8" } }), "127.0.0.1")
})

test("admin-key command honors the configured environment file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qoder-admin-key-path-"))
  const environmentFile = join(directory, "custom-gateway.env")
  const expected = randomBytes(32).toString("hex")
  try {
    await writeFile(environmentFile, `QODER_PROXY_API_KEY=${randomBytes(32).toString("hex")}\nQODER_PROXY_ADMIN_KEY=${expected}\n`, { mode: 0o600 })
    const output = execFileSync(process.execPath, [fileURLToPath(new URL("./auth.mjs", import.meta.url)), "admin-key"], {
      encoding: "utf8",
      env: { ...process.env, QODER_PROXY_ENV_FILE: environmentFile },
      timeout: 10000,
    }).trim()
    assert.equal(output, expected)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("Admin account APIs enforce the separate key and expose only account metadata", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qoder-admin-accounts-"))
  const adminKey = randomBytes(32).toString("hex")
  const accountId = "12345678-1234-4234-8234-123456789abc"
  let strategy = "round_robin"
  let enabled = true
  const runtime = {
    accounts: async () => ({ accounts: [{ id: accountId, label: "Work", enabled, authenticated: true, expires_at: null }], strategy, max_accounts: 20 }),
    setStrategy: async value => { strategy = value; return { strategy } },
    startAccountLogin: async label => ({ id: "abcdefab-cdef-4abc-8def-abcdefabcdef", label, url: "https://qoder.cn/device/selectAccounts?test=1", status: "pending" }),
    getAccountLogin: id => id === "abcdefab-cdef-4abc-8def-abcdefabcdef" ? { id, label: "New", status: "pending", error: null } : null,
    updateAccount: async (id, fields) => { enabled = fields.enabled; return { id, label: "Work", enabled, authenticated: true } },
    removeAccount: async id => ({ id, removed: true }),
  }
  const server = createGateway(runtime, { key, adminKey, origins: ["https://client.example"], perMinute: 600, concurrency: 2, maxBody: 1024 * 1024, timeout: 5000, adminLockoutPath: join(directory, "lockouts.json") }, () => {})
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const base = `http://127.0.0.1:${server.address().port}`
  const headers = { "X-Admin-Key": adminKey, "Content-Type": "application/json" }
  try {
    assert.equal((await fetch(`${base}/admin/api/accounts`)).status, 401)
    assert.equal((await fetch(`${base}/admin/api/accounts`, { headers: { Authorization: `Bearer ${key}` } })).status, 401)
    const listed = await fetch(`${base}/admin/api/accounts`, { headers })
    assert.equal(listed.status, 200)
    const result = await listed.json()
    assert.equal(result.accounts[0].label, "Work")
    assert.equal(Object.hasOwn(result.accounts[0], "access"), false)
    const login = await fetch(`${base}/admin/api/accounts/login`, { method: "POST", headers, body: JSON.stringify({ label: "New" }) })
    assert.equal(login.status, 202)
    assert.match((await login.json()).url, /^https:\/\/qoder\.cn\//)
    assert.equal((await fetch(`${base}/admin/api/accounts/login/abcdefab-cdef-4abc-8def-abcdefabcdef`, { headers })).status, 200)
    const strategyResponse = await fetch(`${base}/admin/api/accounts`, { method: "PATCH", headers, body: JSON.stringify({ strategy: "random" }) })
    assert.equal(strategyResponse.status, 200)
    assert.equal((await strategyResponse.json()).strategy, "random")
    const disabled = await fetch(`${base}/admin/api/accounts/${accountId}`, { method: "PATCH", headers, body: JSON.stringify({ enabled: false }) })
    assert.equal(disabled.status, 200)
    assert.equal((await disabled.json()).enabled, false)
    const removed = await fetch(`${base}/admin/api/accounts/${accountId}`, { method: "DELETE", headers })
    assert.deepEqual(await removed.json(), { object: "qoder_account_removed", id: accountId, removed: true })
    const cors = await fetch(`${base}/admin/api/accounts`, { method: "OPTIONS", headers: { Origin: "https://client.example" } })
    assert.equal(cors.status, 204)
    assert.match(cors.headers.get("access-control-allow-methods"), /PATCH/)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  }
})

test("runtime replaces login state and recovers a stale model catalog", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qoder-gateway-test-"))
  const originalFetch = globalThis.fetch
  let catalogs = 0
  let refreshes = 0
  try {
    const runtime = await createRuntime(directory)
    await runtime.saveAuth({ access: "old-device", uid: "test-user", deviceChat: true, pat: "old-test-value" })
    await runtime.replaceAuth({ access: "test-job", refresh: "test-refresh", uid: "test-user", machineId: "test-machine-id", expires: Date.now() + 86400000 })
    assert.equal((await runtime.getAuth()).deviceChat, undefined)
    assert.equal((await runtime.getAuth()).pat, undefined)
    globalThis.fetch = async (input, options) => {
      const url = String(input)
      if (url.includes("/api/v1/jobToken/refresh")) {
        refreshes++
        return Response.json({ token: "renewed-test-job", refresh_token: "renewed-test-refresh", expires_in: 86400000 })
      }
      if (url.includes("/api/v1/userinfo")) return Response.json({ uid: "test-user" })
      if (url.includes("/algo/api/v2/model/list")) {
        catalogs++
        return Response.json({ app: [
          { key: "paid", enable: catalogs > 1, price_factor: 1 },
          { key: "free", enable: true, price_factor: 0 },
        ] })
      }
      throw new Error("Unexpected mocked URL")
    }
    assert.deepEqual((await runtime.models()).map(model => model.id), ["paid", "free"])
    assert.equal(refreshes, 1)
    assert.equal((await runtime.getAuth()).access, "renewed-test-job")
    assert.equal((await runtime.getAuth()).refresh, "renewed-test-refresh")
    const cancelRuntime = await createRuntime(join(directory, "cancel"))
    await cancelRuntime.replaceAuth({ access: "cancel-job", refresh: "cancel-refresh", uid: "test-user", machineId: "test-machine-id", expires: Date.now() + 86400000 })
    const controller = new AbortController()
    let entered
    const requested = new Promise(resolve => { entered = resolve })
    globalThis.fetch = async (input, options) => {
      entered()
      return new Promise((resolve, reject) => {
        options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true })
        if (options.signal.aborted) reject(options.signal.reason)
      })
    }
    const cancelled = cancelRuntime.models({ signal: controller.signal })
    await requested
    controller.abort(new Error("test cancelled"))
    await assert.rejects(cancelled, /test cancelled/)
  } finally {
    globalThis.fetch = originalFetch
    await rm(directory, { recursive: true, force: true })
  }
})

test("runtime exposes friendly model names and maps them back to Qoder keys", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qoder-gateway-alias-"))
  const originalFetch = globalThis.fetch
  const chatBodies = []
  let usageReads = 0
  const listing = {
    app: [
      { key: "dfmodel", display_name: "DeepSeek-4.1-flash", enable: true, price_factor: 0, is_vl: false, is_reasoning: false, max_input_tokens: 131072 },
      { key: "qfmodel", display_name: "Qwen3.8-Flash", enable: true, price_factor: 0, is_vl: true, is_reasoning: false, max_input_tokens: 131072 },
      { key: "dupmodel", display_name: "Shared Name", enable: true, price_factor: 1, max_input_tokens: 32768 },
      { key: "dupmodel2", display_name: "Shared Name", enable: true, price_factor: 1, max_input_tokens: 32768 },
    ],
  }
  try {
    const runtime = await createRuntime(directory)
    await runtime.replaceAuth({ access: "test-job", refresh: "test-refresh", deviceToken: "test-device-token", deviceRefresh: "test-device-refresh", uid: "test-user", machineId: "test-machine-id", expires: Date.now() + 86400000 })
    const frame = chunk => `data: ${JSON.stringify({ statusCodeValue: 200, body: JSON.stringify(chunk) })}\n\n`
    globalThis.fetch = async (input, options = {}) => {
      const url = String(input)
      if (url.includes("/algo/api/v2/model/list")) return Response.json(listing)
      if (url.includes("/api/v1/userinfo")) return Response.json({ uid: "test-user" })
      if (url.includes("/sash/api/v2/me/usage")) {
        usageReads++
        assert.equal(options.headers.Authorization, "Bearer test-device-token")
        return Response.json({ displayMode: "qoder", qoderUsage: {
          userType: "personal_pro",
          expiresAt: "2026-12-20T00:00:00.000Z",
          userQuota: { total: 1000, used: 100 },
          addOnQuota: { total: 500, remaining: 250 },
          orgResourcePackage: { total: 800, used: 100 },
          dedicatedResourcePackages: [{ name: "Dedicated", total: 2000, used: 250, unit: "credits", expiresAt: "2026-12-18T00:00:00.000Z" }],
        } })
      }
      if (url.includes("/algo/api/v2/service/pro/sse/agent_chat_generation")) {
        chatBodies.push(JSON.parse(_internal.decodeBody(options.body)))
        return new Response(frame({ choices: [{ delta: { content: "OK" }, finish_reason: null }] }) + frame({ choices: [{ delta: {}, finish_reason: "stop" }] }), { headers: { "content-type": "text/event-stream" } })
      }
      throw new Error("Unexpected mocked URL")
    }
    const models = await runtime.models()
    assert.deepEqual(models.map(model => model.id), ["DeepSeek-4.1-flash", "Qwen3.8-Flash", "dupmodel", "dupmodel2"])
    assert.equal(models[0].qoder_model_key, "dfmodel")
    assert.equal(models[1].qoder_model_key, "qfmodel")
    const request = { model: "DeepSeek-4.1-flash", messages: [{ role: "user", content: "hi" }], max_tokens: 32, stream: false }
    const response = await runtime.chat(request, { headers: { "Content-Type": "application/json" } })
    const failure = response.status === 200 ? "" : await response.clone().text()
    assert.equal(response.status, 200, failure)
    assert.equal(chatBodies[0].business.model_key, "dfmodel")
    assert.equal(chatBodies[0].model_config.key, "dfmodel")
    assert.equal((await response.json()).model, "DeepSeek-4.1-flash")
    const internal = await runtime.chat({ ...request, model: "dfmodel" }, { headers: { "Content-Type": "application/json" } })
    assert.equal(internal.status, 200)
    assert.equal(chatBodies[1].business.model_key, "dfmodel")
    const folded = await runtime.chat({ ...request, model: "deepseek-4.1-FLASH" }, { headers: { "Content-Type": "application/json" } })
    assert.equal(folded.status, 200)
    assert.equal(chatBodies[2].business.model_key, "dfmodel")
    const usage = await runtime.credits()
    assert.equal(usage.available, true)
    assert.equal(usage.plan, "personal_pro")
    assert.equal(usageReads, 1)
    const total = usage.windows.find(window => window.name === "Total credits")
    assert.equal(total.used, 450)
    assert.equal(total.total, 2300)
    assert.equal(total.remaining, 1850)
    assert.equal(total.usage_percent, 100 * 450 / 2300)
    assert.equal(usage.windows.find(window => window.name === "Credits").aside, true)
    assert.equal(usage.windows.find(window => window.name === "Dedicated").runs_out, 1750)
  } finally {
    globalThis.fetch = originalFetch
    await rm(directory, { recursive: true, force: true })
  }
})

test("account pool isolates credentials, migrates legacy auth, and dispatches by strategy", async () => {
  const directory = await mkdtemp(join(tmpdir(), "qoder-account-pool-"))
  const transientFailures = new Set()
  const runtimeCreations = new Map()
  let forcedLoginUid = null
  const identity = accountDirectory => String(accountDirectory).split(/[\\/]/).at(-1)
  const runtimeFactory = async accountDirectory => {
    const id = identity(accountDirectory)
    runtimeCreations.set(id, (runtimeCreations.get(id) || 0) + 1)
    const authFile = join(accountDirectory, "auth.json")
    const getAuth = async () => {
      try { return JSON.parse(await readFile(authFile, "utf8")) }
      catch (error) { if (error.code === "ENOENT") return null; throw error }
    }
    return {
      async login() {
        return { url: "https://qoder.cn/device/selectAccounts?test=1", callback: async () => ({ type: "success", access: `secret-${id}`, refresh: `refresh-${id}`, uid: forcedLoginUid || id, expires: Date.now() + 3600000 }) }
      },
      async replaceAuth(auth) { await writeFile(authFile, JSON.stringify(auth), { mode: 0o600 }) },
      async getAuth() { return getAuth() },
      async status() { const auth = await getAuth(); return { authenticated: Boolean(auth?.access), expires_at: auth?.expires || null } },
      async models() {
        const auth = await getAuth()
        return auth ? [{ id: "shared-model", name: "Shared Model", qoder_model_key: `key-${auth.uid}`, qoder_price_factor: 1 }] : []
      },
      async resolveModel(requested) {
        const auth = await getAuth()
        return auth && requested.toLowerCase() === "shared-model" ? { id: "shared-model", key: `key-${auth.uid}`, name: "Shared Model", rate: 1, rateKnown: true } : null
      },
      async chat() {
        const auth = await getAuth()
        if (transientFailures.delete(auth.uid)) return new Response("quota", { status: 429 })
        return Response.json({ model: "shared-model", choices: [{ message: { role: "assistant", content: auth.uid }, finish_reason: "stop" }] })
      },
      async credits() { const auth = await getAuth(); return { available: true, plan: auth.uid, windows: [{ name: "Credits", amount: 1, limit: 10, used: 10, unit: "credits", display: "1 / 10 credits" }] } },
    }
  }
  try {
    const pool = await createAccountPool(directory, { runtimeFactory, maxAccounts: 5 })
    const alphaFlow = await pool.startAccountLogin("Alpha")
    assert.equal(new URL(alphaFlow.url).origin, "https://qoder.cn")
    await pool.waitForAccountLogin(alphaFlow.id)
    const betaFlow = await pool.startAccountLogin("Beta")
    await pool.waitForAccountLogin(betaFlow.id)
    forcedLoginUid = alphaFlow.id
    const duplicateFlow = await pool.startAccountLogin("Duplicate")
    await assert.rejects(pool.waitForAccountLogin(duplicateFlow.id), { code: "duplicate_qoder_account" })
    assert.equal(pool.getAccountLogin(duplicateFlow.id).status, "failed")
    forcedLoginUid = null
    let listed = await pool.accounts()
    assert.equal(listed.accounts.length, 2)
    assert.equal(listed.strategy, "round_robin")
    assert.equal(Object.hasOwn(listed.accounts[0], "access"), false)
    const alphaAuth = JSON.parse(await readFile(join(directory, "accounts", alphaFlow.id, "auth.json"), "utf8"))
    const betaAuth = JSON.parse(await readFile(join(directory, "accounts", betaFlow.id, "auth.json"), "utf8"))
    assert.notEqual(alphaAuth.access, betaAuth.access)
    if (process.platform === "linux") {
      assert.equal((await stat(join(directory, "accounts", alphaFlow.id))).mode & 0o777, 0o700)
      assert.equal((await stat(join(directory, "accounts", alphaFlow.id, "auth.json"))).mode & 0o777, 0o600)
    }
    const models = await pool.models()
    assert.equal(models.length, 1)
    assert.equal(models[0].qoder_available_accounts, 2)
    assert.equal(models[0].qoder_model_key, null)
    const selected = []
    for (let i = 0; i < 3; i++) {
      const prepared = await pool.prepareChat({ model: "shared-model", messages: [{ role: "user", content: "hi" }] })
      selected.push(prepared.account.id)
      const payload = await prepared.response.json()
      assert.equal(payload.choices[0].message.content, prepared.account.id)
      assert.equal(prepared.resolved.key, `key-${prepared.account.id}`)
    }
    assert.notEqual(selected[0], selected[1])
    assert.equal(selected[0], selected[2])
    const accountOrder = (await pool.accounts()).accounts.map(account => account.id)
    const willFail = accountOrder[1]
    transientFailures.add(willFail)
    const failedOver = await pool.prepareChat({ model: "shared-model", messages: [{ role: "user", content: "hi" }] })
    assert.notEqual(failedOver.account.id, willFail)
    const parallel = await Promise.all([
      pool.prepareChat({ model: "shared-model", messages: [{ role: "user", content: "hi" }] }),
      pool.prepareChat({ model: "shared-model", messages: [{ role: "user", content: "hi" }] }),
    ])
    assert.notEqual(parallel[0].account.id, parallel[1].account.id)
    const credits = await pool.credits()
    assert.equal(credits.accounts.length, 2)
    assert.notEqual(credits.accounts[0].plan, credits.accounts[1].plan)
    await pool.updateAccount(alphaFlow.id, { enabled: false })
    const onlyBeta = await pool.prepareChat({ model: "shared-model", messages: [{ role: "user", content: "hi" }] })
    assert.equal(onlyBeta.account.id, betaFlow.id)
    await pool.setStrategy("random")
    assert.equal((await pool.accounts()).strategy, "random")
    const restartedPool = await createAccountPool(directory, { runtimeFactory, maxAccounts: 5 })
    assert.equal((await restartedPool.accounts()).strategy, "random")
    await assert.rejects(pool.setStrategy("unknown"), { code: "invalid_account_strategy" })
    await pool.removeAccount(alphaFlow.id)
    await assert.rejects(readFile(join(directory, "accounts", alphaFlow.id, "auth.json")), { code: "ENOENT" })

    const legacyDirectory = await mkdtemp(join(tmpdir(), "qoder-account-migrate-"))
    try {
      await writeFile(join(legacyDirectory, "auth.json"), JSON.stringify({ type: "oauth", access: "legacy-secret", uid: "legacy-user", expires: Date.now() + 60000 }), { mode: 0o600 })
      const legacyPool = await createAccountPool(legacyDirectory, { runtimeFactory })
      const [legacyAccounts, legacyAccountsConcurrent] = await Promise.all([legacyPool.accounts(), legacyPool.accounts()])
      assert.deepEqual(legacyAccounts.accounts.map(account => account.id), ["legacy"])
      assert.deepEqual(legacyAccountsConcurrent.accounts.map(account => account.id), ["legacy"])
      assert.equal(runtimeCreations.get(identity(legacyDirectory)), 1)
      assert.equal(legacyAccounts.accounts[0].label, "主账号")
      assert.equal(JSON.parse(await readFile(join(legacyDirectory, "auth.json"), "utf8")).access, "legacy-secret")
      await assert.rejects(readFile(join(legacyDirectory, "accounts", "legacy", "auth.json")), { code: "ENOENT" })
    } finally { await rm(legacyDirectory, { recursive: true, force: true }) }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("admin panel formats UTC+08, filters internal markup, and keeps cached token details", async () => {
  const html = await readFile(new URL("./admin-panel.html", import.meta.url), "utf8")
  const timeBody = /const chinaTime = value => \{([\s\S]*?)\n  \};/.exec(html)?.[1]
  assert.ok(timeBody)
  const formatChinaTime = new Function("value", timeBody)
  assert.equal(formatChinaTime(null), "")
  assert.equal(formatChinaTime(""), "")
  assert.equal(formatChinaTime("2026-12-11T06:00:00.000Z"), "2026-12-11 14:00:00 (UTC+08:00)")
  const cleanBody = /const cleanVisibleText = value => \{([\s\S]*?)\n  \};/.exec(html)?.[1]
  assert.ok(cleanBody)
  const cleanVisibleText = new Function("value", cleanBody)
  const visible = cleanVisibleText("<system-reminder>private context</system-reminder><user_query>@image#1:clip.png请解释这个图</user_query><user_query><image_local_path>C:\\\\private\\\\clip.png</image_local_path>[image omitted: unsupported]</user_query>")
  assert.equal(visible, "请解释这个图")
  assert.equal(cleanVisibleText("Before <tool_call>run command</tool_call> after"), "Before  after")
  assert.equal(cleanVisibleText("Before <function_calls><invoke name=\\\"run\\\">secret</invoke></function_calls> after"), "Before  after")
  assert.match(html, /metricCard\("缓存 Token", usage\.cached_prompt/)
  assert.match(html, /metricCard\("输入 Token", tokenValue\(usage\.prompt/)
  assert.match(html, /metricCard\("输出 Token", tokenValue\(usage\.completion/)
  assert.match(html, /metricCard\("总 Token", tokenValue\(usage\.total/)
  assert.match(html, /details\.addEventListener\("toggle"/)
  assert.doesNotMatch(html, /包含 \$\{item\.tool_calls\.length\} 个工具调用/)
})

test("adapter rejects empty or truncated streams rather than synthesizing success", async () => {
  const frame = chunk => `data: ${JSON.stringify({ statusCodeValue: 200, body: JSON.stringify(chunk) })}\n\n`
  const collect = async text => {
    async function* body() { if (text) yield Buffer.from(text) }
    const result = []
    for await (const event of _internal.events(body())) result.push(event)
    return result
  }
  assert.equal((await collect("")).at(-1).error.status, 502)
  const partial = await collect(frame({ choices: [{ delta: { content: "partial" }, finish_reason: null }] }))
  assert.equal(partial.at(-1).error.status, 502)
  assert.equal(partial.some(event => event.stop), false)
  const complete = await collect(frame({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }))
  assert.equal(complete.at(-1).stop, "stop")
  const marked = await collect(frame({ choices: [{ delta: { content: "ok" } }] }) + "data: [DONE]\n\n")
  assert.equal(marked.at(-1).stop, "stop")
})

test("cancelled catalog requests release the gateway concurrency slot", async () => {
  let slow = true
  const runtime = {
    models: ({ signal }) => slow ? new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })) : Promise.resolve(models),
  }
  const server = createGateway(runtime, { key, origins: [], perMinute: 600, concurrency: 1, maxBody: 1024, timeout: 20 }, () => {})
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const url = `http://127.0.0.1:${server.address().port}/v1/models`
  try {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${key}` } })
    assert.equal(response.status, 504)
    slow = false
    assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${key}` } })).status, 200)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test("gateway enforces a global request budget", async () => {
  const server = createGateway({ models: async () => models }, { key, origins: [], perMinute: 1, concurrency: 1, maxBody: 1024, timeout: 5000 }, () => {})
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const url = `http://127.0.0.1:${server.address().port}/v1/models`
  try {
    assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${key}` } })).status, 200)
    assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${key}` } })).status, 429)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})
