# Qoder CN 容器网关

基于 magpie-community/plugins 的 Qoder 0.2.92 适配器，固定提交及本地可靠性补丁见 [UPSTREAM.md](UPSTREAM.md)。这是社区客户端协议适配，并非官方保证稳定的 OpenAI API。仅使用你自己授权的账户；模型权限、计费、额度和排队限制保留。

## 目标与部署约束

- 目标：任意可通过 SSH 访问的 Linux 服务器或容器。将 `ssh-remote.conf.example` 复制为本地未跟踪的 `ssh-remote.conf`，填写服务器 HostName、User 和 Port；仓库不包含真实 SSH 目标。
- 部署目录由远端 `$HOME` 决定：`$HOME/qoder-cn-proxy`。脚本不使用 sudo、systemctl、宿主机防火墙或系统级服务安装，也不把 SSH 用户名是否为 root 当作权限依据。
- 服务器需预先提供 Node.js 22+ 与基础 shell 工具；Cloudflare Tunnel 部署另需 `cloudflared`。也可通过 `NODE_BIN`/`CLOUDFLARED_BIN` 指定用户态路径；脚本不自动安装软件。
- 网关与 tunnel 都是用户进程。退出 SSH 后可继续运行，但容器重启/回收后是否自动恢复取决于服务器平台；不能假设有 systemd。

实际部署状态以本地忽略的部署结果文件和当次终端输出为准；环境检查成功、进程存在或模板生成，都不能证明账户推理及公网链路已通过。

## 网络与鉴权

```text
本地客户端 ── SSH 转发 ───────────────┐
公网客户端 ── HTTPS / CF 命名隧道 ────┴─ 127.0.0.1:8787 ── Qoder CN
```

源站只监听回环地址。除 `/healthz` 和允许的浏览器 CORS 预检外，所有接口均要求 `Authorization: Bearer <网关 Key>`。安装时生成 256-bit 随机 Key，保存在权限 600 的 `$HOME/.config/qoder-cn-proxy/gateway.env`，由 Node 加载为环境变量。它不会转发到 Qoder。

账户 token 在 `$HOME/.local/state/qoder-cn-proxy/auth.json`，文件权限 600、父目录 700。它与网关 Key 是不同凭据。不要提交 token、Key、SSH 密码、Cloudflare token、`cert.pem` 或隧道凭据 JSON。没有公网登录、PAT 导入、配置修改或自动签到入口。

## API 范围

| 方法和路径 | 行为 |
|---|---|
| `GET /healthz` | 无 Key，仅返回 `{"status":"ok"}`；不代表账户已登录 |
| `GET /status` | 需网关 Key，登录状态与到期时间，不返回身份或 token |
| `GET /admin/logs` | 浏览器日志面板；输入独立 Admin Key 后读取 |
| `GET /admin/api/logs` | 需 `X-Admin-Key`，为浏览器面板及脚本提供 JSON 记录；普通网关 Key 无权访问 |
| `GET /admin/api/credits` | 需 `X-Admin-Key`，读取当前 Qoder CN 账户积分额度；普通网关 Key 无权访问 |
| `GET /v1/models` | 标准模型列表，只列当前账户实时目录中的 enabled 项 |
| `GET /v1/model` | 非标准兼容别名，返回相同列表 |
| `GET /v1/models/{id}` | 单个模型详情，不可用则 404 |
| `POST /v1/chat/completions` | JSON 或 SSE；工具调用、图片和推理能力由适配器及模型决定 |

Qoder Admin 面板 `/admin/logs` 会显示账户积分进度条；`/admin/api/credits` 读取 Qoder CN 账户用量接口，不发送推理请求。百分比按 Magpie 的 `used` 已用比例显示，文本同时列出已用量与剩余量；只有单位一致的计划、加购和团队共享额度才合并为总量，专属额度包单独显示。上游没有提供总量时不伪造比例，零额度会显示为已用 100%。

`/v1/responses`、embeddings、images、audio 等未实现，鉴权后明确返回 501；未知路径 404。不是全部 OpenAI API 兼容。网关错误使用 OpenAI `error` 对象；上游适配器拒绝保留其状态和错误格式。流开始后发生错误，不能再改变 HTTP 状态。

只接受 Bearer header，不接受 URL 中的 Key。不会将静态目录、Auto 或 disabled 模型伪装为可用。

模型标识采用“实际显示名优先、内部键兼容”：`/v1/models` 的 `id` 在唯一时使用账户目录里的实际名称（如 `DeepSeek-4.1-flash`），并附 `qoder_model_key`（如 `dfmodel`）。Chat 请求两者都接受，大小写不敏感匹配仅在该名称唯一时生效；响应 `model` 返回实际显示名。显示名重复或与内部键冲突时，`id` 回退为内部键，避免映射到错误模型。目录缓存 60 秒，未知标识会触发一次刷新。

## 请求审计日志

仅 `POST /v1/chat/completions` 会写入对话审计 JSONL。时间统一按中国标准时间（UTC+08:00）记录并按东八区自然日分片；面板的时间筛选也按东八区解释。Chat 记录包括 request ID、请求与完成时间、路径和 query 参数名、socket peer、可信 Cloudflare `CF-Connecting-IP`、未信任的 `X-Forwarded-For`、CF-Ray、User-Agent、状态/错误、模型显示名和内部键、完整请求消息及常见采样参数、工具定义名称、响应文本/推理文本/工具调用、response bytes、上游 token usage、缓存/推理 token、first-byte 延迟、总时长与 token/s。

- 存放位置：`$HOME/.local/state/qoder-cn-proxy/requests/requests-YYYY-MM-DD.jsonl`
- 目录权限 `700`、文件权限 `600`；浏览器面板 `/admin/logs` 需要独立 `QODER_PROXY_ADMIN_KEY`。JSON API `/admin/api/logs` 只接受 `X-Admin-Key`；网关模型 Key 不能读取审计记录。
- 每条记录默认最多 1 MiB、每天日志最多 32 MiB、保留 7 天；内容有上限时会标注截断。达到每日磁盘上限时停止追加记录并在网关日志写出无敏感信息告警。
- 页面顶部的红色「清除全部对话日志」按钮会先弹出不可撤销确认，再通过 Admin Key 删除所有保留期内的 `requests-*.jsonl` 文件；只清除日志，不碰网关配置、Qoder 登录或 Tunnel 凭据。清理操作也写入 Admin API 审计之外（不写入对话日志），避免清完立刻又产生一条清理记录。
- 记录保存用户提示、模型回答、代码和工具参数，属于敏感数据。日志本身未加密；有权限读取容器 HOME 的用户仍能访问。不要将 Admin Key 配到普通模型客户端；建议只通过本机 SSH 隧道查询。
- 常见 Bearer/API key/JWT、密码字段和私钥块会脱敏；图片 data URL 不保存像素内容。但脱敏规则不可能识别所有秘密，**不可把脱敏视为绝对保证**。
- IP 处理：socket peer 始终记录；仅当连接来自本地回环代理且 `CF-Connecting-IP` 是有效单一 IP 时才作为客户端 IP。`X-Forwarded-For` 单独标为未信任，不用于判定来源。Admin Key 封禁使用同一来源判定。
- `tokens.source=qoder_upstream_usage` 表示适配器收到并映射了 Qoder token usage；缺少 usage 时以 UTF-8 bytes/4 粗估并明确标记。价格倍率来自账户模型目录。
- Qoder chat 响应不提供可确认的单请求实扣 credits/currency。`billing.actual_credits` 和真实金额保持 `null`；`billing.estimated.value` 是 `(prompt_tokens + completion_tokens) × price_factor` 的相对比较单位 `price_factor_weighted_tokens`，**不是 Qoder 账单、credits 或货币**。无已知倍率时不计算估值。

- Admin Key 按 IP 封禁：15 分钟内 `/admin/logs`、`/admin/api/logs` 或 `/admin/api/credits` 连续 3 次输入错误会封禁该 IP 24 小时；失败/封禁状态持久保存在权限 600 的 `$HOME/.local/state/qoder-cn-proxy/admin-lockouts.json`，跨进程用锁串行更新，文件默认上限 4 MiB。被封 IP 访问 Admin 路由返回 429/`Retry-After`；网关模型 API 不受此 Admin 封禁影响；成功 Admin Key 验证会清掉该 IP 的失败计数。最多保存 10000 个 IP 条目，达到条目或字节上限会拒绝新失败记录，不覆盖现有封禁。可按部署环境设置 `QODER_PROXY_ADMIN_LOCKOUT_MAX_RECORDS` 和 `QODER_PROXY_ADMIN_LOCKOUT_MAX_FILE_BYTES`。
- 安全解封：只有从服务器本机/SSH 回环连接并提供网关 API Key 才能调用解封接口。可先经 SSH 本地转发到 `127.0.0.1:8787`，再执行：

```bash
cd "$HOME/qoder-cn-proxy"
source ./node-path.sh
read -r -p '被封 IP: ' BLOCKED_IP
"$NODE_BIN" --env-file="$HOME/.config/qoder-cn-proxy/gateway.env" --input-type=module -e 'const ip=process.argv[1];const r=await fetch("http://127.0.0.1:8787/admin/unlock-ip",{method:"POST",headers:{Authorization:`Bearer ${process.env.QODER_PROXY_API_KEY}`,"Content-Type":"application/json"},body:JSON.stringify({ip})});console.log(r.status,await r.text());if(!r.ok)process.exitCode=1' "$BLOCKED_IP"
unset BLOCKED_IP
```

不要在公网开放 `/admin/unlock-ip`；网关仅绑定回环地址，该路径也会拒绝带 Cloudflare 来源标记的请求。

首次 `setup.mjs` 会单独生成 Admin Key；已有网关环境文件则只补缺失的 Admin Key，不轮换现有 Key。通过私密 SSH 终端查看它（会显示在当前终端，勿贴到聊天）：

```bash
cd "$HOME/qoder-cn-proxy"
source ./node-path.sh
"$NODE_BIN" auth.mjs admin-key
```

请求最近记录（可用 `limit`、`model`、`status`、`path`、`requestId`、`source`、`ip`、`from`、`to` 过滤；日期时间无时区时按 UTC+08:00 解释。响应的 `next_before` 是不透明分页游标，下一页原样传回 `before`，即使多条请求时间戳相同也不会跳过记录）：

浏览器方式：将日志 Admin Key 输入 `https://你的域名/admin/logs` 页面。卡片按请求时间倒序，直接显示 UTC+08:00 时间；输入与回答分区展示，主要突出模型、状态、Token、耗时、速度和相对费用估算，CF-Ray、来源细节与请求 ID 等技术字段收在可展开的审计详情中。页面通过 `/admin/api/logs` 查询记录、`/admin/api/credits` 读取额度；Key 只保存在当前页 JS 内存，刷新或关闭页面即清除，不写入 URL、localStorage 或 cookie。页面使用 CSP nonce，日志字段以纯文本插入 DOM。因为 Admin Key 一旦使用就已暴露给该浏览器环境，不建议在公用/受管理浏览器中登录；也可以只用下方 SSH 命令。

SSH 命令行方式：

```bash
cd "$HOME/qoder-cn-proxy"
source ./node-path.sh
export QODER_PROXY_ADMIN_KEY="$("$NODE_BIN" auth.mjs admin-key)"
"$NODE_BIN" --input-type=module -e 'const u=new URL("http://127.0.0.1:8787/admin/api/logs");u.searchParams.set("limit","100");const r=await fetch(u,{headers:{"X-Admin-Key":process.env.QODER_PROXY_ADMIN_KEY}});console.log(await r.text());if(!r.ok)process.exitCode=1'
unset QODER_PROXY_ADMIN_KEY
```

`limit` 最大 500。公网 tunnel 不提供日志页面 UI；实际 `/admin/logs` 面板经 HTTPS 由服务器提供。即便独立 Admin Key 保护 JSON API，仍建议只在自己可信的浏览器中使用，或经 SSH 隧道查询。响应包含明文对话内容，复制/导出时需按敏感数据处理。


## 1. SSH 检查与上传（本机 PowerShell）

在此文件所在目录运行：

```powershell
.\Inspect-Remote.ps1
.\Deploy-Remote.ps1
```

密码只在你自己的 SSH 终端中输入。脚本通过本地忽略的 `ssh-remote.conf` 和 OpenSSH 连接；不读取或解密系统凭据库，也不修改全局 SSH 配置。默认别名是 `qoder-server`，可通过 `-SshConfig`、`-HostAlias` 指定已有入口。

上传脚本先将归档上传到远端 HOME，再创建 `$HOME/qoder-cn-proxy`；目标已存在会停止，不覆盖。然后检查可用 Node、生成私密环境文件、运行短测试并启动网关。不会安装软件或发布 Cloudflare。若初始化失败，文件保留供诊断；不要盲目重跑覆盖，可在 SSH 终端中检查后执行：

```bash
cd "$HOME/qoder-cn-proxy"
bash bootstrap.sh
```

若需指定非 PATH 的运行时，设置 `NODE_BIN=/实际的/node/路径` 后运行脚本。部署不依赖 `npm install`。

## 2. Qoder CN 官方设备授权

本机终端：

```powershell
ssh -F .\ssh-remote.conf -t qoder-server 'bash qoder-cn-proxy/login-and-start.sh'
```

服务器会显示 `https://qoder.cn/device/selectAccounts?...`。用自己的浏览器登录并授权，最长等待 15 分钟。token 保存到服务器，不打印。完成后启动网关并验证 live 模型列表；**读取模型目录不是实际推理验证**。

这一步先停止网关再替换完整登录状态，防止同一账户刷新 token 被多个进程同时使用。登录失败时网关保持停止，处理后再启动。

## 3. 本地连接

保持隧道终端打开：

```powershell
.\Connect-Remote.ps1
# Equivalent:
ssh -F .\ssh-remote.conf -N -T -o ExitOnForwardFailure=yes -L 127.0.0.1:8787:127.0.0.1:8787 qoder-server
```

客户端配置：

```text
协议：OpenAI Compatible / Chat Completions
Base URL：http://127.0.0.1:8787/v1
API Key：服务器生成的 QODER_PROXY_API_KEY
Model：/v1/models 返回的 id
```

若客户端自动拼接 `/v1`，Base URL 只填 `http://127.0.0.1:8787`，避免 `/v1/v1`。关闭 Responses API 模式，改用 Chat Completions。

在自己的私密 SSH 终端中查看 Key（只显示在终端，不要粘贴到聊天或录屏）：

```bash
cd "$HOME/qoder-cn-proxy"
source ./node-path.sh
"$NODE_BIN" --env-file="$HOME/.config/qoder-cn-proxy/gateway.env" -p 'process.env.QODER_PROXY_API_KEY'
```

本地 PowerShell：

```powershell
$secret = Read-Host 'Gateway API Key' -AsSecureString
$env:OPENAI_API_KEY = [System.Net.NetworkCredential]::new('', $secret).Password
$env:OPENAI_BASE_URL = 'http://127.0.0.1:8787/v1'
$headers = @{ Authorization = "Bearer $env:OPENAI_API_KEY" }
$models = Invoke-RestMethod "$env:OPENAI_BASE_URL/models" -Headers $headers
$models.data | Select-Object id, name
$model = Read-Host 'Model ID'
$body = @{ model=$model; messages=@(@{role='user';content='Reply only OK'}); max_tokens=64; stream=$false } | ConvertTo-Json -Depth 8
Invoke-RestMethod "$env:OPENAI_BASE_URL/chat/completions" -Method Post -Headers $headers -ContentType 'application/json' -Body $body
```

真实推理会消耗账户额度；一次短请求足够初步验证，不要并发重复请求来测试。流式、工具调用、图片及长上下文需按需求实测。

## 4. Cloudflare 命名隧道（用户进程）

**不要使用临时 Quick Tunnel 作为 OpenAI SSE 方案**：Cloudflare 官方明确说 Quick Tunnel 不支持 SSE。应绑定自己的域名并使用命名隧道。

启动会对外发布配置中的路由，需先确定实际域名与 tunnel 身份并批准发布。没有这些输入时只提供模板，不把示例视为真实资源。若已有 cloudflared 配置或进程，先检查，不能覆盖或终止其他服务。

### A. 已有本地托管命名隧道

使用已有的 UUID 与凭据文件，生成全新的私密配置：

```bash
cd "$HOME/qoder-cn-proxy"
source ./node-path.sh
"$NODE_BIN" configure-tunnel.mjs --hostname qoder-api.你的真实域名 --tunnel 实际UUID --credentials "$HOME/.cloudflared/实际UUID.json"
```

该命令只写 `$HOME/.config/qoder-cn-proxy/cloudflared.yml`，不创建 DNS、不启动 tunnel、不覆盖现有配置。YAML 不展开 `$HOME`；生成器写入实际绝对路径，因此不要直接运行仍含占位符的 `cloudflared.example.yml`。

若尚无命名隧道，可在自己的终端按官方流程 `cloudflared tunnel login`、`cloudflared tunnel create qoder-cn-proxy`；登录需要你自己的 Cloudflare 账户。`cloudflared tunnel route dns ...` 是 DNS 发布动作，只有在确定域名且批准发布后执行。

审核配置并允许发布后：

```bash
bash tunnel.sh start config
bash tunnel.sh status
bash tunnel.sh stop
```

### B. Dashboard 远程托管的命名隧道

在 Cloudflare Dashboard 中设置 Published application route：真实 hostname → `HTTP` → `127.0.0.1:8787`。不要同时使用本地托管 credentials-file 方案。

在自己的私密 SSH 终端保存连接器 token（隐藏输入，不进命令行）：

```bash
cd "$HOME/qoder-cn-proxy"
bash tunnel.sh set-token
# 审核域名路由并允许发布后：
bash tunnel.sh start token
```

token 写入权限 600 的 `tunnel.env`，启动时作为 `TUNNEL_TOKEN` 环境变量传给 cloudflared，不用 `--token 明文`。如果发现可能被隐式读取的默认配置，token 模式会停止，要求先检查，避免混用其他路由。

cloudflared 使用现有可执行文件或 `CLOUDFLARED_BIN` 指定的用户态二进制，不安装系统服务。metrics 只监听 `127.0.0.1:18787`。`status` 只确认进程，不证明边缘连接、DNS 或公网请求成功。

公网客户端 Base URL：`https://你的真实域名/v1`，仍需同一个网关 Key。上线后至少验证：无 Key 模型请求 401、正确 Key 模型列表、一次 JSON 推理、一次 SSE 请求收到正常完成。不得从本地离线测试推断 CF 链路通过。

API 域名应避免缓存与内容改写；可在边缘增加限流。Cloudflare Access 是额外保护，但客户端必须支持其 service-token headers，否则可能收到 HTML 登录页。

命名隧道不会取消 Cloudflare 的代理超时。官方 524 文档列出默认 Proxy Read Timeout 为 125 秒；排队时优先 `stream:true`，但保活能否穿过完整链路仍需实测。长非流式请求可走 SSH。

## Admin Key IP 封禁与解封

Admin Key 连续失败达到 3 次（按 IP、15 分钟滑动窗口）会封禁 24 小时；锁定计数以权限 `600` 持久化到 `$HOME/.local/state/qoder-cn-proxy/admin-lockouts.json`，目录为 `700`，并用跨进程文件锁保护更新。锁定数据最多 10000 个 IP、4 MiB；达到上限时不接受新的失败 IP 记录，并保留已有封禁。被封 IP 会在 Admin 页面/API 收到 HTTP 429 和 `Retry-After`，不会影响同 IP 的模型 API。IP 来源与审计记录一致：仅信任回环连接携带的单一有效 `CF-Connecting-IP`；普通远端直连用 socket peer，拒绝用可伪造的 `X-Forwarded-For`。

锁定过期后，正确 Admin Key 登录自动清除失败计数。管理员误封时，只能在服务器本机或 SSH 本地转发中，用网关 API Key 解封单个 IP；公网请求、含 Cloudflare 来源头的请求都会被拒绝：

```bash
cd "$HOME/qoder-cn-proxy"
source ./node-path.sh
read -r -p '要解封的单个 IP: ' BLOCKED_IP
"$NODE_BIN" --env-file="$HOME/.config/qoder-cn-proxy/gateway.env" --input-type=module -e 'const ip=process.argv[1];const response=await fetch("http://127.0.0.1:8787/admin/unlock-ip",{method:"POST",headers:{Authorization:`Bearer ${process.env.QODER_PROXY_API_KEY}`,"Content-Type":"application/json"},body:JSON.stringify({ip})});console.log(response.status,await response.text());if(!response.ok)process.exitCode=1' "$BLOCKED_IP"
unset BLOCKED_IP
```

Admin Key 与网关 API Key 不同。丢失 Admin Key 时，通过服务器 SSH 读取/处理；不要提供一个公网解封 URL。

## 配置和维护

| 变量 | 默认 |
|---|---|
| `QODER_PROXY_API_KEY` | 必填，32–256 个无空格 ASCII 字符；模型请求 Key |
| `QODER_PROXY_ADMIN_KEY` | `setup.mjs` 首次创建，或为旧环境补齐；与 API Key 分离，日志查询专用 |
| `QODER_PROXY_ADMIN_FAILURE_THRESHOLD` | `3` 次错误后封禁 |
| `QODER_PROXY_ADMIN_FAILURE_WINDOW_MS` | `900000`（15 分钟） |
| `QODER_PROXY_ADMIN_BAN_MS` | `86400000`（24 小时） |
| `QODER_PROXY_ADMIN_LOCKOUT_MAX_RECORDS` | `10000` 个 IP |
| `QODER_PROXY_ADMIN_LOCKOUT_MAX_FILE_BYTES` | `4194304`（4 MiB） |
| `QODER_PROXY_LOG_DIR` | `~/.local/state/qoder-cn-proxy/requests` |
| `QODER_PROXY_LOG_MAX_CONTENT` | `65536` UTF-8 bytes per text field |
| `QODER_PROXY_LOG_MAX_RECORD_BYTES` | `1048576`（1 MiB/记录） |
| `QODER_PROXY_LOG_MAX_BYTES_PER_DAY` | `33554432`（32 MiB/东八区自然日） |
| `QODER_PROXY_LOG_RETENTION_DAYS` | `7` |
| `QODER_PROXY_LOG_CAPTURE_BYTES` | `8388608`（8 MiB/响应，仅用于提取日志摘要，不影响转发） |
| `QODER_PROXY_PORT` | `8787`；更改后同步 tunnel 和 SSH 转发端口 |
| `QODER_PROXY_STATE_DIR` | `~/.local/state/qoder-cn-proxy` |
| `QODER_PROXY_CONCURRENCY` | `2` |
| `QODER_PROXY_REQUESTS_PER_MINUTE` | `30`，全 Key 共用令牌桶 |
| `QODER_PROXY_MAX_BODY` | `8388608`（8 MiB） |
| `QODER_PROXY_TIMEOUT_MS` | `3900000`，不改变 CF/客户端限制 |
| `QODER_PROXY_CORS_ORIGINS` | 空；浏览器直连才需显式 Origin，不允许 `*` |

CORS 不是鉴权，允许的浏览器 Origin 仍需 Key。不要在公开前端代码里硬编码 Key。

```bash
cd "$HOME/qoder-cn-proxy"
bash manage.sh status
bash manage.sh stop
bash manage.sh start
bash tunnel.sh status
# 日志不应包含密钥；适配器可另记队列/协议诊断。
less "$HOME/.local/state/qoder-cn-proxy/gateway.log"
less "$HOME/.local/state/qoder-cn-proxy/cloudflared.log"
```

启动脚本使用 `setsid + nohup` 脱离 SSH 终端，并由实际服务进程写入 PID。是否能跨会话存活仍以一次断开后新建 SSH 连接的检查为准；容器重启后需要手动或通过平台用户任务重新启动。不安装或假设 systemd。脚本只停止 PID 文件指向且命令行匹配的进程，不使用 `pkill`，不自动 SIGKILL。

Key 泄漏时先停 tunnel/网关，再在私密环境文件中轮换并重启。`setup.mjs` 从不覆盖已有 Key。不要复制同一个 OAuth 状态到多个进程同时刷新。

## 参考

- [固定上游](https://github.com/magpie-community/plugins/tree/b2aac1b48e4bb795b47447db346c98a88c10cdfe/packages/qoder)
- [Quick Tunnel 限制](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/)
- [cloudflared 参数](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/cloudflared-parameters/run-parameters/)
- [Cloudflare 524](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-524/)

本地模拟检查不是本次真实 Qoder 账户或公网服务的验证结果。
