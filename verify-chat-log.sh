#!/usr/bin/env bash
set -euo pipefail
cd -- "$HOME/qoder-cn-proxy"
source ./node-path.sh
"$NODE_BIN" --env-file="$HOME/.config/qoder-cn-proxy/gateway.env" --input-type=module - <<'JS'
const key = process.env.QODER_PROXY_API_KEY
const admin = process.env.QODER_PROXY_ADMIN_KEY
if (!key || !admin || key === admin) throw new Error("Separate gateway and admin keys are not configured")
const base = "http://127.0.0.1:8787"
const prompt = "Reply exactly OK."
const response = await fetch(`${base}/v1/chat/completions`, {
  method: "POST",
  headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
  body: JSON.stringify({ model: "Fast", messages: [{ role: "user", content: prompt }], max_tokens: 32, stream: false }),
  signal: AbortSignal.timeout(90000),
})
const responseId = response.headers.get("x-request-id")
const payload = await response.json().catch(() => null)
if (!response.ok || !responseId) {
  console.log(JSON.stringify({ inference_http_status: response.status, request_id_present: Boolean(responseId), verified: false, retry_attempts: 0 }))
  process.exitCode = 1
} else {
  const url = new URL(`${base}/admin/logs`)
  url.searchParams.set("requestId", responseId)
  url.searchParams.set("limit", "5")
  const logsResponse = await fetch(url, { headers: { "X-Admin-Key": admin }, signal: AbortSignal.timeout(15000) })
  const logsPayload = logsResponse.ok ? await logsResponse.json() : null
  const item = logsPayload?.data?.find(record => record.request_id === responseId)
  const requestPrompt = item?.request?.messages?.find(message => message.role === "user")?.content
  const answer = payload?.choices?.[0]?.message?.content
  const verified = Boolean(item && requestPrompt === prompt && typeof answer === "string" && item.content === answer && item.tokens && item.billing && item.performance)
  console.log(JSON.stringify({
    request_id: responseId,
    model: payload?.model,
    inference_http_status: response.status,
    finish_reason: payload?.choices?.[0]?.finish_reason,
    prompt_recorded: requestPrompt === prompt,
    answer_recorded: typeof answer === "string" && item?.content === answer,
    log_status: logsResponse.status,
    token_source: item?.tokens?.source,
    tokens: item?.tokens ? { prompt: item.tokens.prompt, completion: item.tokens.completion, total: item.tokens.total } : null,
    speed: item?.performance ? { time_to_first_byte_ms: item.performance.time_to_first_byte_ms, output_tokens_per_second: item.performance.output_tokens_per_second, basis: item.performance.speed_basis } : null,
    price_factor: item?.billing?.model_price_factor?.current ?? null,
    estimated_relative_cost: item?.billing?.estimated ?? null,
    actual_credits_reported_by_qoder: item?.billing?.actual_credits ?? null,
    verified,
    retries: 0,
  }, null, 2))
  if (!verified) process.exitCode = 1
}
JS
