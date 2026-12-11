import { appendFile, chmod, lstat, mkdir, open, readdir, readFile, stat, unlink } from "node:fs/promises"
import { join } from "node:path"
import { homedir } from "node:os"
import { normalizeIp } from "./admin-lockout.mjs"

const CHINA_OFFSET_MS = 8 * 60 * 60 * 1000
export const formatChinaIso = timestamp => new Date(timestamp + CHINA_OFFSET_MS).toISOString().replace(/Z$/, "+08:00")
export const chinaDayOf = timestamp => new Date(timestamp + CHINA_OFFSET_MS).toISOString().slice(0, 10)
export const parseChinaTimestamp = value => {
  if (!value) return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return Date.parse(`${value}T00:00:00+08:00`)
  const explicitOffset = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)
  return Date.parse(explicitOffset ? value : `${value}+08:00`)
}
const dayOf = chinaDayOf
const SECRET_KEY = /^(authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|credential|client[-_]?secret|private[-_]?key)$/i
const redactText = value => String(value)
  .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, "[REDACTED_PRIVATE_KEY]")
  .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
  .replace(/\b(?:sk|rk|pk|ghp|gho|github_pat|AKIA)[-_][A-Za-z0-9_-]{16,}\b/gi, "[REDACTED_API_KEY]")
  .replace(/\b(?:jt|pt)-[A-Za-z0-9._~+/-]{16,}/gi, "[REDACTED_VENDOR_TOKEN]")
  .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]")
  .replace(/\b(password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token)\s*[:=]\s*([^\s,;]+)/gi, "$1=[REDACTED]")
  .replace(/([?&](?:token|key|secret|signature|password|auth|credential|access_token)=)[^&#\s]*/gi, "$1[REDACTED]")

const truncateUtf8 = (text, byteLimit) => {
  const bytes = Buffer.from(text)
  if (bytes.length <= byteLimit) return text
  return bytes.subarray(0, Math.max(0, byteLimit)).toString("utf8").replace(/\uFFFD$/, "")
}

const sanitizeValue = (value, state, key = "", depth = 0) => {
  if (value === undefined) return undefined
  if (SECRET_KEY.test(key)) return "[REDACTED]"
  if (value === null || typeof value === "boolean" || typeof value === "number") return value
  if (typeof value === "string") {
    if (/^data:image\//i.test(value)) {
      const match = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(value)
      return { redacted: true, media_type: match?.[1] || "image/unknown", data_uri_bytes: Buffer.byteLength(value) }
    }
    const safe = redactText(value)
    const requestedLimit = Math.min(state.maxStringBytes, state.remainingBytes)
    const clipped = truncateUtf8(safe, requestedLimit)
    const bytes = Buffer.byteLength(clipped)
    state.remainingBytes = Math.max(0, state.remainingBytes - bytes)
    state.truncated ||= clipped !== safe
    return clipped === safe ? clipped : { truncated: true, original_bytes: Buffer.byteLength(safe), preview: clipped }
  }
  if (depth >= 16) {
    state.truncated = true
    return "[MAX_LOG_DEPTH]"
  }
  if (Array.isArray(value)) {
    const result = []
    for (const item of value) {
      if (state.remainingBytes <= 0) {
        state.truncated = true
        result.push("[LOG_CONTENT_LIMIT]")
        break
      }
      result.push(sanitizeValue(item, state, "", depth + 1))
    }
    return result
  }
  if (typeof value === "object") {
    const result = {}
    for (const [childKey, child] of Object.entries(value)) {
      if (state.remainingBytes <= 0 && typeof child === "string") {
        state.truncated = true
        result[childKey] = "[LOG_CONTENT_LIMIT]"
      } else {
        result[childKey] = sanitizeValue(child, state, childKey, depth + 1)
      }
    }
    return result
  }
  return String(value)
}

const scrubQueryKeys = searchParams => [...new Set([...searchParams.keys()])].slice(0, 64)
const isLoopback = address => address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1"
const safeUsage = usage => {
  if (!usage || typeof usage !== "object") return null
  const integer = value => Number.isSafeInteger(value) && value >= 0 ? value : null
  const result = {
    prompt_tokens: integer(usage.prompt_tokens),
    completion_tokens: integer(usage.completion_tokens),
    total_tokens: integer(usage.total_tokens),
  }
  const cached = integer(usage.prompt_tokens_details?.cached_tokens)
  const reasoning = integer(usage.completion_tokens_details?.reasoning_tokens)
  if (cached !== null) result.cached_prompt_tokens = cached
  if (reasoning !== null) result.reasoning_tokens = reasoning
  return result
}

const approxTokens = value => Math.ceil(Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value ?? "")) / 4)

const scanJsonlBackwards = async (file, endOffset, byteLimit, visit, chunkSize = 64 * 1024) => {
  const info = await stat(file)
  let end = Math.min(Number.isSafeInteger(endOffset) ? endOffset : info.size, info.size)
  let scannedBytes = 0
  let carry = Buffer.alloc(0)
  let stopped = false
  const handle = await open(file, "r")
  try {
    while (end > 0 && scannedBytes < byteLimit) {
      const length = Math.min(chunkSize, end, byteLimit - scannedBytes)
      const start = end - length
      const chunk = Buffer.alloc(length)
      const { bytesRead } = await handle.read(chunk, 0, length, start)
      if (!bytesRead) break
      scannedBytes += bytesRead
      const joined = Buffer.concat([chunk.subarray(0, bytesRead), carry])
      let lineEnd = joined.length
      for (let index = joined.length - 1; index >= 0; index--) {
        if (joined[index] !== 0x0a) continue
        const line = joined.subarray(index + 1, lineEnd)
        const offset = start + index + 1
        if (line.length && visit(line.toString("utf8"), offset) === false) { stopped = true; break }
        lineEnd = index
      }
      if (stopped) break
      carry = Buffer.from(joined.subarray(0, lineEnd))
      end = start
    }
    if (!stopped && end === 0 && carry.length) visit(carry.toString("utf8"), 0)
  } finally {
    await handle.close()
  }
  return { scanned_bytes: scannedBytes, stopped, reached_start: end === 0, reached_limit: !stopped && scannedBytes >= byteLimit && end > 0 }
}

export function summarizeChatResponse(chunks, contentType, limit, beganAt = Date.now()) {
  const normalized = chunks.map(item => Buffer.isBuffer(item) ? { data: item, at: Date.now() } : item)
  const text = Buffer.concat(normalized.map(item => item.data)).toString("utf8")
  const summary = { response_bytes: Buffer.byteLength(text), response_chunks: normalized.length }
  if (normalized.length) summary.time_to_first_byte_ms = Math.max(0, normalized[0].at - beganAt)
  const apply = payload => {
    if (!payload || typeof payload !== "object") return
    if (payload.error) summary.response_error = payload.error
    const choice = payload.choices?.[0]
    if (!choice) return
    if (payload.model) summary.model_served = payload.model
    if (choice.finish_reason) summary.finish_reason = choice.finish_reason
    if (payload.usage) summary.usage = safeUsage(payload.usage)
    const message = choice.message
    if (message) {
      if (typeof message.content === "string") summary.content = (summary.content || "") + message.content
      if (typeof message.reasoning_content === "string") summary.reasoning = (summary.reasoning || "") + message.reasoning_content
      if (Array.isArray(message.tool_calls)) summary.tool_calls = message.tool_calls
    }
    const delta = choice.delta
    if (delta) {
      if (typeof delta.content === "string") summary.content = (summary.content || "") + delta.content
      if (typeof delta.reasoning_content === "string") summary.reasoning = (summary.reasoning || "") + delta.reasoning_content
      if (Array.isArray(delta.tool_calls)) {
        summary.tool_calls ??= []
        summary.tool_calls.push(...delta.tool_calls)
      }
    }
  }
  if (contentType?.includes("text/event-stream")) {
    summary.stream = true
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue
      const payload = line.slice(5).trim()
      if (payload === "[DONE]") { summary.done_marker = true; continue }
      try { apply(JSON.parse(payload)) } catch {}
    }
  } else {
    summary.stream = false
    try { apply(JSON.parse(text)) } catch { summary.parse_error = true }
  }
  for (const key of ["content", "reasoning", "error"]) {
    if (typeof summary[key] === "string") summary[key] = summary[key].slice(0, limit)
  }
  summary.output_characters = (summary.content?.length || 0) + (summary.reasoning?.length || 0)
  return summary
}

export const finalizeRequestMetrics = (entry, response, maxContent = 65536) => {
  Object.assign(entry, response)
  const messages = entry.request?.messages ?? entry.messages ?? []
  const promptChars = Buffer.byteLength(JSON.stringify(messages))
  const usage = response.usage
  const promptReported = Number.isSafeInteger(usage?.prompt_tokens) && usage.prompt_tokens >= 0
  const completionReported = Number.isSafeInteger(usage?.completion_tokens) && usage.completion_tokens >= 0
  const promptEstimate = approxTokens(JSON.stringify(messages))
  const completionEstimate = approxTokens((response.content || "") + (response.reasoning || ""))
  const promptTokens = promptReported ? usage.prompt_tokens : promptEstimate
  const completionTokens = completionReported ? usage.completion_tokens : completionEstimate
  const totalReported = Number.isSafeInteger(usage?.total_tokens) && usage.total_tokens >= 0
  entry.tokens = {
    source: promptReported && completionReported ? "qoder_upstream_usage" : promptReported || completionReported ? "mixed_upstream_and_estimated" : "estimated_utf8_bytes_div_4",
    prompt: promptTokens,
    prompt_source: promptReported ? "qoder_upstream_usage" : "estimated_utf8_bytes_div_4",
    completion: completionTokens,
    completion_source: completionReported ? "qoder_upstream_usage" : "estimated_utf8_bytes_div_4",
    total: totalReported ? usage.total_tokens : promptTokens + completionTokens,
    total_source: totalReported ? "qoder_upstream_usage" : "sum_of_recorded_prompt_and_completion",
    ...(usage?.cached_prompt_tokens !== undefined ? { cached_prompt: usage.cached_prompt_tokens } : {}),
    ...(usage?.reasoning_tokens !== undefined ? { reasoning: usage.reasoning_tokens } : {}),
    prompt_estimate_method: promptReported ? null : "UTF-8 bytes / 4; rough estimate, not tokenizer output",
    completion_estimate_method: completionReported ? null : "UTF-8 bytes / 4; rough estimate, not tokenizer output",
  }
  const ttft = Number.isFinite(response.time_to_first_byte_ms) ? response.time_to_first_byte_ms : null
  const generationMs = ttft === null ? null : Math.max(0, entry.duration_ms - ttft)
  const outputTokens = completionTokens
  entry.performance = {
    time_to_first_byte_ms: ttft,
    total_ms: entry.duration_ms ?? null,
    generation_ms: generationMs,
    output_tokens_per_second: response.stream && generationMs > 0 ? Number((outputTokens * 1000 / generationMs).toFixed(3)) : null,
    speed_basis: !response.stream ? "not_applicable_nonstream" : completionReported ? "qoder_upstream_usage" : "estimated_output_tokens",
  }
  const factor = entry.model_price_factor
  entry.billing = {
    actual_credits: null,
    actual_amount: null,
    currency: null,
    estimated: factor?.known && Number.isFinite(factor.current) ? {
      value: Number((entry.tokens.total * factor.current).toFixed(3)),
      unit: "price_factor_weighted_tokens",
      formula: "(prompt_tokens + completion_tokens) * model price_factor",
      confidence: "relative estimate only",
    } : null,
    model_price_factor: factor ?? null,
    status: factor?.known ? "estimate_only_upstream_does_not_report_per_request_billing" : "price_factor_unavailable",
  }
  if (promptChars > maxContent * 1000) entry.input_content_bytes = promptChars
}

export function createRequestLog({ dir, maxContent = 65536, retentionDays = 7, maxRecordBytes = 1048576, maxBytesPerDay = 33554432 } = {}) {
  if (!dir) return { append: async () => {}, clear: async () => ({ deleted_files: 0 }), list: async () => ({ object: "list", data: [], count: 0 }) }
  let writing = Promise.resolve()
  let cleaned = 0
  let capWarningDay = ""
  const fileFor = timestamp => join(dir, `requests-${dayOf(timestamp)}.jsonl`)
  const ensureDirectory = async () => {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const info = await lstat(dir)
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Request log path must be a real directory")
    await chmod(dir, 0o700)
  }
  const cleanup = async () => {
    if (Date.now() - cleaned < 60 * 60 * 1000) return
    cleaned = Date.now()
    let names
    try { names = await readdir(dir) } catch { return }
    const cutoffDay = dayOf(Date.now() - retentionDays * 86400000)
    for (const name of names) {
      if (!/^requests-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue
      const day = name.slice(9, 19)
      if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day < cutoffDay) await unlink(join(dir, name)).catch(() => {})
    }
  }
  const fitRecord = entry => {
    const state = { maxStringBytes: maxContent, remainingBytes: Math.max(1024, maxRecordBytes - 8192), truncated: false }
    const safe = sanitizeValue(entry, state)
    if (state.truncated) safe.log_content_truncated = true
    let line = JSON.stringify(safe) + "\n"
    if (Buffer.byteLength(line) > maxRecordBytes) {
      safe.request = { model: safe.model_requested, stream: safe.stream, messages: "[OMITTED_RECORD_SIZE_LIMIT]", tools: safe.tools }
      safe.content = "[OMITTED_RECORD_SIZE_LIMIT]"
      safe.reasoning = undefined
      safe.tool_calls = undefined
      safe.log_content_truncated = true
      line = JSON.stringify(safe) + "\n"
    }
    if (Buffer.byteLength(line) > maxRecordBytes) {
      const fields = ["request_id", "started_at", "completed_at", "duration_ms", "status", "method", "path", "query_keys", "socket_ip", "client_ip", "client_ip_source", "cf_ray", "source", "account_id", "account_label", "model_requested", "model_served", "model_key", "model_price_factor", "stream", "tokens", "performance", "billing", "error", "response_bytes", "response_complete", "log_content_truncated"]
      const minimal = Object.fromEntries(fields.filter(key => safe[key] !== undefined).map(key => [key, safe[key]]))
      minimal.log_content_truncated = true
      line = JSON.stringify(minimal) + "\n"
      return { safe: minimal, line }
    }
    return { safe, line }
  }
  return {
    async append(entry) {
      if (!entry || typeof entry !== "object") return
      writing = writing.then(async () => {
        try {
          await ensureDirectory()
          const timestamp = entry.started_at ? Date.parse(entry.started_at) : Date.now()
          const file = fileFor(Number.isFinite(timestamp) ? timestamp : Date.now())
          const day = dayOf(Number.isFinite(timestamp) ? timestamp : Date.now())
          const { safe, line } = fitRecord(entry)
          if (Buffer.byteLength(line) > maxRecordBytes) throw new Error("Request log record exceeds configured limit")
          let current = 0
          try { current = (await stat(file)).size } catch (error) { if (error.code !== "ENOENT") throw error }
          if (current + Buffer.byteLength(line) > maxBytesPerDay) {
            const minimal = {
              ...safe,
              request: safe.request ? { model: safe.model_requested, stream: safe.stream, messages: "[OMITTED_DAILY_LOG_LIMIT]", tools: safe.tools } : undefined,
              content: "[OMITTED_DAILY_LOG_LIMIT]",
              reasoning: undefined,
              tool_calls: undefined,
              log_content_truncated: true,
            }
            const reduced = JSON.stringify(minimal) + "\n"
            if (current + Buffer.byteLength(reduced) > maxBytesPerDay) {
              if (capWarningDay !== day) { capWarningDay = day; console.error("Request log daily size cap reached; remaining records are not stored") }
              return
            }
            await appendFile(file, reduced, { mode: 0o600 })
          } else {
            await appendFile(file, line, { mode: 0o600 })
          }
          await chmod(file, 0o600)
          await cleanup()
        } catch (error) {
          console.error(`Request log append failed (${error.code || error.name || "error"})`)
        }
      })
      await writing
    },
    async clear() {
      let deletedFiles = 0
      const operation = writing.then(async () => {
        await ensureDirectory()
        const names = await readdir(dir)
        for (const name of names) {
          if (!/^requests-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue
          const file = join(dir, name)
          let info
          try { info = await lstat(file) } catch (error) { if (error.code === "ENOENT") continue; throw error }
          if (!info.isFile() || info.isSymbolicLink()) continue
          await unlink(file)
          deletedFiles++
        }
        return { deleted_files: deletedFiles }
      })
      writing = operation.catch(() => {})
      return operation
    },
    async list({ limit = 50, model, status, path, requestId, source, ip, from, to, before } = {}) {
      await writing
      await ensureDirectory()
      await cleanup()
      const size = Math.min(Math.max(Number(limit) || 50, 1), 500)
      const start = parseChinaTimestamp(from)
      const parsedEnd = parseChinaTimestamp(to)
      const end = to && /^\d{4}-\d{2}-\d{2}$/.test(to) && Number.isFinite(parsedEnd) ? parsedEnd + 86400000 - 1 : parsedEnd
      let cursorAt = null
      let cursorId = null
      let cursorFile = null
      let cursorOffset = null
      let legacyCursor = false
      if (before) {
        try {
          if (before.startsWith("c2.")) {
            const cursor = JSON.parse(Buffer.from(before.slice(3), "base64url").toString("utf8"))
            if (/^requests-\d{4}-\d{2}-\d{2}\.jsonl$/.test(cursor?.file) && Number.isSafeInteger(cursor?.offset) && cursor.offset >= 0) {
              cursorFile = cursor.file
              cursorOffset = cursor.offset
            }
          } else if (before.startsWith("c1.")) {
            const cursor = JSON.parse(Buffer.from(before.slice(3), "base64url").toString("utf8"))
            const at = parseChinaTimestamp(cursor?.at)
            if (Number.isFinite(at) && typeof cursor?.id === "string" && cursor.id.length <= 128) {
              cursorAt = at
              cursorId = cursor.id
            }
          }
        } catch {}
        if (cursorFile === null && cursorAt === null) {
          cursorAt = parseChinaTimestamp(before)
          legacyCursor = cursorAt !== null
        }
      }
      const names = []
      try {
        for (const name of (await readdir(dir)).sort().reverse()) {
          if (/^requests-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) names.push(name)
        }
      } catch { return { object: "list", data: [], count: 0 } }
      const matches = []
      let scannedBytes = 0
      let truncated = false
      const scanCap = Math.min(Math.max(maxBytesPerDay, 1) * 2, 64 * 1024 * 1024)
      const filter = item => {
        const at = Date.parse(item.started_at)
        if (!Number.isFinite(at)) return false
        if (Number.isFinite(start) && at < start) return false
        if (Number.isFinite(end) && at > end) return false
        if (cursorAt !== null && (legacyCursor ? at >= cursorAt : at > cursorAt || (at === cursorAt && item.request_id >= cursorId))) return false
        if (model && item.model_requested !== model && item.model_served !== model && item.model_key !== model) return false
        if (status && item.status !== Number(status)) return false
        if (path && item.path !== path) return false
        if (requestId && item.request_id !== requestId) return false
        if (source && item.source !== source) return false
        if (ip && item.client_ip !== ip && item.socket_ip !== ip) return false
        return true
      }
      if (cursorAt === null) {
        let hasMore = false
        const firstDay = Number.isFinite(start) ? chinaDayOf(start) : null
        const lastDay = Number.isFinite(end) ? chinaDayOf(end) : null
        for (const name of names) {
          const day = name.slice(9, 19)
          if (lastDay && day > lastDay) continue
          if (firstDay && day < firstDay) break
          if (cursorFile && name > cursorFile) continue
          const file = join(dir, name)
          let info
          try { info = await stat(file) } catch { continue }
          const remainingBytes = scanCap - scannedBytes
          if (remainingBytes <= 0) { truncated = true; break }
          const beforeOffset = cursorFile === name ? cursorOffset : info.size
          let scan
          try {
            scan = await scanJsonlBackwards(file, beforeOffset, remainingBytes, (line, offset) => {
              if (!line.trim()) return true
              let item
              try { item = JSON.parse(line) } catch { return true }
              if (!filter(item)) return true
              matches.push({ item, file: name, offset })
              if (matches.length > size) { hasMore = true; return false }
              return true
            })
          } catch { continue }
          scannedBytes += scan.scanned_bytes
          if (hasMore) break
          if (!scan.reached_start) { truncated = true; break }
        }
        const rows = matches.slice(0, size)
        const data = rows.map(row => row.item)
        const last = rows.at(-1)
        const nextBefore = (hasMore || truncated) && last
          ? `c2.${Buffer.from(JSON.stringify({ file: last.file, offset: last.offset })).toString("base64url")}`
          : null
        return { object: "list", data, count: data.length, truncated, scanned_bytes: scannedBytes, next_before: nextBefore }
      }
      for (const name of names) {
        const file = join(dir, name)
        let text
        try {
          const info = await stat(file)
          if (scannedBytes + info.size > scanCap) { truncated = true; break }
          scannedBytes += info.size
          text = await readFile(file, "utf8")
        } catch { continue }
        for (const line of text.split("\n")) {
          if (!line.trim()) continue
          let item
          try { item = JSON.parse(line) } catch { continue }
          if (filter(item)) matches.push(item)
        }
      }
      matches.sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at) || String(b.request_id).localeCompare(String(a.request_id)))
      const data = matches.slice(0, size)
      truncated ||= matches.length > size
      const last = data.at(-1)
      const nextBefore = truncated && last ? `c1.${Buffer.from(JSON.stringify({ at: last.started_at, id: last.request_id })).toString("base64url")}` : null
      return { object: "list", data, count: data.length, truncated, scanned_bytes: scannedBytes, next_before: nextBefore }
    },
  }
}

export const newLogEntry = ({ id, began, req, url, socketIp }) => {
  const cfIp = normalizeIp(req.headers["cf-connecting-ip"])
  const forwarded = String(req.headers["x-forwarded-for"] || "").slice(0, 1024)
  const trustedCf = isLoopback(socketIp) && Boolean(cfIp)
  const clientIp = trustedCf ? cfIp : socketIp
  return {
    request_id: id,
    started_at: formatChinaIso(began),
    method: req.method,
    path: url.pathname,
    query_keys: scrubQueryKeys(url.searchParams),
    socket_ip: socketIp,
    client_ip: clientIp,
    client_ip_source: trustedCf ? "cloudflare_cf_connecting_ip" : "socket_peer",
    forwarded_for_untrusted: forwarded || null,
    cf_ray: req.headers["cf-ray"] || null,
    source: trustedCf ? "cloudflare" : isLoopback(socketIp) ? "loopback" : "direct",
    user_agent: req.headers["user-agent"] || null,
    content_type: req.headers["content-type"] || null,
    content_length: req.headers["content-length"] ? Number(req.headers["content-length"]) : null,
    accept: req.headers.accept || null,
  }
}

export const applyRequestBody = (entry, body, byteLength) => {
  entry.request_bytes = byteLength
  if (!body || typeof body !== "object") return
  entry.model_requested = typeof body.model === "string" ? body.model : null
  entry.stream = body.stream === true
  entry.request = body
  entry.tools = Array.isArray(body.tools) ? body.tools.map(tool => tool?.function?.name).filter(Boolean) : null
  entry.tool_choice = body.tool_choice ?? null
  entry.max_tokens = body.max_tokens ?? body.max_completion_tokens ?? null
  entry.temperature = body.temperature ?? null
  entry.top_p = body.top_p ?? null
  entry.reasoning_effort = body.reasoning_effort ?? null
  entry.response_format = body.response_format?.type ?? null
}

export const defaultLogDirectory = () => join(process.env.QODER_PROXY_STATE_DIR || join(homedir(), ".local", "state", "qoder-cn-proxy"), "requests")
export const defaultLogMaxBytesPerDay = 32 * 1024 * 1024
export const defaultLogMaxRecordBytes = 1024 * 1024
