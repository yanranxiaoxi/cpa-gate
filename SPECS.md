# CPA Gate 规格说明

> 版本：v1.0（已实现）  
> 目标读者：本项目的实现者与运维者  
> 关联项目：`LibreTranslate-FrontPage`、`pingatlas`（共享框架、SSO 流程与页面风格）

---

## 1. 项目概述

CPA Gate 是一个面向 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) 的轻量级入口服务：

- 用户通过现有 SSO（OIDC，主要面向 Keycloak）登录。
- 登录成功后，服务为用户在 CLIProxyAPI 中创建一枚个人 API Key。
- 用户在页面上查看：
  - CLIProxyAPI 调用地址
  - API 密钥（支持轮换）
  - 当前可用的模型列表
- 服务不引入数据库。所有 Key 状态都存放在 CLIProxyAPI 的客户端认证 Key 列表中。
- 提供一个由环境变量 Key 鉴权的管理接口，用于扫描并清理已经失效的用户 Key。

### 1.1 设计原则

1. **无数据库**：CPA Gate 本身不持久化业务数据，重启不丢失用户 Key。
2. **Key 自描述**：Key 以用户 ID 开头，可从 Key 本身反查用户，无需映射表。
3. **最小暴露**：管理 Key、CLIProxyAPI 管理 Key、Keycloak 管理员凭据只存在于服务端环境变量中。
4. **与兄弟项目一致**：页面结构、主题、登录/登出弹窗、i18n、静态资源构建方式尽量直接复用。
5. **失败安全**：
   - 登录阶段无法确认用户资格时拒绝登录（fail closed）。
   - 清理阶段无法确认用户状态时保留 Key（fail safe）。

### 1.2 不在本期范围

- 用户额度、扣费和结算账单。外部计量插件提供的个人参考用量为可选只读功能，门户不自行记账。
- 按用户限制模型
- 管理后台页面
- 多租户 / 多 Keycloak Realm
- 数据库、Redis、消息队列
- 用户自助删除账号

---

## 2. 调研结论

### 2.1 CLIProxyAPI 管理 API

CLIProxyAPI 当前同时提供 v0 与 v8 管理 API。本项目使用稳定的 v0 客户端 Key 管理接口。

**鉴权**

管理接口使用 CLIProxyAPI 的 Management Key：

```http
Authorization: Bearer <CPA_MANAGEMENT_KEY>
```

或：

```http
X-Management-Key: <CPA_MANAGEMENT_KEY>
```

> 如果 CPA Gate 与 CLIProxyAPI 不在同一台主机（或不在同一个 loopback 网络），CLIProxyAPI 必须开启远程管理：
>
> ```yaml
> remote-management:
>   allow-remote: true
>   secret-key: <management-key>
> ```
>
> 否则远程请求会返回 `403 remote management disabled`。即使在本机，管理 Key 也必须配置。

**客户端 API Key 接口**

基址：`{CPA_MANAGEMENT_URL}/v0/management`

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api-keys` | 读取客户端 Key 列表，返回 `{"api-keys": ["key1", "key2"]}` |
| `PUT` | `/api-keys` | 整体替换 Key 列表（**会覆盖其他来源的 Key，本项目禁用**） |
| `PATCH` | `/api-keys` | 按 `{ "old": "...", "new": "..." }` 替换；`old` 不存在时追加 `new` |
| `DELETE` | `/api-keys?value=<urlencoded-key>` | 按值删除；也支持 `?index=<n>` |

**关键结论**

- 可以实现无数据库的 Key 管理：Key 列表本身就是唯一数据源。
- 使用 `PATCH` 而不是 `PUT`，避免覆盖用户通过其它方式添加的 Key。
- **幂等新增**技巧：发送 `{"old": "<new-key>", "new": "<new-key>"}`。
  - Key 已存在：替换为自身，无副作用。
  - Key 不存在：追加。
- `DELETE ?value=` 天然幂等，适合轮换和清理。
- 管理 API 保存配置后会异步触发 CLIProxyAPI 重新加载。刚创建的 Key 可能存在极短的生效延迟，模型查询应做一次短重试。

**模型列表**

CLIProxyAPI 的 `/v1/models` 需要客户端 API Key：

```http
GET {CPA_MANAGEMENT_URL}/v1/models
Authorization: Bearer <user-api-key>
```

这里用管理地址而不是展示用的 `CPA_API_BASE_URL`：后者可能是只能从外部解析的域名，服务端自身未必可达（理由见 7.4）。

返回 OpenAI 兼容结构：

```json
{
  "object": "list",
  "data": [
    { "id": "gpt-5", "object": "model" },
    { "id": "claude-sonnet-4", "object": "model" }
  ]
}
```

> 不使用管理 Key 查询模型，因为 `/v1/models` 走的是客户端 Key 鉴权；用用户自己的 Key 查询还能保证展示的是该 Key 当前实际可用的模型。

### 2.2 Keycloak 用户与用户组查询

**结论：可以。** Keycloak Admin REST API 支持按用户 ID 查询用户是否存在，以及查询用户所属用户组，不需要本地数据库。

推荐使用独立的服务账号（Service Account）调用 Admin API。

**获取管理员 Token**

```http
POST {KEYCLOAK_ADMIN_BASE_URL}/realms/{realm}/protocol/openid-connect/token
Content-Type: application/x-www-form-urlencoded

grant_type=client_credentials
&client_id={KEYCLOAK_ADMIN_CLIENT_ID}
&client_secret={KEYCLOAK_ADMIN_CLIENT_SECRET}
```

**查询用户是否存在 / 是否启用**

```http
GET {KEYCLOAK_ADMIN_BASE_URL}/admin/realms/{realm}/users/{userId}
Authorization: Bearer <admin-access-token>
```

- `200`：用户存在，响应中的 `enabled` 表示是否启用。
- `404`：用户已删除。

**查询用户所属组**

```http
GET {KEYCLOAK_ADMIN_BASE_URL}/admin/realms/{realm}/users/{userId}/groups?briefRepresentation=false&first=0&max=500
Authorization: Bearer <admin-access-token>
```

返回 `GroupRepresentation[]`，每项至少包含：

```json
{
  "id": "...",
  "name": "ai",
  "path": "/staff/ai"
}
```

**服务账号需要的 Realm Management 角色**

在 Keycloak 中给该 Client 的 Service Account 分配：

- `view-users`
- `query-groups`

这两个角色足以读取用户资料（含 `enabled` / `username` / `email`）与用户所属组。不要授予 `realm-admin`。

**重要注意事项**

1. **用户 ID 必须使用 Keycloak 的真实用户 ID。**
   - 默认取 ID Token / UserInfo 的 `sub`。
   - Keycloak 默认 Subject Type 为 `public`，此时 `sub` 就是用户 UUID。
   - 如果 Client 配置了 `pairwise` Subject Type，`sub` 是成对匿名标识，**不能**用于 Admin API 查询。此时必须把 Client 改为 `public`，或额外通过用户名解析真实用户 ID 后再写入 Key。
   - 规格默认：`OIDC_USER_ID_CLAIM=sub`，并要求 Keycloak Client 使用 public subject type。

2. **用户组接口返回的是直接成员关系。**
   - 用户直接属于 `/staff/ai/llm` 时，接口返回该组，不一定返回父组 `/staff/ai`。
   - 本项目通过 `path` 向上拆分祖先路径来判断父组配置是否命中：
     - 用户组：`/staff/ai/llm`
     - 候选：`/staff/ai/llm`、`/staff/ai`、`/staff`
     - 配置 `ALLOWED_GROUPS=/staff/ai` 时命中。
   - 反向不成立：配置子组 `/staff/ai/llm` 不会让只属于父组 `/staff/ai` 的用户通过。

3. **分组结果需要分页。** 使用 `first` / `max` 循环拉取，直到返回数量小于 `max`；同时设置上限（例如 2000 个组）防止异常数据拖垮服务。

4. **禁用用户按不合格处理。** `enabled === false` 时拒绝登录，并在清理时移除其 Key。

5. **具体用户名单。** `GET /users/{id}` 的响应同时包含 `username` 与 `email`，因此清理时仅凭 Key 前缀里的 UUID 也能匹配按用户名/邮箱配置的白名单，不需要额外接口。

6. **如何获得用户 UUID。** Keycloak 控制台的用户详情页地址栏里就是 UUID；本服务在登录被拒时也会在页面上直接显示当前用户自己的 UUID（不写入 URL，见 6.1）。

---

## 3. 总体架构

```mermaid
flowchart LR
    U[用户浏览器] -->|OIDC 登录| G[CPA Gate]
    G -->|授权码兑换 / UserInfo| K[Keycloak]
    G -->|Admin API: 用户/用户组| K
    G -->|管理 API: 读写 api-keys| C[CLIProxyAPI]
    G -->|/v1/models| C
    U -->|使用密钥调用| C
    G -->|按 PRUNE_INTERVAL 扫描| K
```

### 3.1 运行形态

- 单个 Node.js 进程，使用项目自带 Venation 框架。
- 无数据库、无持久化卷（日志除外）。
- 会话使用 HMAC-SHA256 签名的无状态 JWT，存放在 HttpOnly Cookie 中。
- 用户 Key 的唯一事实来源是 CLIProxyAPI 的 `api-keys` 列表。
- 允许部署多个副本，但轮换/清理操作需要依赖 CLIProxyAPI 的原子接口；进程内互斥只能防止单副本并发。

---

## 4. 环境变量

### 4.1 服务

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `ENV_PRODUCT` | 否 | `development` | `production` / `true` / `1` 时启用 Secure Cookie |
| `SERVER_HOST` | 否 | `0.0.0.0` | 监听地址 |
| `SERVER_PORT` | 否 | `3001` | 监听端口 |
| `SERVER_NAME` | 否 | `cpa-gate` | 服务名 |
| `PROJECT_NAME` | 否 | `cpa-gate` | 项目名 |
| `LOG_LEVEL` | 否 | `info` | winston 日志级别 |
| `STATIC_DIR` | 否 | 自动解析 | 前端静态资源目录 |
| `SITE_TITLE_ZH_HANS` / `SITE_TITLE_EN` | 否 | 语言包 `appName` | 对应语言的浏览器标题、顶栏品牌名、页面主标题 |
| `SITE_SUBTITLE_ZH_HANS` / `SITE_SUBTITLE_EN` | 否 | 语言包 `brandSub` | 对应语言的顶栏品牌副标题 |
| `SITE_DESCRIPTION_ZH_HANS` / `SITE_DESCRIPTION_EN` | 否 | 语言包 `tagline` | 对应语言的页面副标题与 meta description |

### 4.2 CLIProxyAPI

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `CPA_MANAGEMENT_URL` | 是 | — | 管理 API 基址，例如 `http://cliproxyapi:8317`。只写 origin + 可选 base path，不含 `/v0/management` |
| `CPA_MANAGEMENT_KEY` | 是 | — | CLIProxyAPI Management Key |
| `CPA_API_BASE_URL` | 否 | `CPA_MANAGEMENT_URL` | 前端展示的调用基址，页面展示 `${CPA_API_BASE_URL}/v1`。**不用于**模型查询：`/v1/models` 始终走 `CPA_MANAGEMENT_URL`（见 7.4） |
| `CPA_TIMEOUT_MS` | 否 | `10000` | 调用 CLIProxyAPI 的超时 |
| `MODELS_CACHE_TTL` | 否 | `60` | 模型列表缓存秒数，`0` 表示不缓存 |

示例：

```env
# 管理地址是内网地址
CPA_MANAGEMENT_URL=http://cliproxyapi:8317
CPA_MANAGEMENT_KEY=change-me

# 用户实际调用的公网地址；不配置则与管理地址一致
CPA_API_BASE_URL=https://cpa.example.com
```

### 4.3 OIDC 登录

与兄弟项目保持一致：

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `OIDC_ISSUER` | 是 | — | 例如 `https://sso.example.com/realms/main` |
| `OIDC_CLIENT_ID` | 是 | — | OIDC Client ID |
| `OIDC_CLIENT_SECRET` | 是 | — | OIDC Client Secret |
| `OIDC_REDIRECT_URI` | 是 | — | 例如 `https://cpa-gate.example.com/api/auth/callback` |
| `OIDC_SCOPE` | 否 | `openid profile email` | 请求 scope |
| `OIDC_USERNAME_CLAIM` | 否 | `preferred_username` | 页面显示的用户名 |
| `OIDC_USER_ID_CLAIM` | 否 | `sub` | 写入 Key 的用户 ID，必须是 Keycloak 真实用户 UUID |
| `OIDC_PROVIDER_NAME` | 否 | 空 | 登录按钮上的 SSO 名称 |
| `OIDC_ACCOUNT_URL` | 否 | 空 | 用户中心地址，仅接受 http/https |
| `OIDC_POST_LOGOUT_REDIRECT_URI` | 否 | 自动取 `OIDC_REDIRECT_URI` 的站点根 | RP-initiated logout 回跳地址 |
| `OIDC_ALLOW_INSECURE` | 否 | `false` | 仅本地开发/测试：允许 `http://` issuer |

### 4.4 Keycloak Admin API

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `ALLOWED_GROUPS` | 否 | — | 允许的用户组，逗号分隔或 JSON 数组；支持组名（`ai`）或完整路径（`/staff/ai`） |
| `ALLOWED_USERS` | 否 | — | 允许的具体用户，逗号分隔或 JSON 数组；裸值匹配 UUID/用户名/邮箱，可用 `uuid:`、`username:`、`email:` 限定字段 |
| `KEYCLOAK_ADMIN_BASE_URL` | 否 | 从 `OIDC_ISSUER` 取 origin | 例如 `https://sso.example.com` |
| `KEYCLOAK_REALM` | 否 | 从 `OIDC_ISSUER` 路径解析 | 例如 `main` |
| `KEYCLOAK_ADMIN_CLIENT_ID` | 是 | — | 用于 client_credentials 的 Client ID |
| `KEYCLOAK_ADMIN_CLIENT_SECRET` | 是 | — | 对应 Client Secret |
| `KEYCLOAK_ADMIN_TIMEOUT_MS` | 否 | `10000` | Admin API 超时 |

`ALLOWED_GROUPS` 与 `ALLOWED_USERS` 都支持两种写法：

- 逗号分隔（自动 trim、忽略空项）：`/staff/ai,devops`
- JSON 数组（值本身含逗号时使用）：`["/staff/ai","devops"]`

```env
ALLOWED_GROUPS=/staff/ai,devops
# 或
ALLOWED_GROUPS=["/staff/ai","devops"]

# 具体用户：UUID、用户名、邮箱；与组取并集
ALLOWED_USERS=0f8fad5b-d9cb-469f-a165-70867728950e,email:contractor@example.com,username:guest-dev
```

**匹配规则**

- 组与用户取**并集**：命中任意一项即合格。
- 用户条目大小写不敏感；裸值同时匹配 UUID、用户名、邮箱。
- `uuid:` / `username:` / `email:` 前缀把匹配限定到单一字段，适合避免“邮箱恰好等于某人的用户名”这类歧义。
- 允许列表为空时，无法发放任何 Key。

启动时校验：如果 OIDC 已启用但 Keycloak Admin 配置不完整，或两个名单都为空，直接抛错退出，避免出现“能登录但永远拿不到 Key”的隐性故障。

### 4.5 自动清理

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `PRUNE_INTERVAL` | 否 | `1800` | 自动清理间隔（秒）；`0` 表示关闭，关闭后失去资格的用户的 Key 不会被撤销 |

### 4.6 会话

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `SESSION_SECRET` | 是 | — | 至少 32 字节随机值；启动时强制校验，缺失或不足直接抛错退出 |
| `SESSION_COOKIE_NAME` | 否 | `cpa_session` | 会话 Cookie 名 |
| `SESSION_TTL` | 否 | `604800` | 有效期（秒） |

### 4.7 KeyCordon 隐私保护（可选）

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `KEYCORDON_ENABLED` | 否 | `false` | `true` 时 `/api/portal` 下发 `keycordon` 字段，页面渲染开关 |
| `KEYCORDON_URL` | 启用时必填 | — | KeyCordon 的外部暴露地址；仅用于展示，服务端不连接它 |
| `KEYCORDON_DEFAULT_ON` | 否 | `false` | `false` / `true`：开关首次默认状态，用户切换后以 `localStorage` 为准；`force`：恒为开，开关只读，忽略 `localStorage`。只接受 `''`/`0`/`false`/`1`/`true`/`force`，其余值启动报错 |

启动期校验：

- `KEYCORDON_ENABLED` 为假时其余字段忽略，`url` 允许为空（基础镜像行为完全不变）。
- 为真且 `KEYCORDON_URL` 为空 → 抛错退出。
- `KEYCORDON_DEFAULT_ON` 只接受 `''` / `0` / `false` / `1` / `true` / `force`，其余值（含 `Force`、`FORCE`、`yes`）一律抛错。三态变量不做大小写或同义词归一化：`force` 拼错若静默退化成「用户可自行关闭」，会让强制策略静默失效。
- `KEYCORDON_DEFAULT_ON=force` 时额外要求 `KEYCORDON_MASTER_KEY`，并且 `CPA_API_BASE_URL` 被忽略（不再展示直连地址）。此时 `enabled` 仍需为真；集成关闭时 `force` 不产生任何副作用。
  - 此时 `/api/portal` **不下发** `callUrl` / `endpoints`，直连地址既不展示也不出现在 DOM 里。
- `force` **只影响页面展示**：cpa-gate 不代理请求，用户已持有的直连地址仍然可用。要真正做到「所有流量经过 KeyCordon」，需在 KeyCordon 之前的反向代理上停止暴露直连入口，或在 CLIProxyAPI 侧限制来源。
- `KEYCORDON_URL` 必须能被 `new URL()` 解析且协议为 `http:` / `https:`，否则抛错。
- 末尾斜杠会被去掉，避免下发 `https://kc.example.com//v1`。
- 回环地址（`localhost` / `127.0.0.1` / `::1`）只告警不阻止启动：客户端访问不到服务端视角的回环地址，但容器编排里可能出现自引用域名。

`-keycordon` 镜像额外读取：

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `KEYCORDON_UPSTREAM` | 否 | `$CPA_MANAGEMENT_URL` | 打包进来的 keycordon 的上游地址 |
| `KEYCORDON_MASTER_KEY` | 是 | — | hex 或 base64 的至少 32 字节；缺失时容器拒绝启动 |

`KEYCORDON_URL`（外部，给浏览器）与 `KEYCORDON_UPSTREAM`（容器内，给 keycordon）是两个不同的东西，不可混用。

---

## 5. 用户身份与 Key 设计

### 5.1 用户身份

- 登录使用 OIDC 授权码流 + S256 PKCE，复用兄弟项目的 `openid-client` 实现。
- 会话中保存：
  - `sub`：Keycloak 用户 ID（同时作为 Key 前缀）
  - `username`：页面显示名
- 不在会话中保存用户组：组关系可能随时变化，每次登录与清理时实时查询 Keycloak。

### 5.2 Key 格式

```text
<userId>.<random>
```

例如：

```text
0f8fad5b-d9cb-469f-a165-70867728950e.31icr8oXlTYOglN73ZI8YSaKZCl98MuH6WcJ8tz587I
```

规则：

- `userId`：来自 `OIDC_USER_ID_CLAIM`，默认 `sub`。
- 分隔符：英文句点 `.`。
- `random`：32 字节随机数，base64url 编码（43 个字符，字符集 `A-Z a-z 0-9 - _`）。
- `userId` 必须匹配 `^[A-Za-z0-9_-]{1,128}$`，且不能包含 `.`。
  - 不满足时拒绝登录并记录错误，避免 Key 无法解析。
- 由本服务创建的 Key 必须匹配：

```regex
^([A-Za-z0-9_-]{1,128})\.([A-Za-z0-9_-]{43})$
```

#### 自定义密钥

用户还可以创建多枚自定义密钥，格式为：

```text
<userId>.<name>.<random>
```

- `name`：用户在页面上输入，规则为「大小写字母、数字、中划线，字母开头，不以中划线结尾，1–32 字符」，
  校验规则定义在 `src/shared/key-rules.ts`，前后端共用同一份。
- 名称直接编码在密钥串里，列出密钥时从中解析即可，**不需要任何本地存储**——
  这是保持「无数据库」的前提。同一用户不允许重名，否则无法按名称定位。
- 末尾的 `<random>` 与主密钥一致（32 字节 base64url，43 字符）。

解析规则（`parseManagedKey`）：按 `.` 分段，只接受 2 段（主密钥）或 3 段（自定义密钥）；
末段必须匹配 43 位随机串，中间段必须满足名称规则。任一不满足即视为“非本服务管理”，
清理过程绝不能删除。

主密钥与自定义密钥的边界：

- `findUserKey` / `rotateUserKey` **只处理无名称的密钥**：轮换主密钥不应影响用户自建的那几枚。
- 清理（`pruneKeys`）按 `userId` 处理全部受管密钥，两类一并撤下——资格失效就该全部收回。
- 自定义密钥**不设数量上限**。为避免「列全部再筛选」随存量线性变慢，按名称定位的操作（判重、轮换、删除）走 `findCustomKey()`，只做一次全表扫描并比对名称，不构造中间数组。

### 5.3 为什么可以无数据库

- 给定用户 ID，查找 Key：扫描 CLIProxyAPI Key 列表，取 `startsWith("<userId>.")` 的项。
- 给定 Key，反查用户：取第一个 `.` 之前的部分。
- 轮换：新增新 Key，删除同前缀旧 Key。
- 清理：遍历 Key 列表，按第一个 `.` 之前的前缀分组，再对每个用户 ID 查询 **一次** Keycloak。
- 前缀筛选（`keyOwner()`）与完整解析（`parseManagedKey()`）是两件事：前者只切第一个点，用来把候选缩小到某个用户名下；后者才校验后半段格式。分组的 Keycloak 开销只与**用户数**有关，与某个用户持有多少枚密钥无关。

---

## 6. 功能流程

### 6.1 登录与首次发 Key

```mermaid
sequenceDiagram
    participant U as 用户
    participant G as CPA Gate
    participant K as Keycloak
    participant C as CLIProxyAPI

    U->>G: GET /api/auth/login
    G->>K: 302 授权页（state + PKCE）
    K-->>U: 登录
    U->>G: GET /api/auth/callback?code=...&state=...
    G->>K: 兑换 Token + UserInfo
    K-->>G: sub / preferred_username
    G->>K: GET /admin/realms/{realm}/users/{sub}
    alt 用户不存在或已禁用
        G-->>U: 302 /?login=forbidden（附 5 分钟签名 Cookie）
    else 用户存在
        alt 命中 ALLOWED_USERS（UUID/用户名/邮箱）
            Note over G: 跳过组查询，直接合格
        else 未命中用户名单
            G->>K: GET /users/{sub}/groups
        end
        alt 组与用户名单均未命中
            G-->>U: 302 /?login=forbidden（附 5 分钟签名 Cookie）
        else 资格通过
            G->>C: GET /v0/management/api-keys
            alt 已有该用户 Key
                C-->>G: 列表
            else 没有 Key
                G->>C: PATCH /api-keys {old:new, new:new}
                C-->>G: ok
            end
            G-->>U: Set-Cookie 会话，302 /
        end
    end
```

**规则**

1. 只有通过 Keycloak 用户状态校验，且命中 `ALLOWED_GROUPS` 或 `ALLOWED_USERS` 之一的用户才会建立会话。
2. Key 创建失败不应阻止登录：会话仍然建立，页面展示错误并允许重试。
3. Key 创建必须幂等，回调重复执行不会产生多枚 Key。
4. 登录失败标记：
   - `?login=failed`：OIDC 流程失败
   - `?login=forbidden`：用户不存在、已禁用，或组与用户名单均未命中
   - `?login=unavailable`：Keycloak 管理员接口不可用，无法完成校验
5. 被拒时如果已经拿到用户身份，服务端额外写入 `cpa_login_denied` 签名 Cookie（5 分钟、HttpOnly），内容为 `userId` / `username` / `reason`。`GET /api/auth/status` 只在未登录时读取它并在响应的 `denied` 字段返回；Cookie 保留到过期，期间刷新页面仍可看到，重新发起登录或登录成功时清除。
6. 前端优先用 `denied` 渲染“登录未获授权”卡片：说明原因、展示**用户自己的 UUID** 并提供复制按钮与重新登录按钮。UUID 不写入 URL，避免进入历史记录或 Referer。
7. 没有 `denied`（例如 Cookie 丢失、流程早期失败）时，退回按 `?login=` 标记弹 Toast，然后清理 URL 查询参数。

### 6.2 页面初始化

1. `public/index.html` 的 `<head>` 内联同步脚本：读取 `cpa-theme`（无有效值时按 `prefers-color-scheme`）设置 `<html data-theme>`，并同步 `<meta name="color-scheme">`；在样式表之前执行，避免首屏闪白，也让 Dark Reader 等扩展在注入时读出原生暗色。
2. 加载 i18n、主题、`GET /api/config`（仅站点文案）；`initTheme()` 先于 i18n 执行，不依赖语言包网络请求。
3. 加载 `GET /api/auth/status`，渲染右上角用户区。
4. 已登录时请求 `GET /api/portal`。
5. 服务端在 `/api/portal` 中查找当前用户的 Key：
   - 已存在：直接返回第一枚，不重复查询 Keycloak。
   - 不存在：**先重新校验 Keycloak 资格**，合格才创建；不合格返回 `eligible:false`，不创建；Keycloak 不可用返回 `tokenError`，不创建。
   - 该规则确保“已被清理的用户”不能靠刷新页面重新拿到 Key。
6. 服务端查询模型列表并返回。

### 6.3 密钥轮换

```http
POST /api/token/rotate
Cookie: cpa_session=...
```

流程：

1. 校验会话。
2. 重新查询 Keycloak 资格；不合格返回 `403 not_eligible`，不生成新 Key。
3. 生成新 Key：`<userId>.<new-random>`。
4. 调用 `PATCH /v0/management/api-keys`，请求体 `{ "old": "<new-key>", "new": "<new-key>" }`，确保新 Key 存在。
5. 重新读取 Key 列表，删除所有同 `userId.` 前缀且不等于新 Key 的 Key。
6. 返回新 Key。

**顺序要求：先加新、后删旧。** 如果第 3 步失败，不得删除旧 Key。  
如果第 4 步部分失败，返回错误但新 Key 已可用；运维可再次执行清理或轮换。

### 6.4 自动清理

服务进程内启动一个定时任务，按 `PRUNE_INTERVAL`（默认 1800 秒）执行 `pruneKeys()`。没有外部 cron，也没有对外暴露的清理接口。

- 首次执行延迟约 45–60 秒（含随机抖动），让服务完成启动并与其它副本错开。
- 用递归 `setTimeout` 而非 `setInterval`：一轮耗时超过间隔时不会堆积任务。

流程：

1. 获取 CLIProxyAPI Key 列表。
2. 仅处理匹配第 5.2 节格式的 Key；其它 Key 原样保留。
3. 按 `userId` 去重，避免同一用户重复查询 Keycloak。
4. 对每个用户：
   - `GET /users/{userId}`：
     - `404` → 删除该用户所有受管 Key。
     - `enabled === false` → 删除。
   - 命中 `ALLOWED_USERS`（用 `GET /users/{id}` 返回的 `username` / `email` 匹配）→ 保留，不再查组。
   - 否则 `GET /users/{userId}/groups`：
     - 与 `ALLOWED_GROUPS` 无交集 → 删除（`not_allowed`）。
     - 有交集 → 保留。
   - 未配置任何组时跳过组查询，直接按 `not_allowed` 处理。
   - Keycloak 请求失败（超时、5xx、管理员 Token 获取失败、`401`/`403` 权限不足）→ **保留**，记录错误。
   - 只有 `GET /users/{id}` 明确返回 `404`，或用户组接口成功返回 `200` 且确实无交集时，才删除 Key。
   - `403` 绝不能解释为“用户不在组”，否则服务账号权限配置错误会导致批量误删。
5. 删除使用 `DELETE /v0/management/api-keys?value=<key>`。
6. 每轮输出一行摘要到日志；`errors` 非空时额外输出一行错误日志，供告警系统捕获（Keycloak 不可用会保留 Key，静默即等于撤销失效）。

**并发控制**

- 服务进程内使用互斥锁串行化 `ensure` / `rotate` / `prune`，防止同一进程内互相覆盖。
- 定时任务与用户操作冲突时等待当前任务完成；等待超过 30 秒放弃本轮（下一轮再试）。
- 多副本部署时锁只在单进程内生效：各副本按各自的间隔扫描，可能重复删除同一枚 Key。若要多副本，需在编排层只让一个副本承担清理，或接受重复删除产生的 `cpa_delete_failed` 噪音。

**响应示例**

```json
{
  "ok": true,
  "dryRun": false,
  "scannedKeys": 12,
  "managedKeys": 10,
  "unmanagedKeys": 2,
  "checkedUsers": 8,
  "validKeys": 7,
  "removedKeys": 3,
  "removed": [
    {
      "userId": "0f8fad5b-d9cb-469f-a165-70867728950e",
      "key": "0f8fad5b-...f0e.Kx3n…gH2iJ",
      "reason": "user_not_found"
    }
  ],
  "errors": [
    {
      "userId": "1a2b3c4d-...",
      "reason": "keycloak_unavailable"
    }
  ]
}
```

- `key` 字段必须在日志与统计摘要中脱敏（前 8 + 后 4）。
- 日志中同样不得出现完整 Key。

### 6.5 何时执行清理

- 清理是撤销“已离开用户组 / 已被删除用户”的 Key 的唯一手段，因此默认开启（`PRUNE_INTERVAL=1800`）。
- 撤销延迟上界即为一个 `PRUNE_INTERVAL`；调小可缩短窗口，代价是更高的 Keycloak Admin 请求量（每个受管用户 1–2 次）。
- 登录只保证“新登录用户合格”，不会自动踢掉已持有 Key 的旧用户。
- 会话过期前，被移出组的用户仍可能访问页面；`/api/portal` 本身不复核资格（避免每次页面加载都打 Keycloak），其 Key 会在下一轮清理时被删除。
- `/api/token/rotate` 每次都会实时复核资格，失去资格的用户无法轮换出新 Key。
- `PRUNE_INTERVAL=0` 关闭清理：此后撤销完全依赖人工，仅建议在排障时临时使用。

---

## 7. HTTP API 设计

### 7.1 公共接口

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/config` | 无 | 前端公共配置（仅站点文案） |
| `GET` | `/api/auth/status` | 无 | 登录状态 |
| `GET` | `/api/auth/login` | 无 | 302 跳转 IdP |
| `GET` | `/api/auth/callback` | 无 | OIDC 回调 |
| `GET` | `/api/auth/logout` | 无 | 退出；`?sso=1` 同时退出 IdP。仅接受同源请求（见 10.8） |

`GET /api/config` 响应：

```json
{
  "site": { "zh-Hans": {}, "en": {} }
}
```

`/api/config` **只下发站点文案**，不带任何调用地址：

- 它匿名可访问且允许缓存一小时，放地址进去等于把 `CPA_MANAGEMENT_URL` 的内网地址公开给任何能访问站点的人，还会在 CDN 上停留一小时。
- 前端从未读过这里的地址——调用地址一律走需登录的 `no-store` 接口 `/api/portal`。

`/api/config` **也不**下发 KeyCordon 字段：它带 `Cache-Control: public, max-age=3600`，把开关相关数据放进去会让配置变更延迟一小时才生效。KeyCordon 数据只出现在 `no-store` 的 `/api/portal` 里。

`GET /api/auth/status` 响应（与兄弟项目一致）：

```json
{
  "loggedIn": true,
  "authEnabled": true,
  "providerName": "SSO",
  "accountUrl": "https://sso.example.com/account",
  "user": { "username": "alice" }
}
```

未登录时 `user` 为 `null`。未配置的可选项省略。

登录被拒后的状态查询会额外返回（Cookie 保留 5 分钟，重新登录或登录成功时清除）：

```json
{
  "loggedIn": false,
  "authEnabled": true,
  "user": null,
  "denied": {
    "reason": "forbidden",
    "userId": "0f8fad5b-d9cb-469f-a165-70867728950e",
    "username": "alice"
  }
}
```

### 7.2 登录用户接口

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/portal` | 会话 | 页面数据：调用地址、API 密钥、自定义密钥、模型 |
| `POST` | `/api/token/rotate` | 会话 | 轮换主密钥 |
| `POST` | `/api/keys/custom` | 会话 | 创建自定义密钥（body: `{ "name": "..." }`） |
| `POST` | `/api/keys/custom/rotate` | 会话 | 轮换指定名称的自定义密钥 |
| `POST` | `/api/keys/custom/delete` | 会话 | 删除指定名称的自定义密钥 |

三个自定义密钥接口的共同约定：

- 均要求登录、同源（否则 `403 cross_site_request_blocked`）与 Keycloak 资格校验
  （`unavailable` 时 fail closed 返回 503）。
- 请求体为 JSON，上限 8 KiB（`utils/body.ts`）；非法 JSON 返回 `400 invalid_json`，
  非对象返回 `400 not_object`，超限返回 `400 too_large`。
- 名称非法返回 `400 invalid_name`；重名返回 `409 name_taken`；目标不存在返回
  `404 not_found`；互斥锁超时返回 `409 busy`。
- 轮换失败但新密钥已生效时返回 `502 rotate_incomplete` 并附上新密钥，
  与主密钥轮换的处理一致。

`/api/portal` 在 Key 已存在时不再查询 Keycloak；只有 Key 缺失时才重新校验资格并补发。因此被清理的用户刷新页面不会自动拿回 Key。

`GET /api/portal` 响应：

```json
{
  "eligible": true,
  "userId": "0f8fad5b-d9cb-469f-a165-70867728950e",
  "callUrl": "https://cpa.example.com/v1",
  "endpoints": {
    "openai": { "base": "https://cpa.example.com/v1", "full": "https://cpa.example.com/v1/chat/completions" },
    "anthropic": { "base": "https://cpa.example.com", "full": "https://cpa.example.com/v1/messages" },
    "gemini": { "base": "https://cpa.example.com/v1beta", "full": "https://cpa.example.com/v1beta/models/{model}:generateContent" }
  },
  "token": "0f8fad5b-d9cb-469f-a165-70867728950e.Kx3n...",
  "models": ["claude-sonnet-4", "gpt-5"],
  "modelsUnavailable": false,
  "customKeys": [
    { "name": "my-laptop", "key": "<userId>.my-laptop.<random>" }
  ]
}
```

`customKeys` 的名称由服务端从密钥串解析得到，不使用任何额外存储。

- `callUrl` 与 `endpoints.openai.base` 相同，保留它是为了兼容旧前端。
- **`KEYCORDON_DEFAULT_ON=force` 时 `callUrl` 与 `endpoints` 整个不下发**（不是空串、不是空对象）。页面此时只提供 `keycordon` 里的地址，前端对这两个字段一律判空后回退到 `keycordon`，也不会把直连地址写进 `data-*` 属性——否则界面上隐藏了，打开开发者工具仍能看到内网地址。
- `endpoints.*.base` 是客户端环境变量该填的值；`endpoints.*.full` 是完整接口路径，仅用于页面「完整 URL」开关。
- Anthropic 的 `base` 是站点根：Claude Code 自己追加 `/v1/messages`。
- Gemini 的 `base` 是 `/v1beta`：Gemini CLI 自己追加 `/v1beta/models/...`。

启用 KeyCordon 时额外下发（未启用时**整个字段省略**，不是 `null`）：

```json
{
  "keycordon": {
    "callUrl": "https://kc.example.com/v1",
    "endpoints": {
      "openai": { "base": "https://kc.example.com/v1", "full": "https://kc.example.com/v1/chat/completions" },
      "anthropic": { "base": "https://kc.example.com", "full": "https://kc.example.com/v1/messages" },
      "gemini": { "base": "https://kc.example.com/v1beta", "full": "https://kc.example.com/v1beta/models/{model}:generateContent" }
    },
    "defaultOn": false
  }
}
```

`defaultOn` 取值为 `false` / `true` / `"force"`。`"force"` 表示页面只展示 KeyCordon 地址、开关只读且忽略 `localStorage`；它只影响展示，不构成流量强制。

`keycordon.endpoints` 由同一个 `endpoints(base)` 函数以 `KEYCORDON_URL` 为根推导，路径规则与直连地址完全一致，不重复实现。

失败场景：

- 无会话：`401 {"error":"unauthorized"}`
- Key 创建失败：`200`，`token` 为 `null`，附带 `tokenError`：

```json
{
  "eligible": false,
  "userId": "0f8fad5b-d9cb-469f-a165-70867728950e",
  "callUrl": "https://cpa.example.com/v1",
  "token": null,
  "models": [],
  "modelsUnavailable": true
}
```

`eligible:false` 表示用户已不在允许的用户组/用户名单、已禁用或已删除。前端显示“账号已失去访问资格”，同时展示该用户自己的 `userId`（带复制按钮，便于申请加入白名单），并引导用户退出；不得提供“重新获取密钥”按钮。

Key 创建失败但用户资格正常时：

```json
{
  "eligible": true,
  "callUrl": "https://cpa.example.com/v1",
  "token": null,
  "tokenError": "cpa_unavailable",
  "models": [],
  "modelsUnavailable": true
}
```

`POST /api/token/rotate` 响应：

```json
{ "token": "0f8fad5b-d9cb-469f-a165-70867728950e.NewRandom..." }
```

失败场景：

- 无会话：`401`
- 用户资格不再满足：`403 {"error":"not_eligible"}`
- CLIProxyAPI 不可用：`502 {"error":"cpa_unavailable"}`
- 删除旧 Key 失败：`502 {"error":"rotate_incomplete","token":"<new-token>"}`

> 轮换接口必须在响应头设置 `Cache-Control: no-store`。

### 7.3 自动清理（无对外接口）

撤销由进程内定时任务完成，**不暴露任何管理端点**：既没有需要保护的管理密钥，也没有可被公网探测的清理接口。

- 间隔由 `PRUNE_INTERVAL` 控制（默认 1800 秒，`0` 关闭）。
- 每轮输出一行摘要日志；`errors` 非空时额外输出一行错误日志，供告警系统捕获。

### 7.4 模型列表

- 服务端调用 `GET {CPA_MANAGEMENT_URL}/v1/models`，使用当前用户的 API 密钥。
  - 使用管理地址而不是展示地址：`CPA_API_BASE_URL` 可能是需要外部 DNS/回环 NAT 才能访问的公网域名，从服务端自身访问未必可达；管理地址一定是服务端可达的内网地址。
- 请求超时使用 `CPA_TIMEOUT_MS`。
- 兼容 OpenAI 风格 `data[].id`；若出现 `models[].name` 也做归一化。
- 去重、排序后返回。
- 全局内存缓存 `MODELS_CACHE_TTL` 秒。
- 失败不缓存（或只缓存极短时间），返回空数组并置 `modelsUnavailable: true`。
- 刚创建/轮换 Key 后，若上游返回 `401`，最多重试 3 次，间隔 300ms，等待 CLIProxyAPI 配置热加载。

---

## 8. 前端设计

### 8.1 复用策略

本项目应与 `LibreTranslate-FrontPage`、`pingatlas` 保持高度一致。以下文件几乎可以直接复制，只替换项目标识：

| 文件 | 处理 |
| --- | --- |
| `public/css/style.css` | 复制主题变量、基础、topbar、按钮、modal、toast、footer、响应式部分；删除翻译/测量业务样式 |
| `src/frontend/ui.ts` | 直接复制 |
| `src/frontend/theme.ts` | 直接复制，localStorage key 改为 `cpa-theme` |
| `src/frontend/i18n.ts` | 直接复制，localStorage key 改为 `cpa-lang` |
| `src/frontend/scroll-chrome.ts` | 直接复制 |
| `src/frontend/auth.ts` | 直接复制登录/登出弹窗逻辑，API 路径不变 |
| `src/utils/session.ts` | 直接复制 |
| `src/utils/cookie.ts` / `respond.ts` / `mime.ts` / `request.ts` | 直接复制 |
| `src/utils/security-headers.ts` | 直接复制；`connect-src` 的额外上游源按项目传入（本服务无直连，传空） |
| `src/utils/csrf.ts` | 直接复制；用于拒绝跨站登出请求 |
| `src/service/oidc.ts` | 直接复制 |
| `src/middleware/session.middleware.ts` | 直接复制 |
| `src/middleware/trace.middleware.ts` | 直接复制，并在此调用 `applySecurityHeaders` |
| `src/controller/frontend.controller.ts` | 直接复制 |
| `config/esbuild.*.ts` / `config/gen-icons.ts` | 复制并按项目名调整 |
| `public/manifest.webmanifest` / `sw.js` / 图标 | 复制并按项目名调整 |

**不要复用**：翻译、Globalping、额度条、探针、结果面板等业务模块。

### 8.2 页面结构

```text
┌──────────────────────────────────────────────────────────┐
│ [Logo] CPA Gate  CLIProxyAPI      [语言] [主题] [用户/登录] │
├──────────────────────────────────────────────────────────┤
│                                                          │
│  ┌────────────────────────────────────────────────────┐  │
│  │ 调用地址                       OPENAI_BASE_URL      │  │
│  │ https://cpa.example.com/v1          [复制]          │  │
│  │   其它兼容地址                                      │  │
│  │   Anthropic 兼容 ANTHROPIC_BASE_URL  [url] [复制]   │  │
│  │   Gemini 兼容 GOOGLE_GEMINI_BASE_URL [url] [复制]   │  │
│  ├────────────────────────────────────────────────────┤  │
│  │ API 密钥                                            │  │
│  │ 0f8fad5b-....Kx3n...                 [复制] [轮换]  │  │
│  ├────────────────────────────────────────────────────┤  │
│  │ 快速配置                                            │  │
│  │ [Cherry Studio] [Chatbox] [OpenCat]                │  │
│  ├────────────────────────────────────────────────────┤  │
│  │ 可用模型                                            │  │
│  │ [gpt-5] [claude-sonnet-4] [gemini-2.5-pro]         │  │
│  └────────────────────────────────────────────────────┘  │
│                                                          │
├──────────────────────────────────────────────────────────┤
│ CPA Gate · CLIProxyAPI                                   │
└──────────────────────────────────────────────────────────┘
```

- 未登录：同一位置显示一张简洁的登录卡片和登录按钮。
- 已登录：默认仅显示上述内容。仅在已配置服务凭据且（显式指定 `METERING_URL` 或检测到生效的 `metering` 插件）时增加个人用量卡片，`GET /api/usage` 只按已验证会话的 `sub` 查询本人全部或单个密钥。计量服务异常不应阻塞登录或密钥操作。
- 「API 密钥」的明文默认处于**模糊态**（`.secret-text` 上的 `filter: blur(5px)`），悬停、键盘聚焦（`focus-visible`）或点击后清晰显示：
  - 模糊作用在文字本身，而不是盖一层遮罩——遮罩即使半透明，密排的等宽字符也会糊成一块均匀色块，看起来像空白条；模糊文字能保留字形轮廓，一眼看出「这里有内容但被遮住了」。
  - 触屏没有 hover，用点击切换 `.is-revealed`；键盘用 Enter / 空格。
  - 模糊期间 `user-select: none`，避免用全选提取明文；`.secret-value` 本身保留 `tabindex="0"`，键盘可达。
  - 复制按钮读的是原始字符串，与是否可见无关，因此遮挡不影响任何功能。
  - `prefers-reduced-motion` 下取消过渡，直接切换。
- 「API 密钥」区块下方是「自定义 API 密钥」区块：
  - 列表里**只显示密钥末 8 位**（`…` + 尾号），完整值在创建/轮换后的弹窗里完整展示一次，但**并非只能看到这一次**：`/api/portal` 下发的 `customKeys[].key` 就是完整密钥，列表里每行的「复制」按钮复制的正是它。名称不截断（它是最主要的识别手段），密钥不再占一整行。
  - 每行是「名称 + 密钥尾号 + 三个操作按钮」，名称与尾号都用等宽字体；
  - 复制 / 轮换 / 删除靠右对齐，窄屏时整组换到下一行并靠左（与名称左边缘对齐）；
  - 轮换与删除都要二次确认：两者都会让已配置的客户端立即失效；
  - 「创建自定义 API 密钥」按钮位于区块标题右侧（与折叠按钮同排），点击弹出两步弹窗：先填名称，创建成功后在同一弹窗内展示完整密钥；
  - 弹窗顶部的提示语说明「关闭后仍可在列表中点复制」，**不得写成「唯一一次展示、请立即保存」**——列表的复制按钮本来就能随时取到完整值；
  - 轮换同样会弹出该窗口展示新密钥：旧值已失效，用户此刻正需要它。两处标题分别为「已创建 {name}」与「已轮换 {name}」；
  - 所有行整体包在一个带边框的框里（`.custom-keys-body`），折叠时整个框隐藏，但标题右侧的创建按钮始终可见；
  - 区块可折叠，折叠状态存 `localStorage`（键 `cpa-custom-keys-collapsed`），默认展开；
  - 前端用 `src/shared/key-rules.ts` 的同一份正则做即时校验，服务端仍会复核。
- 「调用地址」区块右上角提供 **完整 URL** 开关：关闭（默认）显示客户端环境变量该填的基址，打开显示可直接调用的完整接口路径；状态保存在 `localStorage`（键 `cpa-full-url`），并作用于该区块内的所有地址。复制按钮复制当前显示的内容。
- 启用 KeyCordon 时，**完整 URL** 左侧再多一个 **KeyCordon 隐私保护** 开关（`localStorage` 键 `cpa-keycordon`）：
  - 四态：`true` / `false` / 未选择 / 服务端强制（`defaultOn === 'force'`）。未选择时采用服务端下发的 `defaultOn`；一旦用户切换过就以 `localStorage` 为准，环境变量只作首次默认值。强制态下开关渲染为只读（`disabled` + `.switch-locked`），忽略 `localStorage`，地址恒为 KeyCordon。
  - 打开时三条调用地址与「快速配置」的 Deep Link 全部切换到 KeyCordon 地址；关闭时回到直连地址。
  - 两个开关正交：地址元素同时保存「直连 / KeyCordon」×「基址 / 完整路径」四种组合（`data-base` / `data-full` / `data-kc-base` / `data-kc-full`），切换时只改文本、不重建 DOM。
  - `force` 下服务端不下发直连地址，此时 `data-base` / `data-full` **这个属性本身不写**（不是写空串），`resolveUrlText()` 在缺少直连数据时回退到 `data-kc-*`。界面隐藏 + DOM 里也没有，才算真的不展示。
  - 两个开关在 ≤720px 时整组换到独立一行。
  - 未启用集成时该开关不渲染，页面与未集成时完全一致。
- 「快速配置」区块位于 API 密钥下方，提供常用的客户端一键配置入口：
  - **Cherry Studio**：`cherrystudio://providers/api-keys?v=1&data={urlSafeBase64(json)}`
  - **Chatbox**：`chatbox://provider/import?config={base64(json)}`
  - **OpenCat**：`opencat://team/join?domain={url}&token={key}`（针对 iOS / macOS）
  配置中 `id` 取基址解析出的连字符名称（如 `ai-chat.sandstack.org` -> `ai-chat-sandstack-org`），`name` 采用当前语言下的站点标题，`baseUrl` 为主调用地址（`${base}/v1`），`apiKey` 为当前用户 API 密钥。
  - 基址取 `callUrl`，`force` 下该字段不下发，此时回退到 `keycordon.callUrl`；两者都没有（未启用集成且无直连地址）时整个「快速配置」区块不渲染。

  | 协议 | 基址（关） | 完整路径（开） |
  | --- | --- | --- |
  | OpenAI Chat Completions | `{base}/v1` | `{base}/v1/chat/completions` |
  | Anthropic | `{base}` | `{base}/v1/messages` |
  | Gemini | `{base}/v1beta` | `{base}/v1beta/models/{model}:generateContent` |

- 模型为空：显示“暂无可用模型”；上游不可用：显示“暂时无法获取模型列表”。
- 每个模型是胶囊形按钮（不是纯文本 span）：点击即复制模型名并 Toast 提示，可键盘聚焦、回车/空格触发，悬停显示“点击复制模型名”。
- 所有提示态（未登录、未配置、登录被拒、失去资格、密钥获取失败、加载失败）统一使用 `.portal-card.notice-card`：四边内边距一致（桌面 32px/24px，窄屏 28px/18px）、居中、子元素间距 14px，避免按钮贴住卡片下边沿。
- 登录被拒与失去资格时，卡片内展示“你的用户 ID”区块（等宽字体 + 复制按钮）；有用户名时附带一行提示。
- 密钥使用等宽字体，允许换行（`overflow-wrap:anywhere`），不溢出卡片。
- 轮换按钮点击后打开确认弹窗，文案说明旧密钥会立即失效。
- 复制成功使用现有 `toast` 组件提示。
- 所有动态文本使用 `textContent` / `textContent` 等价方式写入，不拼接 HTML。
- 品牌文案按语言分别取 `SITE_*_ZH_HANS` / `SITE_*_EN`，缺省时回退语言包；`/api/config` 只下发非空字段。

### 8.3 视觉规范

直接沿用兄弟项目的 CSS 变量与组件：

- 浅色：`--bg:#f5f6f8`、`--card:#ffffff`、`--accent:#2563eb`
- 深色：`--bg:#0e1116`、`--card:#1b1f27`、`--accent:#5b8def`
- 圆角：`--radius:12px`、`--radius-sm:8px`
- 字体：系统字体栈；密钥/URL 使用 `--mono`
- 顶栏：sticky，56px 最小高度，白底/深色卡片底，底部 1px 边框；右侧依次为语言切换、主题切换、GitHub 入口、用户区
- GitHub 入口：`.icon-btn` 尺寸的图标链接，新标签页打开（`rel="noopener noreferrer"`），自带 `title` / `aria-label`
- 品牌：`brand::before` 渐变色块 + 名称 + 小号副标题
- 按钮：`.btn`、`.btn.primary`、`.btn.ghost`、`.icon-btn`
- 弹窗：`.modal-overlay` + `.modal-dialog`，遮罩点击 / Esc 关闭
- 响应式断点：与兄弟项目一致，移动端控件加大触控目标

### 8.4 登录 / 登出交互

必须与兄弟项目完全一致：

1. 未登录时右上角显示“登录”主按钮。
2. 点击登录打开弹窗，弹窗内是 SSO 提供商按钮（文案来自 `OIDC_PROVIDER_NAME` 或 i18n 默认值）。
3. 点击 SSO 按钮跳转 `/api/auth/login`。
4. 已登录时右上角显示用户名 chip（配置 `OIDC_ACCOUNT_URL` 时可点击）和“退出登录”按钮。
5. 点击退出登录打开弹窗，提供：
   - 仅退出当前服务：`/api/auth/logout`
   - 同时退出 SSO 系统：`/api/auth/logout?sso=1`
6. 登录成功后回调到 `/`；失败时回调带 `?login=...`，前端 toast 提示。
7. 登录态变化时自动关闭不再适用的弹窗。

### 8.5 i18n

- 语言：`zh-Hans`、`en`，与兄弟项目相同。
- 文件：`public/locales/zh-Hans.json`、`public/locales/en.json`。
- 需要新增的文案键（示意）：

```json
{
  "appTitle": "CPA Gate",
  "loginRequired": "登录后获取你的 CPA 密钥",
  "callUrl": "调用地址",
  "otherEndpoints": "其它兼容地址",
  "endpointAnthropic": "Anthropic 兼容",
  "endpointGemini": "Gemini 兼容",
  "fullUrlToggle": "完整 URL",
  "fullUrlHint": "显示包含 https:// 的完整 URL",
  "personalToken": "API 密钥",
  "models": "可用模型",
  "copy": "复制",
  "copied": "已复制",
  "rotate": "轮换",
  "rotateConfirm": "轮换后旧密钥会立即失效，正在使用旧密钥的客户端需要更新。是否继续？",
  "rotateDone": "密钥已轮换",
  "tokenUnavailable": "暂时无法获取密钥，请稍后重试",
  "modelsEmpty": "暂无可用模型",
  "modelsUnavailable": "暂时无法获取模型列表",
  "copyModel": "点击复制模型名",
  "copyModelAria": "复制模型名 {name}",
  "copiedModel": "已复制 {name}",
  "loginForbidden": "你的账号不在允许的用户组中",
  "loginUnavailable": "暂时无法验证账号状态，请稍后重试",
  "loginFailed": "登录失败，请重试"
}
```

---

## 9. 服务端实现设计

### 9.1 目录结构

```text
cpa-gate/
├── SPECS.md
├── public/
│   ├── index.html
│   ├── css/style.css
│   ├── locales/{zh-Hans,en}.json
│   ├── favicon.svg
│   ├── icons/{icon-192,icon-512,maskable-512}.png
│   ├── manifest.webmanifest
│   ├── theme-init.js
│   └── sw.js
├── src/
│   ├── config/config.ts
│   ├── controller/
│   │   ├── auth.controller.ts
│   │   ├── portal.controller.ts
│   │   └── frontend.controller.ts
│   ├── service/
│   │   ├── oidc.ts              # 复制自兄弟项目
│   │   ├── keycloak.ts          # Admin API 客户端 + 资格判断
│   │   ├── cpa.ts               # CLIProxyAPI 管理/模型客户端
│   │   ├── keys.ts              # Key 生成、解析、ensure/rotate/prune
│   │   ├── prune-scheduler.ts   # 进程内定时清理（PRUNE_INTERVAL）
│   │   └── errors.ts            # 上游错误、锁超时、轮换不完整
│   ├── middleware/
│   │   ├── session.middleware.ts
│   │   └── trace.middleware.ts
│   ├── router/index.ts
│   ├── frontend/
│   │   ├── main.ts
│   │   ├── api.ts
│   │   ├── auth.ts
│   │   ├── portal.ts
│   │   ├── i18n.ts
│   │   ├── theme.ts
│   │   ├── ui.ts
│   │   ├── scroll-chrome.ts
│   │   └── types.ts
│   ├── utils/                   # 复制自兄弟项目
│   │   ├── session.ts
│   │   ├── cookie.ts
│   │   ├── respond.ts
│   │   ├── mime.ts
│   │   ├── router.ts
│   │   ├── interface.ts
│   │   ├── logger.ts
│   │   ├── utils.ts
│   │   └── venation/            # 框架核心
│   └── entry/index.ts
├── config/
│   ├── esbuild.common.ts
│   ├── esbuild.dev.ts
│   ├── esbuild.prod.ts
│   ├── gen-icons.ts
│   └── tsconfig.json
├── package.json
├── pnpm-lock.yaml
├── tsconfig.json
├── eslint.config.mjs
├── .env.example
├── Dockerfile
├── Dockerfile.keycordon
├── keycordon-integration/
│   ├── config.yaml
│   └── entrypoint.sh
├── docs/
│   └── keycordon-integration.md
└── .gitlab-ci.yml
```

### 9.2 核心模块职责

#### `service/cpa.ts`

- `listKeys(): Promise<string[]>`
- `ensureKey(key: string): Promise<void>`（`PATCH {old:key,new:key}`）
- `deleteKey(key: string): Promise<void>`（`DELETE ?value=`）
- `listModels(token: string): Promise<{ models: string[]; unavailable: boolean }>`（含短重试与缓存）
- 统一拼接 URL、超时、错误映射。
- 所有日志脱敏。

#### `service/keycloak.ts`

- `getAdminToken(): Promise<string>`（缓存到过期前 30 秒）
- `getUser(userId): Promise<UserStatus>`：
  - `exists`
  - `enabled`
- `getUserGroups(userId): Promise<GroupInfo[]>`（分页）
- `isEligible(userId): Promise<'eligible' | 'user_not_found' | 'user_disabled' | 'not_allowed' | 'unavailable'>`
- `userMatchesAllowList(identity, allowed): boolean`
- 实现文件：`src/service/keycloak.ts`；权限不足（403）与网络错误都映射为 `unavailable`，绝不当作 `not_allowed`。
- 组匹配：`name` 或 `path` / 祖先路径。
- 用户匹配：大小写不敏感，裸值匹配 UUID/用户名/邮箱，前缀限定字段；命中后跳过组查询。

#### `service/keys.ts`

- `parseManagedKey(key): { userId, random } | null`
- `buildKey(userId): string`
- `ensureUserKey(userId): Promise<string>`
- `rotateUserKey(userId): Promise<string>`
- `pruneKeys(dryRun): Promise<PruneReport>`
- 进程内互斥锁；`findUserKey` 从列表末尾向前查找，优先返回最新 Key。

#### `controller/auth.controller.ts`

- 复制兄弟项目实现。
- 回调中增加：
  - 解析 `userId`
  - 校验 Key 前缀合法性
  - `keycloak.isEligible`
  - 通过后 `ensureUserKey`
- 失败重定向带对应 `?login=` 标记。

#### `controller/portal.controller.ts`

- `GET /api/portal`
  - 校验会话。
  - 查找 Key；已存在则直接使用。
  - 不存在时才调用 `keycloak.isEligible`，合格后创建；不合格不创建。
  - 查询模型。
- `POST /api/token/rotate`
  - 校验会话。
  - 重新调用 `keycloak.isEligible`，不合格拒绝。
  - 执行轮换。

#### `service/prune-scheduler.ts`

- `startPruneScheduler()`：按 `PRUNE_INTERVAL` 递归 `setTimeout` 执行 `pruneKeys(false)`。
- 首次执行延迟 45–60 秒（含抖动），避开启动期与多副本同秒。
- 每轮输出摘要日志；`errors` 非空时输出错误日志供告警。
- `stopPruneScheduler()` 供优雅退出使用。

### 9.3 路由

```text
/api
├── /config                         GET   (public)
├── /auth
│   ├── /status                     GET
│   ├── /login                      GET
│   ├── /callback                   GET
│   └── /logout                     GET
├── /portal                         GET   (session)
└── /token/rotate                   POST  (session)
```

其余 GET 路径交给 `frontend.staticFiles`，使用与兄弟项目相同的正则：

```ts
const STATIC_PATH_REGEX = /(?!\/api(?:\/|$)).*/;
```

脚手架自带的 `test.controller.ts`、`router/test.ts` 和 `Hello world` 根路由在实现时删除或不再挂载，避免暴露无意义接口。

### 9.4 构建

- 后端：esbuild 打包为 ESM `dist/index.js`，运行时依赖 external（`dotenv`、`openid-client`、`jose`、`winston` 等）。
- 前端：esbuild 打包 `src/frontend/main.ts` 到 `public/assets/main-<hash>.js`，回写 `public/index.html` 与 `public/sw.js`。
- 构建完成后复制 `public/` 到 `dist/public/`。
- 开发脚本与兄弟项目一致：

```json
{
  "scripts": {
    "dev": "concurrently -k -n backend,frontend \"tsx ./config/esbuild.prod.ts --watch\" \"nodemon --exec tsx src/entry/index.ts\"",
    "dev:server": "nodemon --exec tsx src/entry/index.ts",
    "build": "rimraf ./dist/ && tsx ./config/esbuild.prod.ts",
    "gen:icons": "tsx ./config/gen-icons.ts",
    "typecheck": "tsc --noEmit",
    "lint": "eslint",
    "fix": "eslint --fix"
  }
}
```

### 9.5 前端产物哈希与提交规则（实现者与 AI 都要遵守）

前端脚本文件名带内容哈希（`main-<hash>.js`），由 `config/esbuild.prod.ts` 生成并回写两个引用点：

| 位置 | 内容 |
| --- | --- |
| `public/index.html` | `<script type="module" src="/assets/main-<hash>.js">` |
| `public/sw.js` | `PRECACHE_URLS` 中的 `/assets/main-<hash>.js` |

规则：

1. **凡是改动了 `src/frontend/**` 的提交，都必须运行 `pnpm build`，并在哈希变化时一并提交 `public/index.html` 与 `public/sw.js`。** 哈希变了却只提交源码，会让 `index.html` 指向已被 `rimraf` 清掉的旧文件，也让 service worker 的预缓存清单与实际产物脱节。
   - 只改 `public/css/style.css`、`public/locales/*.json`、`public/index.html` 这类**静态资源**不会进入 JS bundle，哈希保持不变，两个引用文件也就无需改动（`copyStatic()` 会把 `public/` 原样复制进 `dist/public/`）。改完仍要 `pnpm build` 确认产物完整，但不必为了「有改动」而制造 diff。
2. 只改后端（`src/config`、`src/controller`、`src/service` 等）或纯文档时不会改变前端哈希，此时两个文件保持不变，不要为了「有改动」而手工改哈希。
3. **不要手工修改哈希**。`main-<hash>` 由 esbuild 的内容哈希决定；手写一个值会让 `index.html`、`sw.js` 与实际产物三者不一致。`scripts` 里没有专门的哈希同步命令，`pnpm build` 会同时完成构建与回写。
4. 回写逻辑对 `main.js`（watch 模式的固定名）与 `main-<hash>.js` 都兼容；一旦两个文件里都找不到任何 `/assets/main*.js` 引用，`updateAssetRef()` 会抛错而不是静默跳过——应修正引用而不是绕过。
5. `public/assets/` 已在 `.gitignore` 中（产物不入库），因此只提交两个引用点，**不要** `git add -f` 产物文件。
6. 需要让客户端全量刷新 service worker 缓存时（例如改了预缓存清单的结构），才手工递增 `public/sw.js` 里的 `CACHE_VERSION`（如 `cpa-shell-v3` → `cpa-shell-v4`）。仅哈希变化不需要动它：预缓存清单本身已指向新文件，旧缓存会在下一次 `activate` 时被清理。
7. 校验方法（提交前自检）：

```bash
pnpm build
git status --short public/index.html public/sw.js   # 应与前端改动一同出现
grep -o 'main-[A-Z0-9]*\.js' public/index.html public/sw.js   # 两处哈希必须相同
```

新增运行时依赖：

- `jose`（会话 JWT）
- `openid-client`（OIDC）
- 现有脚手架已包含：`dotenv`、`winston`、`winston-daily-rotate-file`、`formidable`
- 已移除 `parameter`（2019 年后停更）；控制器基类不再提供参数校验，实际校验都在各控制器内手写

---

## 10. 安全设计

1. **管理 Key**
   - `CPA_MANAGEMENT_KEY` 只用于服务端请求，绝不下发前端。
   - 日志、错误响应、异常堆栈中不得出现。
2. **用户 API 密钥**
   - 仅在已认证会话的 `/api/portal` 和轮换响应中返回。
   - 响应头 `Cache-Control: no-store`。
   - 日志中脱敏。
3. **清理调度**
   - 只在进程内执行，不暴露 HTTP 端点，因此没有需要保护的管理密钥。
   - 关闭（`PRUNE_INTERVAL=0`）时必须输出警告日志，避免被误当作已启用。
4. **会话**
   - HttpOnly、SameSite=Lax。
   - 生产环境 Secure。
   - HMAC-SHA256 签名，`SESSION_SECRET` 至少 32 字节，启动时强制校验（缺失或不足直接退出）。
5. **OIDC**
   - 授权码流 + PKCE S256。
   - 校验 `state`。
   - 回调失败不建立会话。
6. **Keycloak Admin**
   - 使用独立 Client + Service Account，只授予最小权限。
   - 不使用超级管理员账号。
7. **输入与输出**
   - 所有 URL 使用 `new URL` 解析。
   - `OIDC_ACCOUNT_URL` 只允许 http/https。
   - 用户组、用户名等外部输入按不可信数据处理。
8. **响应安全头**
   - 由 `utils/security-headers.ts` 在 `trace.middleware.ts` 统一附加，覆盖静态资源、`/api` 与错误响应。
   - `Content-Security-Policy` 保持严格：`script-src 'self'`、`style-src 'self'`，**不使用** `'unsafe-inline'`；首屏主题脚本因此是独立文件 `public/theme-init.js`，`<noscript>` 提示使用 class 而非内联 style。
   - 另含 `X-Content-Type-Options: nosniff`、`Referrer-Policy`、`X-Frame-Options: DENY`（与 `frame-ancestors 'none'` 双保险）、`Permissions-Policy`。
   - 不下发 `Strict-Transport-Security`：TLS 由反向代理终止，HSTS 应在代理层统一配置。
9. **撤销**
   - 登录只控制“新 Key 发放”。
   - 离开用户组后的 Key 依赖自动清理撤销；`PRUNE_INTERVAL=0` 时撤销能力失效，需人工处理。
10. **登出的跨站防护**
    - 登出保留 `GET /api/auth/logout`（便于前端直接跳转，也便于运维手工访问）。
    - 会话 Cookie 是 `SameSite=Lax`，而 Lax 在**跨站顶层导航**时仍会携带 Cookie，因此必须由服务端确认来源。
    - 由 `utils/csrf.ts` 的 `isSameOriginRequest()` 逐级判断：`Sec-Fetch-Site`（只接受 `same-origin` / `none`）→ `Origin` 与 `Host` 比对 → `Referer` 与 `Host` 比对；三者皆无时放行（旧浏览器、curl 等无法判断来源）。
    - 判定为跨站时返回 `403 {"error":"cross_site_request_blocked"}`，**不清除会话**，并记录 warn 日志。

---

## 11. 错误处理与边界

| 场景 | 行为 |
| --- | --- |
| OIDC 未配置 | `/api/auth/login` 返回 503；页面显示未配置提示，不显示登录入口 |
| Keycloak 用户不存在 | 登录失败 `?login=forbidden`；清理删除其 Key |
| Keycloak 用户被禁用 | 同上 |
| 组与用户名单均未命中 | 登录失败 `?login=forbidden`，页面展示该用户 UUID；清理删除其 Key（`not_allowed`） |
| Keycloak Admin Token 获取失败 | 登录失败 `?login=unavailable`；清理保留 Key 并记录错误 |
| Keycloak 超时 / 5xx | 同上 |
| Keycloak Admin 返回 401/403 | 视为 `keycloak_forbidden`，登录拒绝；清理保留 Key 并告警，绝不按“未命中名单”删除 |
| CLIProxyAPI 不可用（登录时） | 登录成功，页面显示密钥获取失败，可重试 |
| CLIProxyAPI 不可用（轮换时） | 502，旧 Key 保持不变 |
| CLIProxyAPI 返回非 2xx | 映射为 `cpa_upstream_error`，记录状态码与响应摘要（脱敏） |
| Key 列表为空 | 正常，首次登录创建 |
| 同一用户存在多枚 Key | `ensure` 返回第一枚；`rotate` 删除全部旧 Key |
| 非本服务 Key | 永不修改、永不删除 |
| 用户 ID 含 `.` | 拒绝登录并记录配置错误 |
| 模型接口 401 | 短重试 3 次；仍失败则 `modelsUnavailable: true` |
| 清理时 Key 已被并发删除 | 视为成功，不报错 |
| 清理并发调用 | 进程内串行；等待超时返回 409 |
| 已清理用户刷新页面 | `/api/portal` 重新校验资格，不合格不重建 Key |
| 用户已有会话但密钥被手工删除 | `/api/portal` 复核资格后自动补发 |

---

## 12. 测试计划

### 12.1 单元测试

- Key 生成格式、解析、非法字符、分隔符。
- 组匹配：
  - 名称匹配
  - 完整路径匹配
  - 祖先路径匹配
  - 子组不反向匹配
- 用户名单匹配：
  - UUID / 用户名 / 邮箱裸值
  - `uuid:` / `username:` / `email:` 前缀限定
  - 大小写不敏感
  - 组与用户并集
- Keycloak 错误映射：404 / disabled / 403 / 超时。
- 管理员 Key 比较。
- 模型列表归一化与缓存。

### 12.2 集成测试（mock 上游）

- 登录回调：合格用户 → 建会话 + 建 Key。
- 不合格用户 → 无会话、无 Key。
- Key 已存在 → 不重复创建。
- 轮换 → 新 Key 存在、旧 Key 删除。
- 清理：
  - 删除已删除用户 Key
  - 删除禁用用户 Key
  - 删除不在组用户 Key
  - 保留合格用户 Key
  - 保留非本服务 Key
  - Keycloak 失败时不删除
  - 调度器按 `PRUNE_INTERVAL` 触发，关闭时不执行

### 12.3 手工验收

1. 未登录打开首页，显示简洁登录卡片。
2. 登录弹窗样式与兄弟项目一致。
3. 合格用户登录后看到调用地址、API 密钥、模型列表。
4. 复制按钮工作正常。
5. 轮换后旧密钥调用 `/v1/models` 返回 401，新密钥正常。
6. 刷新页面密钥不变（无数据库但持久）。
7. 将用户移出允许组，执行清理，Key 被删除。
8. 删除 Keycloak 用户，执行清理，Key 被删除。
9. 手工向 CLIProxyAPI 添加一枚非本服务格式的 Key，清理后仍然存在。
10. 用户被移出允许组并清理 Key 后，保持原会话刷新页面，不会重新获得 Key。
10. 深色/浅色主题、语言切换、移动端布局与兄弟项目一致。

---

## 13. 验收标准

- [ ] 无数据库、无额外持久化卷即可运行。
- [ ] 用户 Key 以 Keycloak 用户 ID 开头。
- [ ] 登录、登出、登录弹窗、登出弹窗流程与兄弟项目一致。
- [ ] 页面仅包含调用地址、API 密钥、模型列表三块核心信息。
- [ ] API 密钥支持轮换，轮换后旧密钥失效。
- [ ] 清理由进程内定时任务按 `PRUNE_INTERVAL` 触发，无对外接口。
- [ ] 清理能识别已删除用户、禁用用户、离开允许组/用户名单的用户。
- [ ] Keycloak 异常时输出错误日志（供告警），且不删除任何 Key。
- [ ] `ALLOWED_GROUPS` 与 `ALLOWED_USERS` 取并集，任一命中即可登录。
- [ ] 登录被拒时页面展示该用户自己的 UUID 并可复制，且 UUID 不出现在 URL 中。
- [ ] 清理不会触碰非本服务创建的 Key。
- [ ] Keycloak 不可用时登录 fail closed、清理 fail safe。
- [ ] 已被清理的用户无法通过刷新页面重新获得 Key。
- [ ] 所有日志与错误响应不泄露完整密钥。
- [ ] 浅色/深色、桌面/移动端视觉与 `LibreTranslate-FrontPage`、`pingatlas` 保持一致。
- [ ] `pnpm typecheck` 与 `pnpm build` 通过。

---

## 14. 部署与运维

### 14.1 Keycloak 准备

1. 创建 OIDC Client（与兄弟项目相同）：
   - Client authentication：On（机密客户端，Secret 填入 `OIDC_CLIENT_SECRET`）
   - Standard Flow
   - PKCE S256
   - Redirect URI：`https://cpa-gate.example.com/api/auth/callback`，必须与 `OIDC_REDIRECT_URI` 逐字符一致（Keycloak 的 Valid redirect URI 支持 `*` 通配，但本项目按精确值发送）
   - Post Logout Redirect URI：`https://cpa-gate.example.com/`（未配置 `OIDC_POST_LOGOUT_REDIRECT_URI` 时的默认回跳目标）
   - Subject Type：`public`
   - Web Origins：留空（同源请求）
2. 创建用于 Admin API 的 Client：
   - Service Accounts Enabled
   - 分配 Realm Management 角色：`view-users`、`query-groups`
   - **分配 `kc-admin-api` client scope（Default 或 Optional）** —— 见下方说明
3. 记录 `KEYCLOAK_ADMIN_CLIENT_ID` / `SECRET`。

> **Keycloak 26.8.2+ 必做：`kc-admin-api` client scope**
>
> 26.8.2 起（CVE-2026-19688）Admin REST API 强制校验 bearer token 的 audience：
> token 必须带 `kc-admin-api` scope 且 audience 含 realm 的 Admin API 基址，
> 否则一律返回 `401`。升级后 Keycloak 只为内置客户端
> （`admin-cli`、`security-admin-console`）自动分配该 scope；
> **自建的服务账号客户端必须手动分配**，否则本服务的资格校验会全部失败，
> 表现为页面显示「暂时无法验证账号状态」，日志出现 `GET /users/… returned 401`。
>
> 配置路径：Admin Console → Clients → `{KEYCLOAK_ADMIN_CLIENT_ID}` →
> Client scopes → Add client scope → 选 `kc-admin-api` → 设为 Default。
>
> 应急开关（**不推荐**）：服务端启动参数 `--spi-admin--audience-check-enabled=false`
> 可关闭该检查，但会失去这层防护。
>
> 本服务在 401 的日志中会附带 `www-authenticate` 响应头并提示该 scope，
> 便于快速定位。

### 14.2 CLIProxyAPI 准备

1. 配置 Management Key。
2. 如果 CPA Gate 不在同一主机，开启：

```yaml
remote-management:
  allow-remote: true
  secret-key: <management-key>
```

3. 确认 `GET {CPA_MANAGEMENT_URL}/v0/management/api-keys` 使用管理 Key 可以访问。
4. 确认 `GET {CPA_API_BASE_URL}/v1/models` 从客户端侧（外部网络）使用任意有效客户端 Key 可以访问——这一步验证的是面向用户的公网入口，服务端自身查询模型走的是管理地址。

### 14.3 CPA Gate 启动

```bash
pnpm install
pnpm build
node dist/index.js
```

容器部署（镜像内执行 `pnpm install --prod` 并复制 `dist/`）：

```bash
# 直接使用已发布镜像
docker run -d --name cpa-gate -p 3001:3001 --env-file .env \
  docker.io/yanranxiaoxi/cpa-gate:latest

# 或本地构建
docker build -t cpa-gate .
docker run -d --name cpa-gate -p 3001:3001 --env-file .env cpa-gate
```

镜像同时发布在 GitLab 私有仓库 `registry.gitlab.soraharu.com/xiaoxi/cpa-gate:latest`。

镜像内置 `CPA_MANAGEMENT_URL=http://127.0.0.1:8317` 作为默认值，跨容器部署时覆盖即可。

#### `-keycordon` 镜像

`latest-keycordon` 在同一个容器里同时运行 cpa-gate（3001）与 keycordon（8318）：

```bash
docker run -d --name cpa-gate \
  -p 3001:3001 -p 127.0.0.1:8318:8318 --env-file .env \
  -e KEYCORDON_ENABLED=true \
  -e KEYCORDON_URL='https://kc.example.com' \
  -e KEYCORDON_MASTER_KEY="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')" \
  docker.io/yanranxiaoxi/cpa-gate:latest-keycordon
```

- 入口是 `keycordon-integration/entrypoint.sh`，由 `tini -g` 作为 PID 1 托管；任一进程退出即整体退出（fail fast）。
- 主密钥只从 `KEYCORDON_MASTER_KEY` 读取（`vault.master_key_scope: env`），容器内不落盘。
- 上游取 `KEYCORDON_UPSTREAM`，未设置时回落到 `CPA_MANAGEMENT_URL`；指向 8318 自身时拒绝启动（防环）。
- 二进制由 CI 从 keycordon 的软件包仓库取最新发布版本（排除 `nightly`）的 `linux_amd64` 静态二进制，因此构建**不可复现**；版本记录在 `org.opencontainers.image.keycordon.version` 标签上。
- 8318 需要部署者自行暴露并配置证书；反向代理必须原样转发客户端凭据（keycordon 用它们划分 vault），并关闭响应缓冲（流式响应）。

必需环境变量：

```env
ENV_PRODUCT=production
SERVER_HOST=0.0.0.0
SERVER_PORT=3001

CPA_MANAGEMENT_URL=http://cliproxyapi:8317
CPA_MANAGEMENT_KEY=...
CPA_API_BASE_URL=https://cpa.example.com

OIDC_ISSUER=https://sso.example.com/realms/main
OIDC_CLIENT_ID=cpa-gate
OIDC_CLIENT_SECRET=...
OIDC_REDIRECT_URI=https://cpa-gate.example.com/api/auth/callback

ALLOWED_GROUPS=/staff/ai,devops
# 可选：具体用户（UUID / 用户名 / 邮箱），与组取并集
ALLOWED_USERS=
KEYCLOAK_ADMIN_CLIENT_ID=cpa-gate-admin
KEYCLOAK_ADMIN_CLIENT_SECRET=...

SESSION_SECRET=...
PRUNE_INTERVAL=1800
```

### 14.4 定时清理

无需外部 cron：服务启动后按 `PRUNE_INTERVAL`（默认 1800 秒）在进程内自动执行。

```env
PRUNE_INTERVAL=1800
```

将 `[prune] ... errors=N` 与 `[prune] N user(s) could not be verified ...` 两行日志接入监控并告警；后者非空意味着本轮未能完成撤销。

---

## 15. 实施顺序

1. **基础设施**：复制兄弟项目的 config、middleware、utils、session、OIDC、frontend 静态服务；补齐 `jose` / `openid-client` 依赖。
2. **上游客户端**：实现 `service/cpa.ts`、`service/keycloak.ts`，先用脚本验证管理 API、模型接口与 Keycloak Admin 权限。
3. **Key 生命周期**：实现 `service/keys.ts` 与单元测试（解析、ensure、rotate、prune）。
4. **认证流程**：改造 `auth.controller.ts`，加入用户/用户组资格校验与 Key 创建。
5. **页面接口**：实现 `/api/config`、`/api/portal`、`/api/token/rotate`，并接入 `service/prune-scheduler.ts`。
6. **前端**：复制共享 UI/SSO 模块，新增 `portal.ts` 渲染三块信息；补齐 i18n、favicon、manifest。
7. **构建与部署**：调整 esbuild、Dockerfile、`.env.example`，完成端到端验收。

---

## 16. 参考资料

- CLIProxyAPI 仓库：<https://github.com/router-for-me/CLIProxyAPI>
- CLIProxyAPI v8 管理 API 文档：<https://github.com/router-for-me/CLIProxyAPI/blob/main/docs/management-api-v8.md>
- CLIProxyAPI 客户端 Key 管理实现：`internal/api/handlers/management/config_lists.go`
- Keycloak Admin REST API：<https://www.keycloak.org/docs-api/latest/rest-api/index.html>
- Keycloak Admin REST OpenAPI：<https://www.keycloak.org/docs-api/latest/rest-api/openapi.json>
- 兄弟项目：`LibreTranslate-FrontPage`、`pingatlas`（同工作区）

---

## 17. 关键决策摘要

| 决策 | 结论 |
| --- | --- |
| 是否使用数据库 | 否，CLIProxyAPI `api-keys` 是唯一数据源 |
| Key 格式 | `<userId>.<random>` |
| userId 来源 | OIDC `sub`（Keycloak public subject type） |
| 管理 API 版本 | v0 `/v0/management/api-keys` |
| 新增 Key | `PATCH {old:key,new:key}` 幂等追加 |
| 删除 Key | `DELETE ?value=` |
| 是否整体 PUT | 否，避免覆盖其他 Key |
| Keycloak 资格查询 | Admin API：`GET /users/{id}` + `GET /users/{id}/groups` |
| 组匹配 | 组名 / 完整路径 / 祖先路径 |
| 用户白名单 | `ALLOWED_USERS`，UUID/用户名/邮箱，支持字段前缀 |
| 组与用户关系 | 并集（OR） |
| 被拒时展示 UUID | 5 分钟签名 Cookie，重新登录/登录成功时清除，不入 URL |
| 登录时 Keycloak 不可用 | 拒绝登录 |
| 清理时 Keycloak 不可用 | 保留 Key，记录错误 |
| 清理触发 | 进程内定时任务，`PRUNE_INTERVAL`（默认 1800 秒），无对外接口 |
| 模型来源 | 用户 API 密钥调用 `/v1/models` |
| 页面 | 顶栏 + 三块信息卡片 + 简洁页脚 |
| 与兄弟项目关系 | 复制共享 UI/SSO/构建代码，替换项目标识 |
