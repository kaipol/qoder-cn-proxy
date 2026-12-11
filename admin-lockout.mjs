import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile, rm, utimes } from "node:fs/promises"
import { dirname, join } from "node:path"
import { randomUUID } from "node:crypto"
import { isIP } from "node:net"

export const normalizeIp = value => {
  const text = String(value || "").trim()
  if (text.startsWith("[") || /^\d+\.\d+\.\d+\.\d+:\d+$/.test(text)) return ""
  const raw = text.replace(/^::ffff:/i, "")
  const version = isIP(raw)
  if (version === 4) return raw
  if (version !== 6) return ""
  try { return new URL(`http://[${raw}]/`).hostname.slice(1, -1).toLowerCase() } catch { return "" }
}

export const adminClientIp = req => {
  const socketIp = normalizeIp(req.socket.remoteAddress)
  const loopback = socketIp === "127.0.0.1" || socketIp === "::1"
  const cfIp = loopback ? normalizeIp(req.headers["cf-connecting-ip"]) : ""
  return cfIp || socketIp
}

export async function createAdminLockouts({ file, threshold = 3, windowMs = 15 * 60 * 1000, banMs = 24 * 60 * 60 * 1000, maxRecords = 10000, maxFileBytes = 4 * 1024 * 1024, now = Date.now } = {}) {
  if (!file || !Number.isInteger(threshold) || threshold < 1 || !Number.isFinite(windowMs) || windowMs < 1 || !Number.isFinite(banMs) || banMs < 1 || !Number.isInteger(maxRecords) || maxRecords < 100 || maxRecords > 100000 || !Number.isInteger(maxFileBytes) || maxFileBytes < 1024 || maxFileBytes > 16 * 1024 * 1024) throw new Error("Invalid admin lockout configuration")
  const directory = dirname(file)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const directoryInfo = await lstat(directory)
  if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) throw new Error("Admin lockout directory must be a real directory")
  await chmod(directory, 0o700)
  let records = { version: 1, ips: {} }
  const readRecords = async () => {
    try {
      const info = await lstat(file)
      if (info.isSymbolicLink() || !info.isFile() || info.size > maxFileBytes) throw new Error("Admin lockout file is not a safe regular file")
      const parsed = JSON.parse(await readFile(file, "utf8"))
      if (parsed?.version === 1 && parsed.ips && typeof parsed.ips === "object" && !Array.isArray(parsed.ips)) {
        if (Object.keys(parsed.ips).length > maxRecords) throw new Error("Admin lockout file exceeds the configured IP record limit")
        return parsed
      }
      throw new Error("Admin lockout file has an invalid schema")
    } catch (error) {
      if (error.code === "ENOENT") return { version: 1, ips: {} }
      throw error
    }
  }
  let serial = Promise.resolve()
  let lockSerial = Promise.resolve()
  const lockDirectory = `${file}.lock`
  const processIdentity = async pid => {
    try {
      const contents = await readFile(`/proc/${pid}/stat`, "utf8")
      const end = contents.lastIndexOf(")")
      if (end < 0) return null
      const fields = contents.slice(end + 1).trim().split(/\s+/)
      return { state: fields[0], start: fields[19] || null }
    } catch (error) { if (error.code === "ENOENT" || error.code === "ESRCH") return null; throw error }
  }
  const acquireFileLock = async () => {
    const token = randomUUID()
    const started = Date.now()
    while (Date.now() - started < 30_000) {
      try {
        await mkdir(lockDirectory, { mode: 0o700 })
        try {
          const identity = await processIdentity(process.pid)
          await writeFile(join(lockDirectory, "owner.json"), JSON.stringify({ pid: process.pid, process_start: identity?.start ?? null, token, created_at: Date.now() }), { flag: "wx", mode: 0o600 })
        } catch (error) {
          await rm(lockDirectory, { recursive: true, force: true })
          throw error
        }
        const heartbeat = setInterval(() => {
          const current = new Date()
          utimes(lockDirectory, current, current).catch(() => {})
        }, 5000)
        heartbeat.unref()
        return async () => {
          clearInterval(heartbeat)
          try {
            const owner = JSON.parse(await readFile(join(lockDirectory, "owner.json"), "utf8"))
            if (owner.token !== token || owner.pid !== process.pid) return
            const released = `${lockDirectory}.release-${token}`
            await rename(lockDirectory, released)
            await rm(released, { recursive: true, force: true })
          } catch (error) { if (error.code !== "ENOENT") throw error }
        }
      } catch (error) {
        if (error.code !== "EEXIST") throw error
        let info
        try { info = await lstat(lockDirectory) } catch (statError) { if (statError.code === "ENOENT") continue; throw statError }
        if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Admin lock directory is not a real directory")
        if (Date.now() - info.mtimeMs > 30_000) {
          let reclaim = false
          try {
            const owner = JSON.parse(await readFile(join(lockDirectory, "owner.json"), "utf8"))
            if (!Number.isInteger(owner.pid) || owner.pid < 1) reclaim = true
            else {
              const identity = await processIdentity(owner.pid)
              reclaim = identity === null || identity.state === "Z" || Boolean(owner.process_start && identity.start !== owner.process_start)
            }
          } catch (ownerError) { if (ownerError.code === "ENOENT" || ownerError instanceof SyntaxError) reclaim = true; else throw ownerError }
          if (reclaim) {
            const stale = `${lockDirectory}.stale-${randomUUID()}`
            try { await rename(lockDirectory, stale); await rm(stale, { recursive: true, force: true }); continue } catch (staleError) { if (staleError.code === "ENOENT") continue }
          }
        }
        await new Promise(resolve => setTimeout(resolve, 20 + Math.floor(Math.random() * 30)))
      }
    }
    throw new Error("Timed out acquiring the admin lockout file lock")
  }
  const withFileLock = async fn => {
    const take = lockSerial.then(async () => {
      const release = await acquireFileLock()
      const prior = records
      try {
        records = await readRecords()
        const current = records
        records = JSON.parse(JSON.stringify(current))
        try { return await fn() } catch (error) { records = current; throw error }
      } finally { await release() }
    })
    lockSerial = take.catch(() => {})
    return take
  }
  await withFileLock(async () => {})
  await chmod(file, 0o600).catch(error => { if (error.code !== "ENOENT") throw error })
  let lastCleanup = 0
  const persist = async () => {
    const serialized = JSON.stringify(records)
    if (Buffer.byteLength(serialized) > maxFileBytes) throw new Error("Admin lockout file size limit reached")
    const temporary = `${file}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, serialized, { flag: "wx", mode: 0o600 })
      await rename(temporary, file)
      await chmod(file, 0o600)
    } finally { await unlink(temporary).catch(() => {}) }
  }
  const mutate = fn => {
    const result = serial.then(() => withFileLock(fn))
    serial = result.catch(() => {})
    return result
  }
  const prune = timestamp => {
    for (const [ip, item] of Object.entries(records.ips)) {
      if (!item || typeof item !== "object") { delete records.ips[ip]; continue }
      const bannedUntil = Number(item.banned_until) || 0
      const failures = Array.isArray(item.failures) ? item.failures.filter(value => Number.isFinite(value) && value > timestamp - windowMs) : []
      if (bannedUntil <= timestamp && failures.length === 0) delete records.ips[ip]
      else records.ips[ip] = { failures, banned_until: bannedUntil }
    }
  }
  return {
    async remaining(ip) {
      const address = normalizeIp(ip)
      if (!address) return 0
      return withFileLock(async () => {
        const timestamp = now()
        const before = Object.keys(records.ips).length
        prune(timestamp)
        if (Object.keys(records.ips).length !== before) await persist()
        const item = records.ips[address]
        return Math.max(0, (Number(item?.banned_until) || 0) - timestamp)
      })
    },
    async fail(ip) {
      const address = normalizeIp(ip)
      if (!address) return { banned: false, remaining_ms: 0, failures: 0 }
      return mutate(async () => {
        const timestamp = now()
        prune(timestamp)
        const existing = records.ips[address]
        const existingBan = Number(existing?.banned_until) || 0
        if (existingBan > timestamp) return { banned: true, remaining_ms: existingBan - timestamp, failures: threshold }
        if (!existing && Object.keys(records.ips).length >= maxRecords) return { banned: false, remaining_ms: 0, failures: 0, saturated: true }
        const failures = Array.isArray(existing?.failures) ? existing.failures.filter(value => Number.isFinite(value) && value > timestamp - windowMs) : []
        failures.push(timestamp)
        const bannedUntil = failures.length >= threshold ? timestamp + banMs : 0
        records.ips[address] = { failures: bannedUntil ? [] : failures, banned_until: bannedUntil }
        prune(timestamp)
        const addresses = Object.keys(records.ips)
        if (addresses.length > maxRecords) {
          const removable = addresses.filter(value => records.ips[value].banned_until <= timestamp).slice(0, addresses.length - maxRecords)
          for (const value of removable) delete records.ips[value]
        }
        await persist()
        return { banned: bannedUntil > 0, remaining_ms: Math.max(0, bannedUntil - timestamp), failures: bannedUntil ? threshold : failures.length }
      })
    },
    async success(ip) {
      const address = normalizeIp(ip)
      if (!address) return
      return mutate(async () => {
        const item = records.ips[address]
        if (!item || Number(item.banned_until) > now()) return
        delete records.ips[address]
        await persist()
      })
    },
    async unlock(ip) {
      const address = normalizeIp(ip)
      if (!address) throw new Error("Provide one valid IP address")
      return mutate(async () => {
        const existed = Object.hasOwn(records.ips, address)
        delete records.ips[address]
        if (existed) await persist()
        return { ip: address, unlocked: existed }
      })
    },
    async list() {
      return withFileLock(async () => {
        const timestamp = now()
        const before = Object.keys(records.ips).length
        prune(timestamp)
        if (Object.keys(records.ips).length !== before) await persist()
        return Object.entries(records.ips).filter(([, item]) => item.banned_until > timestamp).map(([ip, item]) => ({ ip, banned_until: item.banned_until, failures: threshold }))
      })
    },
    async cleanupExpired() {
      return mutate(async () => {
        const before = Object.keys(records.ips).length
        prune(now())
        if (Object.keys(records.ips).length !== before && now() - lastCleanup >= 60_000) {
          lastCleanup = now()
          await persist()
        }
      })
    },
  }
}
