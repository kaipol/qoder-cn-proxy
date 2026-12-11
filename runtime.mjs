import { mkdir, readFile, writeFile, rename, chmod, unlink, readdir, rm } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { randomInt, randomUUID } from "node:crypto"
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

const accountIdPattern = /^(?:legacy|[a-f0-9-]{36})$/i
const accountLabel = value => typeof value === "string" && value.trim().length > 0 && value.trim().length <= 80 ? value.trim() : null
const accountIdentity = auth => JSON.stringify([
  auth?.vpc || auth?.dedicated || "",
  auth?.accountId || auth?.account_id || auth?.uid || "",
  auth?.teamId || auth?.team_id || auth?.organizationId || auth?.organization_id || "",
])
const atomicJson = async (file, value) => {
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" })
    await rename(temporary, file)
    await chmod(file, 0o600)
  } finally {
    await unlink(temporary).catch(() => {})
  }
}
const readJson = async file => {
  try { return JSON.parse(await readFile(file, "utf8")) }
  catch (error) { if (error.code === "ENOENT") return null; throw error }
}

export async function createAccountPool(directory = stateDirectory(), { runtimeFactory = createRuntime, maxAccounts = 20 } = {}) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await chmod(directory, 0o700)
  const accountsDirectory = join(directory, "accounts")
  await mkdir(accountsDirectory, { recursive: true, mode: 0o700 })
  await chmod(accountsDirectory, 0o700)
  const settingsFile = join(directory, "account-settings.json")
  const runtimes = new Map()
  const pending = new Map()
  let cursor = 0
  let settingsSaving = Promise.resolve()
  let accountSaving = Promise.resolve()

  const accountDirectory = id => {
    if (!accountIdPattern.test(id)) throw Object.assign(new Error("Invalid account ID"), { status: 400, code: "invalid_account_id" })
    return join(accountsDirectory, id)
  }
  const metadataFile = id => join(accountDirectory(id), "account.json")
  const writeMetadata = async account => {
    const dir = accountDirectory(account.id)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await chmod(dir, 0o700)
    await atomicJson(metadataFile(account.id), account)
  }
  const readSettings = async () => {
    const value = await readJson(settingsFile)
    const strategy = value?.strategy === "random" ? "random" : "round_robin"
    return { strategy }
  }
  const setStrategy = strategy => {
    if (!["round_robin", "random"].includes(strategy)) throw Object.assign(new Error("Strategy must be round_robin or random"), { status: 400, code: "invalid_account_strategy" })
    const operation = settingsSaving.then(async () => atomicJson(settingsFile, { version: 1, strategy }))
    settingsSaving = operation.catch(() => {})
    return operation.then(() => ({ strategy }))
  }
  const runtimeFor = async id => {
    let value = runtimes.get(id)
    if (!value) {
      const dir = id === "legacy" ? directory : accountDirectory(id)
      value = (async () => {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await chmod(dir, 0o700)
        return runtimeFactory(dir)
      })()
      runtimes.set(id, value)
      value.catch(() => { if (runtimes.get(id) === value) runtimes.delete(id) })
    }
    return value
  }
  const importLegacy = async () => {
    const legacyDir = accountDirectory("legacy")
    const legacyAuth = join(directory, "auth.json")
    const metaFile = metadataFile("legacy")
    const meta = await readJson(metaFile)
    const oldAuth = await readJson(legacyAuth)
    if (!meta && !oldAuth) return
    await mkdir(legacyDir, { recursive: true, mode: 0o700 })
    await chmod(legacyDir, 0o700)
    if (!meta) await atomicJson(metaFile, { id: "legacy", label: "主账号", enabled: true, created_at: new Date().toISOString() })
  }
  await importLegacy()

  const readAccounts = async () => {
    const entries = await readdir(accountsDirectory, { withFileTypes: true })
    const accounts = []
    for (const entry of entries) {
      if (!entry.isDirectory() || !accountIdPattern.test(entry.name)) continue
      const meta = await readJson(metadataFile(entry.name)).catch(() => null)
      if (!meta || meta.id !== entry.name || !accountLabel(meta.label)) continue
      const runtime = await runtimeFor(meta.id)
      let status = { authenticated: false, expires_at: null }
      try { status = await runtime.status() } catch {}
      accounts.push({
        id: meta.id,
        label: accountLabel(meta.label),
        enabled: meta.enabled !== false,
        authenticated: Boolean(status.authenticated),
        login_pending: meta.login_pending === true && pending.get(meta.id)?.status === "pending",
        expires_at: status.expires_at || null,
        created_at: typeof meta.created_at === "string" ? meta.created_at : null,
      })
    }
    return accounts.sort((a, b) => String(a.created_at || "").localeCompare(String(b.created_at || "")) || a.id.localeCompare(b.id))
  }
  const getUsable = async () => {
    const all = await readAccounts()
    return all.filter(account => account.enabled && account.authenticated)
  }
  const scheduled = async accounts => {
    if (accounts.length < 2) return accounts
    const { strategy } = await readSettings()
    if (strategy === "random") {
      const shuffled = [...accounts]
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = randomInt(i + 1)
        ;[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]
      }
      return shuffled
    }
    const start = cursor % accounts.length
    cursor = (start + 1) % accounts.length
    return [...accounts.slice(start), ...accounts.slice(0, start)]
  }
  const prunePending = () => {
    const now = Date.now()
    for (const [id, item] of pending) if (item.status !== "pending" && now - item.started_at > 30 * 60 * 1000) pending.delete(id)
  }
  let loginStarting = Promise.resolve()
  const startAccountLoginLocked = async (label) => {
    prunePending()
    const name = accountLabel(label)
    if (!name) throw Object.assign(new Error("Account label must be 1–80 characters"), { status: 400, code: "invalid_account_label" })
    const existing = await readAccounts()
    if (existing.length >= maxAccounts) throw Object.assign(new Error("Maximum account count reached"), { status: 409, code: "account_limit_reached" })
    const id = randomUUID()
    const runtime = await runtimeFor(id)
    let flow
    try {
      flow = await runtime.login()
      const url = new URL(flow?.url)
      if (url.protocol !== "https:" || !["qoder.cn", "www.qoder.cn"].includes(url.hostname)) throw new Error("Unexpected Qoder authorization URL")
    } catch (error) {
      runtimes.delete(id)
      await rm(accountDirectory(id), { recursive: true, force: true })
      throw Object.assign(new Error("Could not start Qoder CN authorization"), { status: 502, code: "account_login_start_failed" })
    }
    const item = { id, label: name, url: flow.url, status: "pending", started_at: Date.now(), error: null, completion: null }
    await writeMetadata({ id, label: name, enabled: true, login_pending: true, created_at: new Date().toISOString() })
    pending.set(id, item)
    item.completion = (async () => {
      try {
        const result = await flow.callback()
        if (result?.type !== "success" || !result.access || !result.uid) throw new Error("Incomplete account authorization")
        const registration = accountSaving.then(async () => {
          if (item.status !== "pending") throw Object.assign(new Error("Account authorization was cancelled"), { code: "account_login_cancelled" })
          const existingAccounts = await readAccounts()
          for (const account of existingAccounts) {
            const current = await (await runtimeFor(account.id)).getAuth()
            if (current?.uid && accountIdentity(current) === accountIdentity(result)) {
              throw Object.assign(new Error("This Qoder CN account is already in the account pool"), { status: 409, code: "duplicate_qoder_account" })
            }
          }
          await runtime.replaceAuth(result)
          await writeMetadata({ id, label: name, enabled: true, created_at: new Date().toISOString() })
        })
        accountSaving = registration.catch(() => {})
        await registration
        item.status = "complete"
        return { id, label: name, status: item.status }
      } catch (error) {
        const cancelled = item.status === "cancelled" || error?.code === "account_login_cancelled"
        const duplicate = error?.code === "duplicate_qoder_account"
        if (!cancelled) {
          item.status = "failed"
          item.error = duplicate ? "This Qoder CN account is already in the account pool." : "Qoder CN authorization failed or expired; retry adding this account."
        }
        runtimes.delete(id)
        await rm(accountDirectory(id), { recursive: true, force: true }).catch(() => {})
        throw Object.assign(new Error(item.error || "Account authorization was cancelled"), { status: duplicate ? 409 : cancelled ? 409 : 502, code: duplicate ? "duplicate_qoder_account" : cancelled ? "account_login_cancelled" : "account_login_failed" })
      }
    })()
    item.completion.catch(() => {})
    return { id, label: name, url: flow.url, status: item.status }
  }
  const startAccountLogin = label => {
    const operation = loginStarting.then(() => startAccountLoginLocked(label), () => startAccountLoginLocked(label))
    loginStarting = operation.catch(() => {})
    return operation
  }
  const getLogin = id => {
    const item = pending.get(id)
    if (!item) return null
    if (item.status === "pending" && Date.now() - item.started_at > 16 * 60 * 1000) {
      item.status = "expired"
      item.error = "Qoder CN authorization expired; retry adding this account."
    }
    return { id: item.id, label: item.label, status: item.status, error: item.error }
  }
  const waitForLogin = async id => {
    const item = pending.get(id)
    if (!item) throw new Error("No pending account authorization")
    return item.completion
  }
  const updateAccount = async (id, fields = {}) => {
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw Object.assign(new Error("Account update must be a JSON object"), { status: 400, code: "invalid_account_update" })
    const meta = await readJson(metadataFile(id))
    if (!meta || meta.id !== id) throw Object.assign(new Error("Account not found"), { status: 404, code: "account_not_found" })
    const next = { ...meta }
    if (fields.label !== undefined) {
      const label = accountLabel(fields.label)
      if (!label) throw Object.assign(new Error("Account label must be 1–80 characters"), { status: 400, code: "invalid_account_label" })
      next.label = label
    }
    if (fields.enabled !== undefined) {
      if (typeof fields.enabled !== "boolean") throw Object.assign(new Error("enabled must be a boolean"), { status: 400, code: "invalid_account_update" })
      next.enabled = fields.enabled
    }
    await writeMetadata(next)
    return { id, label: next.label, enabled: next.enabled !== false, authenticated: Boolean((await runtimeFor(id)).status().then(value => value.authenticated).catch(() => false)) }
  }
  const removeAccount = id => {
    const operation = accountSaving.then(async () => {
      const meta = await readJson(metadataFile(id))
      if (!meta || meta.id !== id) throw Object.assign(new Error("Account not found"), { status: 404, code: "account_not_found" })
      const login = pending.get(id)
      if (login?.status === "pending") {
        login.status = "cancelled"
        login.error = "Account authorization was cancelled because the account was removed."
      }
      if (id === "legacy") await unlink(join(directory, "auth.json")).catch(error => { if (error.code !== "ENOENT") throw error })
      await rm(accountDirectory(id), { recursive: true, force: true })
      runtimes.delete(id)
      return { id, removed: true }
    })
    accountSaving = operation.catch(() => {})
    return operation
  }
  const resolveMatches = async (requested, accounts, signal) => {
    const matches = []
    for (const account of accounts) {
      signal?.throwIfAborted()
      const runtime = await runtimeFor(account.id)
      const resolved = await runtime.resolveModel(requested, { signal })
      if (resolved) matches.push({ account, runtime, resolved })
    }
    return matches
  }
  const orderedMatches = async (requested, { signal } = {}) => {
    const eligible = await getUsable()
    if (!eligible.length) throw Object.assign(new Error("No enabled Qoder CN accounts are authorized"), { status: 503, code: "qoder_accounts_unavailable" })
    const matches = await resolveMatches(requested, eligible, signal)
    if (!matches.length) throw Object.assign(new Error("Model is not available on any enabled Qoder CN account"), { status: 404, code: "model_not_found" })
    const accountOrder = await scheduled(matches.map(match => match.account))
    const ordered = accountOrder.map(account => matches.find(match => match.account.id === account.id))
    return { matches: ordered }
  }

  return {
    async status() {
      const accounts = await readAccounts()
      const enabled = accounts.filter(account => account.enabled && account.authenticated)
      return { authenticated: enabled.length > 0, account_count: accounts.length, available_account_count: enabled.length, expires_at: enabled.length === 1 ? enabled[0].expires_at : null }
    },
    async accounts() {
      const [accounts, settings] = await Promise.all([readAccounts(), readSettings()])
      return { accounts, strategy: settings.strategy, max_accounts: maxAccounts }
    },
    async setStrategy(strategy) { return setStrategy(strategy) },
    async updateAccount(id, fields) { return updateAccount(id, fields) },
    async removeAccount(id) { return removeAccount(id) },
    async startAccountLogin(label) { return startAccountLogin(label) },
    getAccountLogin(id) { return getLogin(id) },
    async waitForAccountLogin(id) { return waitForLogin(id) },
    async models({ signal } = {}) {
      const accounts = await getUsable()
      if (!accounts.length) throw Object.assign(new Error("Sign in with node auth.mjs login on the server"), { status: 401, code: "qoder_auth_required" })
      const merged = new Map()
      for (const account of accounts) {
        signal?.throwIfAborted()
        const runtime = await runtimeFor(account.id)
        let listing
        try { listing = await runtime.models({ signal }) } catch { continue }
        for (const model of listing) {
          const existing = merged.get(model.id)
          if (!existing) merged.set(model.id, { ...model, qoder_available_accounts: 1 })
          else {
            existing.qoder_available_accounts++
            if (existing.qoder_model_key !== model.qoder_model_key) existing.qoder_model_key = null
            if (existing.qoder_price_factor !== model.qoder_price_factor) existing.qoder_price_factor = null
            if (existing.qoder_is_free !== model.qoder_is_free) existing.qoder_is_free = null
          }
        }
      }
      if (!merged.size) throw Object.assign(new Error("No authorized account has an available model catalog"), { status: 503, code: "qoder_models_unavailable" })
      return [...merged.values()]
    },
    async resolveModel(requested, options = {}) {
      try { return (await orderedMatches(requested, options)).matches[0]?.resolved ?? null }
      catch (error) { if (options.signal?.aborted) throw error; return null }
    },
    async prepareChat(body, options = {}) {
      const eligible = await getUsable()
      if (!eligible.length) throw Object.assign(new Error("No enabled Qoder CN accounts are authorized"), { status: 503, code: "qoder_accounts_unavailable" })
      const matches = await resolveMatches(String(body.model ?? ""), eligible, options.signal)
      if (!matches.length) throw Object.assign(new Error("Model is not available on any enabled Qoder CN account"), { status: 404, code: "model_not_found" })
      const order = await scheduled(matches.map(match => match.account))
      const ordered = order.map(account => matches.find(match => match.account.id === account.id))
      for (let index = 0; index < ordered.length; index++) {
        const match = ordered[index]
        const account = match.account
        options.signal?.throwIfAborted()
        const runtime = match.runtime
        const resolved = match.resolved
        const response = await runtime.chat(body, options)
        const retryable = [401, 403, 429].includes(response.status)
        if (retryable && index + 1 < ordered.length) {
          response.body?.cancel().catch(() => {})
          continue
        }
        return { response, resolved, account: { id: account.id, label: account.label } }
      }
      throw Object.assign(new Error("All matching Qoder CN accounts failed before a response was available"), { status: 502, code: "qoder_accounts_failed" })
    },
    async chat(body, options = {}) {
      return (await this.prepareChat(body, options)).response
    },
    async credits() {
      const accounts = await readAccounts()
      const results = await Promise.all(accounts.map(async account => {
        let credits
        try { credits = await (await runtimeFor(account.id)).credits() }
        catch { credits = { available: false, reason: "upstream_unavailable" } }
        return { id: account.id, label: account.label, enabled: account.enabled, ...credits }
      }))
      return { available: results.some(account => account.available), updated_at: new Date().toISOString(), accounts: results }
    },
  }
}
