import { mkdir, readFile, writeFile, rename, chmod, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { QoderCNAuthPlugin, protocol, _internal } from "./vendor/qoder.mjs"

export const stateDirectory = () => process.env.QODER_PROXY_STATE_DIR || join(homedir(), ".local", "state", "qoder-cn-proxy")

const waitFor = (promise, signal) => {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason || new Error("Request aborted"))
    signal.addEventListener("abort", abort, { once: true })
    if (signal.aborted) abort()
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })
}

const sceneEntries = listing => {
  const entries = Array.isArray(listing.app) ? [...listing.app] : []
  let after = -1
  for (const model of Array.isArray(listing.chat) ? listing.chat : []) {
    const index = entries.findIndex(item => item?.key === model?.key)
    if (index >= 0) after = index
    else entries.splice(++after, 0, model)
  }
  return entries
}

export async function createRuntime(directory = stateDirectory()) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await chmod(directory, 0o700)
  const file = join(directory, "auth.json")
  let saving = Promise.resolve()
  const getAuth = async () => {
    try {
      return JSON.parse(await readFile(file, "utf8"))
    } catch (error) {
      if (error.code === "ENOENT") return null
      throw error
    }
  }
  const saveAuth = (fields, replace = false) => {
    const operation = saving.then(async () => {
      const previous = replace ? {} : await getAuth()
      const auth = { ...previous, ...fields, type: "oauth" }
      if (!auth.access || !auth.uid) throw new Error("Incomplete Qoder credential")
      const temporary = `${file}.${randomUUID()}.tmp`
      try {
        await writeFile(temporary, JSON.stringify(auth), { mode: 0o600, flag: "wx" })
        await rename(temporary, file)
        await chmod(file, 0o600)
      } finally {
        await unlink(temporary).catch(() => {})
      }
    })
    saving = operation.catch(() => {})
    return operation
  }
  const plugin = await QoderCNAuthPlugin({ client: { auth: { set: ({ body }) => saveAuth(body) } } })
  let renewing = null
  let lastForced = 0
  const credential = async (forceFor = "") => {
    let auth = await getAuth()
    if (!auth?.access || !auth?.uid) throw Object.assign(new Error("Sign in on the server: node auth.mjs login"), { status: 401, code: "qoder_auth_required" })
    const force = forceFor && auth.access === forceFor && Date.now() - lastForced > 5 * 60 * 1000
    if ((force || Number(auth.expires) <= Date.now() + plugin.auth.refreshLead) && auth.refresh) {
      renewing ??= (async () => {
        const current = await getAuth()
        if (force ? current.access !== forceFor : Number(current.expires) > Date.now() + plugin.auth.refreshLead) return
        const next = await plugin.auth.refresh(current)
        if (next) await saveAuth(next)
        if (force) lastForced = Date.now()
      })().finally(() => { renewing = null })
      try {
        await renewing
      } catch (error) {
        if (error.signIn === "expired") throw Object.assign(new Error("Qoder CN authorization expired; sign in again on the server"), { status: 401, code: "qoder_auth_expired" })
        throw error
      }
      auth = await getAuth()
    }
    return auth
  }
  const CATALOG_TTL = 60_000
  let catalog = { at: 0, entries: [] }
  // Friendly names are unique-only: duplicates or names that collide with an
  // internal key stay keyed rather than resolving to the wrong model.
  const buildCatalog = listing => {
    const seen = new Set()
    const entries = sceneEntries(listing).filter(model => {
      const key = String(model?.key || "").trim()
      if (!model?.enable || !key || ["auto", "default"].includes(key) || seen.has(key)) return false
      seen.add(key)
      return true
    }).map(raw => {
      const rawRate = raw.price_factor ?? raw.priceFactor
      const rawRateWas = raw.original_price_factor ?? raw.originalPriceFactor ?? raw.promotion?.before_promotion_price_factor ?? raw.promotion?.beforePromotionPriceFactor
      const model = _internal.modelInfo(raw)
      const rateKnown = typeof rawRate === "number" && Number.isFinite(rawRate)
      const freeKnown = rateKnown || typeof raw.is_free === "boolean" || typeof raw.isFree === "boolean"
      return { key: model.key, name: model.name || model.key, context: model.context, images: Boolean(model.images), rate: model.rate, rateWas: model.rateWas, rateKnown, rateWasKnown: typeof rawRateWas === "number" && Number.isFinite(rawRateWas), free: model.free, freeKnown }
    })
    const keys = new Set(entries.map(entry => entry.key))
    const names = new Map()
    for (const entry of entries) names.set(entry.name, (names.get(entry.name) || 0) + 1)
    for (const entry of entries) {
      const friendly = entry.name && entry.name !== entry.key && names.get(entry.name) === 1 && !keys.has(entry.name)
      entry.alias = friendly ? entry.name : entry.key
    }
    return entries
  }
  const fetchCatalog = async ({ signal, force = false } = {}) => {
    if (!force && catalog.entries.length && Date.now() - catalog.at < CATALOG_TTL) return catalog.entries
    let auth = await waitFor(credential(), signal)
    const read = () => {
      signal?.throwIfAborted()
      return _internal.fetchListing(protocol.siteOf(_internal.SITES["qoder-cn"], auth), auth, { signal })
    }
    let listing
    try {
      listing = await read()
    } catch (error) {
      if (signal?.aborted || !/models: HTTP (401|403)\b/.test(error.message)) throw error
      const previous = auth.access
      auth = await waitFor(credential(previous), signal)
      if (auth.access === previous) throw error
      listing = await read()
    }
    if (_internal.freeView(sceneEntries(listing))) {
      const previous = auth.access
      auth = await waitFor(credential(previous), signal)
      if (auth.access !== previous) listing = await read()
    }
    signal?.throwIfAborted()
    const entries = buildCatalog(listing)
    catalog = { at: Date.now(), entries }
    return entries
  }
  return {
    getAuth,
    saveAuth,
    replaceAuth: fields => saveAuth(fields, true),
    async status() {
      const auth = await getAuth()
      return { authenticated: Boolean(auth?.access && auth?.uid), expires_at: auth?.expires || null }
    },
    async credits() {
      const auth = await getAuth()
      if (!auth?.access || !auth?.uid) return { available: false, reason: "not_authenticated" }
      const usage = await plugin.auth.usage(getAuth)
      if (usage?.error) {
        return { available: false, reason: usage.signIn === "expired" ? "auth_expired" : "upstream_unavailable" }
      }
      const number = value => typeof value === "number" && Number.isFinite(value) ? value : null
      const windows = (Array.isArray(usage?.windows) ? usage.windows : []).slice(0, 100).flatMap(window => {
        if (!window || typeof window.name !== "string") return []
        const amount = number(window.amount)
        const limit = number(window.limit)
        const balance = number(window.balance)
        const zeroBalance = window.display === "0 credits left"
        const remaining = amount !== null && limit !== null ? Math.max(0, limit - amount) : balance ?? (zeroBalance ? 0 : null)
        return [{
          name: window.name.slice(0, 100),
          usage_percent: number(window.used) === null ? null : Math.max(0, Math.min(100, window.used)),
          used: amount,
          total: limit,
          remaining,
          unit: typeof window.unit === "string" ? window.unit.slice(0, 32) : "credits",
          display: typeof window.display === "string" ? window.display.slice(0, 160) : null,
          aside: window.aside === true,
          resets_at: typeof window.resetsAt === "string" ? window.resetsAt : null,
          runs_out_at: typeof window.runsOutAt === "string" ? window.runsOutAt : null,
          runs_out: number(window.runsOut),
        }]
      })
      return {
        available: true,
        plan: typeof usage.plan === "string" ? usage.plan.slice(0, 80) : null,
        resets_at: typeof usage.until === "string" ? usage.until : null,
        updated_at: new Date().toISOString(),
        windows,
      }
    },
    async login() {
      return plugin.auth.methods[0].authorize()
    },
    async models({ signal } = {}) {
      const entries = await fetchCatalog({ signal })
      return entries.map(entry => ({
        id: entry.alias,
        object: "model",
        created: 0,
        owned_by: "qoder-cn",
        name: entry.name,
        qoder_model_key: entry.key,
        context_window: entry.context,
        supports_vision: entry.images,
        qoder_price_factor: entry.rateKnown ? entry.rate : null,
        qoder_original_price_factor: entry.rateWasKnown ? entry.rateWas : null,
        qoder_is_free: entry.freeKnown ? entry.free : null,
      }))
    },
    async resolveModel(requested, { signal } = {}) {
      if (typeof requested !== "string" || !requested) return null
      try {
        const lookup = async force => {
          const entries = await fetchCatalog({ signal, force })
          const exact = entries.find(entry => entry.alias === requested) || entries.find(entry => entry.key === requested)
          if (exact) return exact
          const folded = entries.filter(entry => entry.alias.toLowerCase() === requested.toLowerCase())
          return folded.length === 1 ? folded[0] : undefined
        }
        let match = await lookup(false)
        if (!match && Date.now() - catalog.at > 10_000) match = await lookup(true)
        return match ? { id: match.alias, key: match.key, name: match.name, rate: match.rate, rateWas: match.rateWas, rateKnown: match.rateKnown, rateWasKnown: match.rateWasKnown, free: match.free, freeKnown: match.freeKnown } : null
      } catch {
        if (signal?.aborted) throw signal.reason
        return null
      }
    },
    async chat(body, { signal, headers }) {
      await waitFor(credential(), signal)
      signal?.throwIfAborted()
      let forwarded = body
      try {
        let match = await this.resolveModel(String(body.model ?? ""), { signal })
        if (!match && Date.now() - catalog.at > 10_000) {
          // resolveModel already refreshed once on a cold cache miss.
          match = await this.resolveModel(String(body.model ?? ""), { signal })
        }
        if (match && match.key !== body.model) forwarded = { ...body, model: match.key }
      } catch (error) {
        // A catalog read must not block requests that already use internal ids.
        if (signal?.aborted) throw error
      }
      const loader = await plugin.auth.loader(getAuth)
      return loader.fetch("https://gateway.qoder.com.cn/v1/chat/completions", { method: "POST", headers, body: JSON.stringify(forwarded), signal })
    },
  }
}
