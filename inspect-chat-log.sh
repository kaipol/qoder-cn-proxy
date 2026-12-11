#!/usr/bin/env bash
set -euo pipefail
cd -- "$HOME/qoder-cn-proxy"
source ./node-path.sh
"$NODE_BIN" --input-type=module - <<'JS'
import { readdir, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
const dir = join(homedir(), ".local", "state", "qoder-cn-proxy", "requests")
const names = (await readdir(dir).catch(() => [])).filter(name => /^requests-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort().reverse()
const matches = []
for (const name of names.slice(0, 2)) {
  const text = await readFile(join(dir, name), "utf8").catch(() => "")
  for (const line of text.split("\n").reverse()) {
    if (!line.trim()) continue
    let entry
    try { entry = JSON.parse(line) } catch { continue }
    if (entry.path === "/v1/chat/completions") matches.push(entry)
    if (matches.length >= 5) break
  }
  if (matches.length >= 5) break
}
console.log(JSON.stringify({
  chat_records_found: matches.length,
  latest: matches.slice(0, 3).map(entry => ({
    request_id: entry.request_id,
    started_at: entry.started_at,
    status: entry.status,
    model: entry.model_served,
    prompt_match: entry.request?.messages?.some(message => message.role === "user" && message.content === "Reply exactly OK.") || false,
    answer_recorded: typeof entry.content === "string" && entry.content.length > 0,
    token_source: entry.tokens?.source || null,
    tokens: entry.tokens ? { prompt: entry.tokens.prompt, completion: entry.tokens.completion, total: entry.tokens.total } : null,
    estimated_relative_cost: entry.billing?.estimated || null,
    actual_credits_reported_by_qoder: entry.billing?.actual_credits ?? null,
  })),
}, null, 2))
JS
