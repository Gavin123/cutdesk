# 安全政策（Security Policy）

CutDesk 定位为本地优先的 AI 影视制片工作台，默认保护用户的本地剧本、媒体素材与各类模型 API 凭据。本文档说明项目的内置安全基线与安全漏洞私密披露流程。

---

## 支持版本

| 版本 | 是否提供安全更新 |
| :--- | :--- |
| `1.x`（最新稳定版） | 是 |
| `main`（开发主干） | 是 |
| `< 1.0.0` | 否（请升级至最新稳定版） |

---

## 内置首日安全基线

CutDesk 在设计之初即将以下 6 项防御措施固化为服务端与引擎层硬性不变量：

1. **SSRF 出站网络防护（`apps/server/src/security/ssrf.ts`）**
   - `@cutdesk/providers` 在 ESLint 门禁层严禁直接调用全局 `fetch` 或 Node 网络模块，所有外部模型请求统一经 `SafeHttpClientPort` → `safeFetch` 发出。
   - 出站前执行 DNS 解析并对全部解析结果逐一校验 IPv4 / IPv6 CIDR：默认封禁回环地址（`127.0.0.0/8`、`::1`）、RFC1918 私网、链路本地与保留网段；**云元数据网段（`169.254.0.0/16`）永久封禁，即使显式标记 `isLocalService` 亦不放行**。
   - 手动处理最多 5 跳 HTTP 重定向，逐跳复核目标 IP，并在跨源重定向时自动剥离 `Authorization` 等敏感请求头。
2. **凭据静态加密与日志脱敏（`apps/server/src/security/crypto.ts` & `logger.ts`）**
   - 全部模型渠道 API Key 落库前使用 `AES-256-GCM`（每条记录独立随机 96-bit IV + AuthTag，`enc:v1:` 密文格式）加密存储。
   - 主密钥优先读取 `CUTDESK_SECRET_KEY`；缺省时在 `${CUTDESK_DATA_DIR}/secret.key` 自动生成 32 字节随机密钥并设为 `0o600` 权限，若密钥文件损坏直接 Fail-Fast 拒绝静默覆写。
   - 全部查询接口仅返回 `maskApiKey` 脱敏掩码；`pino` 日志器内置 `LOGGER_REDACT_PATHS` 自动将 `apiKey`、`accessToken`、`secretKey`、`localHandshakeToken`、`Authorization` 等字段替换为 `[REDACTED]`；桌面端「一键导出脱敏诊断包」绝不包含明文密钥或用户私有剧本与素材。
3. **目录穿越与符号链接防护（`apps/server/src/security/path-guard.ts`）**
   - 本地媒体、技能覆盖与存储读写统一经 `resolveSafePath` 校验：拒绝空字节、宿主机绝对路径与 `../` 词法越权，并基于 `lstat` + `realpath` 向上回溯祖先节点，阻断符号链接与悬空软链逃逸受控数据目录。
4. **非回环强制鉴权与常量时间校验（`apps/server/src/config/env.ts` & `auth-middleware.ts`）**
   - 服务端默认仅监听 `127.0.0.1`。当 `CUTDESK_HOST` 指向非回环地址且未配置 `CUTDESK_ACCESS_TOKEN` 时，启动阶段立即 Fail-Fast 报错退出。
   - 只要配置了 `CUTDESK_ACCESS_TOKEN` 或桌面端一次性 `localHandshakeToken`，全部非健康检查接口均使用 `crypto.timingSafeEqual` 常量时间校验 `Authorization: Bearer` 令牌（仅对浏览器原生无法自定义 Header 的 `/api/v1/events` SSE 与只读 `GET /api/v1/media/*` 兼容 `?token=`）。
5. **双向 MCP 最小权限沙箱（`apps/server/src/mcp/sandbox-client.ts` & `mcp-stdio.ts`）**
   - 外部 Stdio MCP 子进程强制走 `SAFE_SYSTEM_ENV_KEYS` 环境变量白名单，**硬性拦截 `CUTDESK_SECRET_KEY`、`CUTDESK_ACCESS_TOKEN`、`CUTDESK_LOCAL_HANDSHAKE_TOKEN` 及全部 `CUTDESK_*(KEY|TOKEN|SECRET)` 宿主密钥透传**，并施加 30 秒执行超时与 24KB 输出截断。
   - 对外 `mcp-stdio.ts` 仅作为读取 `server.runtime.json` 转发本机 `/api/v1/mcp` 的薄代理桥，严禁直连本地 SQLite 数据库。
6. **AI 总导演 B 类高成本操作代码级硬闸门**
   - 涉及外部扣费或不可逆修改的 Agent 工具调用均受 `beforeToolCall` 与 `finishTurn` 代码级强制校验，缺少用户显式授权审批令牌一律拦截。

---

## 自托管安全部署建议

若你以 Web 服务模式在局域网或私有服务器部署 CutDesk，请务必遵循以下实践：

- **必须设置强随机 `CUTDESK_ACCESS_TOKEN`**（建议至少 32 字节随机十六进制字符串），并在外层配置 Nginx / Caddy HTTPS TLS 反向代理，切勿在公网明文暴露 HTTP 端口。
- **独立托管 `CUTDESK_SECRET_KEY`**：通过受控环境变量或密钥管理器注入主加密密钥，不要将 `.env` 或 `secret.key` 提交至任何代码仓库。
- **最小权限运行**：以普通非 `root` 系统用户运行服务进程，并将 `CUTDESK_DATA_DIR` 目录权限限定为运行用户可读可写。
- **审慎勾选「本地服务」开关**：仅在确需连接本机 Ollama / ComfyUI 时为对应渠道开启 `isLocalService`，切勿对不可信第三方中转站启用本地服务放行。

---

## 漏洞私密披露流程

如果你在 CutDesk 中发现任何安全漏洞（包括但不限于 SSRF 绕过、路径穿越、凭据泄露、鉴权缺陷或 MCP 沙箱逃逸），**请勿通过公开 GitHub Issue、PR 或社区讨论区披露细节**。

请通过以下私密渠道提交报告：

- **首选通道**：在 GitHub 仓库的 **Security → Advisories → Report a vulnerability** 页面提交私密安全通告（GitHub Private Vulnerability Reporting）。
- **备用联系**：如无法访问 Security Advisories，请发送邮件至项目维护团队安全邮箱（请以仓库 Releases / 主页公布的最新联系方式为准），邮件标题注明 `[CutDesk Security]`。

### 报告建议包含的信息

- 漏洞类型、受影响版本与模块路径（例如 `apps/server/src/security/...`）
- 最小可复现步骤（PoC 请求、配置或触发条件）
- 潜在影响评估与可能的修复建议（可选）

### 响应承诺（SLA）

- **48 小时内**：确认收到漏洞报告并建立私密沟通。
- **7 个自然日内**：完成漏洞复现、严重级别评估与修复时间表反馈。
- **修复发布**：在补丁合并并发布新版安装包后，同步发布安全通告（CVE / GHSA），并在征得同意后向报告者致谢。
