import { createServer } from "node:http"
import { readFile } from "node:fs/promises"
import { createHash, randomUUID, timingSafeEqual } from "node:crypto"
import { PassThrough, Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { pathToFileURL } from "node:url"
import { join } from "node:path"
import { createAccountPool, stateDirectory } from "./runtime.mjs"
import { applyRequestBody, createRequestLog, defaultLogDirectory, defaultLogMaxBytesPerDay, defaultLogMaxRecordBytes, finalizeRequestMetrics, formatChinaIso, newLogEntry, parseChinaTimestamp, summarizeChatResponse } from "./logging.mjs"
import { adminClientIp, createAdminLockouts } from "./admin-lockout.mjs"

const digest = value => createHash("sha256").update(value).digest()
const isLoopback = address => address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1"
const adminPanelPath = new URL("./admin-panel.html", import.meta.url)
const serveAdminPanel = async res => {
  const nonce = randomUUID().replaceAll("-", "")
  const panel = (await readFile(adminPanelPath, "utf8")).replaceAll("__NONCE__", nonce)
  res.statusCode = 200
  res.setHeader("Content-Type", "text/html; charset=utf-8")
  res.setHeader("Cache-Control", "no-store, max-age=0")
  res.setHeader("Pragma", "no-cache")
  res.setHeader("X-Frame-Options", "DENY")
  res.setHeader("Referrer-Policy", "no-referrer")
  res.setHeader("Content-Security-Policy", `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`)
  res.end(panel)
}
const fail = (status, message, code, type = "invalid_request_error") => Object.assign(new Error(message), { status, code, type })
const integer = (name, fallback, min, max) => {
  const value = Number(process.env[name] ?? fallback)
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`)
  return value
}

export function configuration() {
  const key = process.env.QODER_PROXY_API_KEY || ""
  if (key.length < 32 || key.length > 256 || !/^[\x21-\x7e]+$/.test(key)) throw new Error("QODER_PROXY_API_KEY must contain 32–256 printable ASCII characters without spaces")
  const adminKey = process.env.QODER_PROXY_ADMIN_KEY || ""
  if (adminKey && (adminKey.length < 32 || adminKey.length > 256 || !/^[\x21-\x7e]+$/.test(adminKey) || adminKey === key)) throw new Error("QODER_PROXY_ADMIN_KEY must be a distinct 32–256 character printable ASCII key")
  const origins = (process.env.QODER_PROXY_CORS_ORIGINS || "").split(",").map(value => value.trim()).filter(Boolean)
  for (const origin of origins) {
    if (origin === "*" || new URL(origin).origin !== origin) throw new Error("CORS origins must be explicit origins, not wildcards or URLs with paths")
  }
  return {
    key,
    adminKey,
    host: "127.0.0.1",
    port: integer("QODER_PROXY_PORT", 8787, 1, 65535),
    maxBody: integer("QODER_PROXY_MAX_BODY", 8 * 1024 * 1024, 1024, 64 * 1024 * 1024),
    concurrency: integer("QODER_PROXY_CONCURRENCY", 2, 1, 16),
    maxAccounts: integer("QODER_PROXY_MAX_ACCOUNTS", 20, 1, 100),
    perMinute: integer("QODER_PROXY_REQUESTS_PER_MINUTE", 30, 1, 600),
    timeout: integer("QODER_PROXY_TIMEOUT_MS", 65 * 60 * 1000, 1000, 70 * 60 * 1000),
    origins,
    logDir: process.env.QODER_PROXY_LOG_DIR || defaultLogDirectory(),
    logMaxContent: integer("QODER_PROXY_LOG_MAX_CONTENT", 65536, 1024, 16 * 1024 * 1024),
    logRetentionDays: integer("QODER_PROXY_LOG_RETENTION_DAYS", 7, 1, 365),
    logMaxBytesPerDay: integer("QODER_PROXY_LOG_MAX_BYTES_PER_DAY", defaultLogMaxBytesPerDay, 1024 * 1024, 1024 * 1024 * 1024),
    logMaxRecordBytes: integer("QODER_PROXY_LOG_MAX_RECORD_BYTES", defaultLogMaxRecordBytes, 16 * 1024, 16 * 1024 * 1024),
    logCaptureBytes: integer("QODER_PROXY_LOG_CAPTURE_BYTES", 8 * 1024 * 1024, 256 * 1024, 64 * 1024 * 1024),
    adminLockoutPath: process.env.QODER_PROXY_ADMIN_LOCKOUT_PATH || join(stateDirectory(), "admin-lockouts.json"),
    adminFailureThreshold: integer("QODER_PROXY_ADMIN_FAILURE_THRESHOLD", 3, 1, 20),
    adminFailureWindowMs: integer("QODER_PROXY_ADMIN_FAILURE_WINDOW_MS", 15 * 60 * 1000, 60 * 1000, 24 * 60 * 60 * 1000),
    adminBanMs: integer("QODER_PROXY_ADMIN_BAN_MS", 24 * 60 * 60 * 1000, 60 * 1000, 30 * 24 * 60 * 60 * 1000),
    adminLockoutMaxRecords: integer("QODER_PROXY_ADMIN_LOCKOUT_MAX_RECORDS", 10000, 100, 100000),
    adminLockoutMaxFileBytes: integer("QODER_PROXY_ADMIN_LOCKOUT_MAX_FILE_BYTES", 4 * 1024 * 1024, 1024, 16 * 1024 * 1024),
  }
}

export function createGateway(runtime, config, log = console.log) {
  if (!config.key || config.key.length < 32) throw new Error("A strong API key is required")
  const expected = digest(config.key)
  const expectedAdmin = config.adminKey ? digest(config.adminKey) : null
  const adminLockoutPath = config.adminLockoutPath || join(stateDirectory(), "admin-lockouts.json")
  const noAdminLockouts = { remaining: async () => 0, fail: async () => ({ banned: false, remaining_ms: 0, failures: 0 }), success: async () => {}, unlock: async ip => ({ ip, unlocked: false }) }
  const adminLockoutsPromise = expectedAdmin ? createAdminLockouts({
    file: adminLockoutPath,
    threshold: config.adminFailureThreshold ?? 3,
    windowMs: config.adminFailureWindowMs ?? 15 * 60 * 1000,
    banMs: config.adminBanMs ?? 24 * 60 * 60 * 1000,
    maxRecords: config.adminLockoutMaxRecords ?? 10000,
    maxFileBytes: config.adminLockoutMaxFileBytes ?? 4 * 1024 * 1024,
  }) : Promise.resolve(noAdminLockouts)
  const maxContent = config.logMaxContent ?? 65536
  const requestLog = createRequestLog({ dir: config.logDir, maxContent, retentionDays: config.logRetentionDays ?? 7, maxBytesPerDay: config.logMaxBytesPerDay ?? defaultLogMaxBytesPerDay, maxRecordBytes: config.logMaxRecordBytes ?? defaultLogMaxRecordBytes })
  const captureLimit = config.logCaptureBytes ?? 8 * 1024 * 1024
  let adminAllowance = 60
  let adminUpdated = Date.now()
  let active = 0
  let allowance = config.perMinute
  let updated = Date.now()
  const server = createServer(async (req, res) => {
    const id = randomUUID()
    const began = Date.now()
    let path = "invalid"
    let admitted = false
    let entry = null
    let chatCapture = null
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error("Gateway timeout")), config.timeout).unref()
    req.once("aborted", () => controller.abort())
    res.once("close", () => { if (!res.writableEnded) controller.abort() })
    res.setHeader("X-Request-Id", id)
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Cache-Control", "no-store")
    const json = (status, body) => {
      res.statusCode = status
      res.setHeader("Content-Type", "application/json; charset=utf-8")
      res.end(JSON.stringify(body))
      if (entry && body && typeof body === "object") {
        if (body.error) entry.error = { message: body.error.message, code: body.error.code, type: body.error.type }
        if (Array.isArray(body.data) && path.startsWith("/v1/model")) entry.model_count = body.data.length
        if (body.model) entry.model_served = body.model
      }
    }
    try {
      const url = new URL(req.url, "http://localhost")
      path = url.pathname
      if ((req.method === "GET" || req.method === "HEAD") && path === "/healthz") {
        json(200, { status: "ok" })
        return
      }
      const origin = req.headers.origin
      if (origin && config.origins.includes(origin)) {
        res.setHeader("Access-Control-Allow-Origin", origin)
        res.setHeader("Vary", "Origin")
        res.setHeader("Access-Control-Expose-Headers", "X-Request-Id, Retry-After")
      }
      if (req.method === "OPTIONS") {
        if (!origin || !config.origins.includes(origin)) throw fail(403, "Origin is not allowed", "cors_denied")
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS")
        res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Request-Id, X-Admin-Key")
        res.statusCode = 204
        res.end()
        return
      }
      const unlockAdminIp = path === "/admin/unlock-ip"
      if (unlockAdminIp) {
        if (req.method !== "POST") {
          res.setHeader("Allow", "POST")
          throw fail(405, "Method not allowed", "method_not_allowed")
        }
        if (!isLoopback(req.socket.remoteAddress || "") || req.headers["cf-connecting-ip"]) throw fail(403, "Admin IP unlock is only available through a direct local SSH connection", "unlock_requires_local_connection", "authentication_error")
        const unlockAuthorization = req.headers.authorization || ""
        const unlockToken = /^Bearer ([^\s]+)$/i.exec(unlockAuthorization)?.[1] || ""
        if (!timingSafeEqual(expected, digest(unlockToken))) throw fail(401, "Invalid or missing gateway API key", "invalid_api_key", "authentication_error")
        let body = ""
        for await (const chunk of req) {
          body += chunk.toString("utf8")
          if (Buffer.byteLength(body) > 2048) throw fail(413, "Request body too large", "body_too_large")
        }
        let input
        try { input = JSON.parse(body) } catch { throw fail(400, "Malformed JSON body", "invalid_json") }
        const adminLockouts = await adminLockoutsPromise
        const result = await adminLockouts.unlock(input.ip)
        json(200, { object: "admin_ip_unlock", ...result })
        return
      }
      const adminPage = path === "/admin/logs"
      const adminLogsApi = path === "/admin/api/logs"
      const adminCreditsApi = path === "/admin/api/credits"
      const adminAccountsApi = path === "/admin/api/accounts"
      const adminAccountLoginApi = path === "/admin/api/accounts/login"
      const accountLoginMatch = /^\/admin\/api\/accounts\/login\/([a-f0-9-]{36})$/i.exec(path)
      const accountItemMatch = /^\/admin\/api\/accounts\/([a-f0-9-]{36}|legacy)$/i.exec(path)
      const adminApi = adminLogsApi || adminCreditsApi || adminAccountsApi || adminAccountLoginApi || Boolean(accountLoginMatch || accountItemMatch)
      const adminLockouts = adminPage || adminApi ? await adminLockoutsPromise : null
      const clientIp = adminPage || adminApi ? adminClientIp(req) : ""
      const banRemaining = adminPage || adminApi ? await adminLockouts.remaining(clientIp) : 0
      if ((adminPage || adminApi) && banRemaining > 0) {
        res.setHeader("Retry-After", String(Math.max(1, Math.ceil(banRemaining / 1000))))
        throw fail(429, "This IP is temporarily blocked after repeated invalid Admin Keys", "admin_ip_banned", "authentication_error")
      }
      if (adminPage || adminApi) {
        const validAdminMethod = adminPage
          ? req.method === "GET"
          : adminLogsApi
            ? ["GET", "DELETE"].includes(req.method)
            : adminCreditsApi || accountLoginMatch
              ? req.method === "GET"
              : adminAccountLoginApi
                ? req.method === "POST"
                : adminAccountsApi
                  ? ["GET", "PATCH"].includes(req.method)
                  : accountItemMatch
                    ? ["PATCH", "DELETE"].includes(req.method)
                    : false
        if (!validAdminMethod) {
          res.setHeader("Allow", adminPage || adminCreditsApi || accountLoginMatch ? "GET" : adminLogsApi ? "GET, DELETE" : adminAccountLoginApi ? "POST" : adminAccountsApi ? "GET, PATCH" : "PATCH, DELETE")
          throw fail(405, "Method not allowed", "method_not_allowed")
        }
        if (adminPage && !req.headers["x-admin-key"]) {
          await serveAdminPanel(res)
          return
        }
        if (!expectedAdmin) throw fail(503, "Request-log administration is not configured", "admin_key_not_configured")
        const adminToken = String(req.headers["x-admin-key"] || "")
        if (!timingSafeEqual(expectedAdmin, digest(adminToken))) {
          const failure = await adminLockouts.fail(clientIp)
          if (failure.saturated) throw fail(503, "Admin lockout table is full; no new IPs are being tracked", "admin_lockout_capacity", "service_unavailable")
          if (failure.banned) {
            res.setHeader("Retry-After", String(Math.max(1, Math.ceil(failure.remaining_ms / 1000))))
            throw fail(429, "This IP is temporarily blocked after repeated invalid keys", "admin_ip_banned", "authentication_error")
          }
          throw fail(401, "Invalid or missing admin key", "invalid_admin_key", "authentication_error")
        }
        await adminLockouts.success(clientIp)
        const now = Date.now()
        adminAllowance = Math.min(60, adminAllowance + (now - adminUpdated) * 60 / 60000)
        adminUpdated = now
        if (adminAllowance < 1) {
          res.setHeader("Retry-After", "2")
          throw fail(429, "Request-log query rate limit reached", "admin_rate_limit", "rate_limit_error")
        }
        adminAllowance--
        if (req.method === "DELETE" && adminLogsApi) {
          const result = await requestLog.clear()
          json(200, { object: "deleted", ...result })
          return
        }
        const readAccountBody = async () => {
          if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")) throw fail(415, "Content-Type must be application/json", "unsupported_media_type")
          const chunks = []
          let size = 0
          for await (const chunk of req) {
            size += chunk.length
            if (size > 4096) throw fail(413, "Request body too large", "body_too_large")
            chunks.push(chunk)
          }
          try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) }
          catch { throw fail(400, "Malformed JSON body", "invalid_json") }
        }
        if (adminAccountsApi) {
          if (req.method === "GET") {
            if (typeof runtime.accounts !== "function") throw fail(503, "Multi-account management is unavailable", "accounts_unavailable", "service_unavailable")
            json(200, { object: "qoder_account_list", ...await runtime.accounts() })
            return
          }
          if (typeof runtime.setStrategy !== "function") throw fail(503, "Multi-account management is unavailable", "accounts_unavailable", "service_unavailable")
          const input = await readAccountBody()
          json(200, { object: "qoder_account_settings", ...await runtime.setStrategy(input?.strategy) })
          return
        }
        if (adminAccountLoginApi) {
          if (typeof runtime.startAccountLogin !== "function") throw fail(503, "Multi-account management is unavailable", "accounts_unavailable", "service_unavailable")
          const input = await readAccountBody()
          const flow = await runtime.startAccountLogin(input?.label)
          json(202, { object: "qoder_account_login", ...flow })
          return
        }
        if (accountLoginMatch) {
          if (typeof runtime.getAccountLogin !== "function") throw fail(503, "Multi-account management is unavailable", "accounts_unavailable", "service_unavailable")
          const flow = runtime.getAccountLogin(accountLoginMatch[1])
          if (!flow) throw fail(404, "Account login flow not found", "account_login_not_found")
          json(200, { object: "qoder_account_login_status", ...flow })
          return
        }
        if (accountItemMatch) {
          if (req.method === "DELETE") {
            if (typeof runtime.removeAccount !== "function") throw fail(503, "Multi-account management is unavailable", "accounts_unavailable", "service_unavailable")
            json(200, { object: "qoder_account_removed", ...await runtime.removeAccount(accountItemMatch[1]) })
            return
          }
          if (typeof runtime.updateAccount !== "function") throw fail(503, "Multi-account management is unavailable", "accounts_unavailable", "service_unavailable")
          const input = await readAccountBody()
          json(200, { object: "qoder_account", ...await runtime.updateAccount(accountItemMatch[1], input) })
          return
        }
        if (adminCreditsApi) {
          if (typeof runtime.credits !== "function") throw fail(503, "Account credit usage is not available", "credits_unavailable", "service_unavailable")
          const credits = await runtime.credits()
          if (!credits?.available) {
            const code = credits?.reason || "usage_unavailable"
            const message = code === "not_authenticated"
              ? "Qoder CN 尚未完成服务器授权。"
              : code === "auth_expired"
                ? "Qoder CN 授权已过期，请在服务器重新登录。"
                : "暂时无法从 Qoder CN 读取积分额度，请稍后刷新。"
            json(503, { error: { code, message } })
            return
          }
          json(200, { object: "account_credits", ...credits })
          return
        }
        const filters = Object.fromEntries(url.searchParams)
        for (const name of ["from", "to"]) {
          if (filters[name] && !Number.isFinite(parseChinaTimestamp(filters[name]))) throw fail(400, `Invalid ${name} timestamp`, "invalid_log_filter")
        }
        if (filters.before) {
          let validCursor = false
          try {
            if (filters.before.startsWith("c2.")) {
              const cursor = JSON.parse(Buffer.from(filters.before.slice(3), "base64url").toString("utf8"))
              validCursor = /^requests-\d{4}-\d{2}-\d{2}\.jsonl$/.test(cursor?.file) && Number.isSafeInteger(cursor?.offset) && cursor.offset >= 0
            } else {
              const token = filters.before.startsWith("c1.") ? filters.before.slice(3) : filters.before
              const cursor = filters.before.startsWith("c1.") ? JSON.parse(Buffer.from(token, "base64url").toString("utf8")) : null
              validCursor = filters.before.startsWith("c1.")
                ? Number.isFinite(parseChinaTimestamp(cursor?.at)) && typeof cursor?.id === "string" && cursor.id.length <= 128
                : Number.isFinite(parseChinaTimestamp(filters.before))
            }
          } catch {}
          if (!validCursor) throw fail(400, "Invalid before cursor", "invalid_log_filter")
        }
        const logs = await requestLog.list(filters)
        json(200, logs)
        return
      }
      const authorization = req.headers.authorization || ""
      const token = /^Bearer ([^\s]+)$/i.exec(authorization)?.[1] || ""
      if (!timingSafeEqual(expected, digest(token))) {
        res.setHeader("WWW-Authenticate", "Bearer")
        throw fail(401, "Invalid or missing Bearer API key", "invalid_api_key", "authentication_error")
      }
      if (req.method === "GET" && path === "/status") {
        json(200, await runtime.status())
        return
      }
      const list = path === "/v1/models" || path === "/v1/model"
      const detail = /^\/v1\/models\/([^/]+)$/.exec(path)
      const chat = path === "/v1/chat/completions"
      if (!(list || detail || chat)) {
        const unsupported = /^\/v1\/(responses|completions|embeddings|audio|images|files|batches|fine_tuning|assistants|threads|moderations)(\/|$)/.test(path)
        throw fail(unsupported ? 501 : 404, unsupported ? "This gateway supports models and chat completions only" : "Endpoint not found", unsupported ? "unsupported_endpoint" : "not_found")
      }
      if ((chat && req.method !== "POST") || (!chat && req.method !== "GET")) {
        res.setHeader("Allow", chat ? "POST" : "GET")
        throw fail(405, "Method not allowed", "method_not_allowed")
      }
      if (chat) entry = newLogEntry({ id, began, req, url, socketIp: req.socket.remoteAddress || "" })
      const now = Date.now()
      allowance = Math.min(config.perMinute, allowance + (now - updated) * config.perMinute / 60000)
      updated = now
      if (allowance < 1 || active >= config.concurrency) {
        res.setHeader("Retry-After", "5")
        throw fail(429, "Gateway request rate or concurrency limit reached", "gateway_rate_limit", "rate_limit_error")
      }
      allowance--
      active++
      admitted = true
      if (!chat) {
        const models = await runtime.models({ signal: controller.signal })
        controller.signal.throwIfAborted()
        if (list) json(200, { object: "list", data: models })
        else {
          let modelId
          try { modelId = decodeURIComponent(detail[1]) } catch { throw fail(400, "Malformed model ID", "invalid_model") }
          const model = models.find(item => item.id === modelId)
          if (!model) throw fail(404, "Model not found or unavailable to this account", "model_not_found")
          json(200, model)
        }
        return
      }
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || "")) throw fail(415, "Content-Type must be application/json", "unsupported_media_type")
      const length = req.headers["content-length"]
      if (length && Number(length) > config.maxBody) throw fail(413, "Request body too large", "body_too_large")
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > config.maxBody) throw fail(413, "Request body too large", "body_too_large")
        chunks.push(chunk)
      }
      let body
      const rawBody = Buffer.concat(chunks)
      try { body = JSON.parse(rawBody.toString("utf8")) } catch { throw fail(400, "Malformed JSON body", "invalid_json") }
      if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.model !== "string" || !body.model.trim() || body.model.length > 200 || !Array.isArray(body.messages) || !body.messages.length) throw fail(400, "model and a non-empty messages array are required", "invalid_request")
      applyRequestBody(entry, body, rawBody.length, maxContent)
      const roles = new Set(["system", "developer", "user", "assistant", "tool", "function"])
      if (body.messages.some(message => !message || !roles.has(message.role))) throw fail(400, "Invalid message role", "invalid_request")
      if (body.stream !== undefined && typeof body.stream !== "boolean") throw fail(400, "stream must be a boolean", "invalid_request")
      for (const key of ["max_tokens", "max_completion_tokens"]) {
        if (body[key] !== undefined && (!Number.isSafeInteger(body[key]) || body[key] < 1)) throw fail(400, `${key} must be a positive integer`, "invalid_request")
      }
      const headers = { "Content-Type": "application/json" }
      // Never pass gateway credentials, cookies or arbitrary proxy headers upstream.
      let response
      let resolved = null
      if (typeof runtime.prepareChat === "function") {
        const prepared = await runtime.prepareChat(body, { signal: controller.signal, headers })
        response = prepared.response
        resolved = prepared.resolved
        if (prepared.account) {
          entry.account_id = prepared.account.id
          entry.account_label = prepared.account.label
        }
      } else {
        resolved = typeof runtime.resolveModel === "function" ? await runtime.resolveModel(body.model, { signal: controller.signal }).catch(() => null) : null
        response = await runtime.chat(body, { signal: controller.signal, headers })
      }
      if (resolved) {
        entry.model_served = resolved.id
        entry.model_key = resolved.key
        entry.model_price_factor = {
          current: resolved.rateKnown ? resolved.rate : null,
          original: resolved.rateWasKnown ? resolved.rateWas : null,
          known: Boolean(resolved.rateKnown),
          source: resolved.rateKnown ? "live_qoder_model_catalog" : "not_reported",
          observed_at: formatChinaIso(Date.now()),
        }
      }
      res.statusCode = response.status
      for (const header of ["content-type", "retry-after"]) {
        const value = response.headers.get(header)
        if (value) res.setHeader(header, value)
      }
      if (response.headers.get("content-type")?.includes("text/event-stream")) {
        res.setHeader("X-Accel-Buffering", "no")
        res.setHeader("Cache-Control", "no-cache, no-transform")
      }
      res.flushHeaders()
      if (response.body) {
        const capture = []
        let captured = 0
        const tee = new PassThrough()
        tee.on("data", chunk => {
          if (entry && entry.time_to_first_byte_ms === undefined) entry.time_to_first_byte_ms = Date.now() - began
          if (captured < captureLimit) {
            const kept = chunk.length <= captureLimit - captured ? Buffer.from(chunk) : Buffer.from(chunk).subarray(0, captureLimit - captured)
            capture.push({ data: kept, at: Date.now() })
            captured += kept.length
            if (kept.length < chunk.length) entry.response_capture_truncated = true
          } else if (entry) entry.response_capture_truncated = true
        })
        tee.pipe(res)
        await pipeline(Readable.fromWeb(response.body), tee, { signal: controller.signal })
        chatCapture = capture
      } else res.end()
    } catch (error) {
      const status = controller.signal.aborted ? 504 : Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 502
      const local = error.code && !String(error.code).startsWith("ERR_") && error.status
      const code = controller.signal.aborted ? "gateway_timeout" : local ? error.code : "upstream_error"
      const message = local ? error.message : controller.signal.aborted ? "Gateway request timed out" : "Qoder upstream request failed; check server authentication and connectivity"
      if (entry) entry.error = { message, code, status, type: error.type || "api_error" }
      if (!res.headersSent && !res.destroyed) {
        json(status, { error: { message, type: error.type || (status === 401 ? "authentication_error" : "api_error"), param: null, code } })
      } else if (!res.writableEnded) res.destroy()
    } finally {
      clearTimeout(timer)
      if (admitted) active--
      if (entry && !path.startsWith("/admin/")) {
        entry.completed_at = formatChinaIso(Date.now())
        entry.duration_ms = Date.now() - began
        entry.status = res.statusCode
        entry.response_complete = res.writableEnded
        if (chatCapture?.length) finalizeRequestMetrics(entry, summarizeChatResponse(chatCapture, res.getHeader("content-type"), maxContent, began), maxContent)
        await requestLog.append(entry)
      }
      // Access log stays small; full request/response details go to the JSONL log only.
      log(JSON.stringify({ request_id: id, method: req.method, path, status: res.statusCode, duration_ms: Date.now() - began }))
    }
  })
  server.requestTimeout = 60_000
  server.headersTimeout = 15_000
  server.keepAliveTimeout = 5000
  return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = configuration()
  const runtime = await createAccountPool(stateDirectory(), { maxAccounts: config.maxAccounts })
  const server = createGateway(runtime, config)
  server.listen(config.port, config.host, () => console.log(`qoder-cn-proxy listening on http://${config.host}:${config.port}`))
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => {
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(1), 10_000).unref()
  })
}
