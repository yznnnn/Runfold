# 多模式持久化与中心同步设计

> 状态：设计稿（待实现）。本文描述在统一单文件持久化（见 [persistence.md](../persistence.md)）基础上，引入本地 / 客户端 / 服务器三种运行模式、统一数据目录结构、中心会话归档与资源分发。项目处于开发迭代阶段，不做旧版本数据 / 目录结构的迁移兼容，统一按全新结构初始化；实现后本文与 `persistence.md` 冲突处，以本文为准。

## 1. 目标与范围

### 1.1 目标

- 支持三种可切换模式：**本地模式**（纯离线自用）、**客户端模式**（接入中心服务器）、**服务器模式**（本机作为中心服务器）。
- 数据归属单一写者：**配置归服务器，会话归机器**。`settings.json`、`skills/`、`resources/` 由服务器统一管理，客户端只读；`sessions/<machineKey>/` 由对应机器独占写入，服务器只归档保存。
- 任意模式下活跃数据目录的内部结构完全一致，都包含 `settings.json`、`skills/`、`resources/`、`sessions/<machineKey>/<workspaceKey>/`。
- 所有机器的会话集中归档到中心服务器，便于统一复盘；提供服务器端网页管理页，按机器 / 工作区浏览全部历史会话。
- 中心服务器可下载语音模型等资源，并向客户端分发；客户端优先从中心获取并校验，缓存到本机。
- 客户端模式首次连接以服务器配置为准，客户端不提供共享配置与技能正文的修改入口；本地原有本地模式数据保持不变作为备份；客户端断网时仅保留本地缓存只读能力。
- 本机实例配置（模式、服务器地址、数据目录等）独立于共享 `settings.json`，仅保存在本机；需要本机独立配置时使用本地模式。

### 1.2 非目标（v1 不做）

- 插件内跨机器 / 跨工作区聚合会话视图（统一复盘只走服务端网页管理页）。
- 客户端离线写入队列（离线仅可读缓存，要离线写则切回本地模式）。
- 多用户、细粒度权限（仅单访问令牌）。
- 客户端模式下的本机差异化配置，或客户端修改共享配置 / 技能正文（需要自行配置时切回本地模式）。
- 跨机器继续写同一会话或跨机器会话合并（会话严格按机器 + 目录隔离写入）。
- 实时推送 / WebSocket 同步（v1 使用启动、面板打开与手动刷新拉取）。
- 内置证书签发与管理（HTTPS 由反向代理、VPN 或用户自行配置）。
- 脱离 VS Code / code-server 独立常驻的 CLI 服务端（服务端引擎设计与扩展宿主解耦，便于后续提供独立入口）。
- 本地旧配置一键导入 / 覆盖服务器（首次连接以服务器为准；本地数据作为备份保留）。

## 2. 术语

| 术语 | 说明 |
|---|---|
| `globalStorageUri` | VS Code / code-server 分配给扩展的本机数据目录 |
| `instance.json` | 本机实例配置，位于 `<globalStorageUri>/instance.json`，不同步、不对外提供 |
| `machineKey` | 本机稳定标识，格式为 `<slug>-<fingerprint12>-<timestamp13>-<random12>`，首次启动生成后固定 |
| `machineName` | 用户可读机器名，默认取主机名，可在实例配置中修改 |
| `dataDir` | 当前模式使用的活跃数据目录，内部结构三模式一致 |
| `workspaceKey` | 工作区目录名 `<basename>-<sha256 前 8 位>`，沿用现有算法；无工作区为 `no-workspace` |
| 机器命名空间 | `sessions/<machineKey>/`，该机器独占写入的会话数据；服务器只归档保存，其他机器与归档接口只读 |
| 中心服务器 | 运行服务器模式、内嵌 HTTP 服务的扩展宿主 |
| 服务端数据目录 | 服务器模式使用的 `dataDir`，默认复用本机 `local/` 目录 |

## 3. 模式总览

| 模式 | 活跃 `dataDir` | 读写位置 | 网络行为 | 离线能力 |
|---|---|---|---|---|
| `local` | `local.dataDir ?? <globalStorageUri>/local` | 直接写本地，配置与数据全部本地可写 | 不启动服务、不连接服务器 | 完整可用 |
| `server` | `server.dataDir ?? local.dataDir ?? <globalStorageUri>/local` | 本机 UI 直接写该目录；远程客户端经 HTTP 只读配置 / 资源，并写各自会话命名空间 | 启动内嵌 HTTP 服务 | 本机完整可用；远程客户端不可用 |
| `client` | `client.dataDir ?? <globalStorageUri>/client` | 配置与资源只读缓存；会话写入经 HTTP 提交服务器 | 连接 `client.serverUrl` | 仅本地缓存只读 |

说明：

- `local` 与 `server` 默认复用同一个数据目录，本地模式切服务器模式不需要搬数据；服务器模式也可通过 `server.dataDir` 指定独立目录（如 `D:\runfold-server`）。
- 客户端模式的数据目录（本地缓存）独立于本地模式数据目录，切到客户端模式不会覆盖本地模式数据。
- 所有模式的数据目录内部结构相同（见第 5 节），仅目录位置和是否参与网络同步不同。
- 客户端模式是受管终端：共享配置统一以服务器为准，客户端只能读取；想使用自己的独立配置时切换回本地模式。

### 3.1 数据归属与写入权限

| 数据 | 归属 / 唯一写者 | 客户端权限 | 服务端管理页 |
|---|---|---|---|
| `settings.json` | 中心服务器（服务器模式下本机插件界面直接写） | 只读（拉取缓存） | 只读，不提供配置编辑 |
| `skills/` | 中心服务器（服务器本机维护或直接编辑数据目录） | 只读（拉取缓存） | 只读 |
| `resources/` | 中心服务器 | 按需下载到本地缓存，不写服务器 | 只读；语音模型下载为服务器侧管理操作 |
| `sessions/<machineKey>/` | 该 `machineKey` 对应机器 | 仅本机命名空间可写；其他机器不可写 | 只读归档 |

- 每个 `dataDir` 的 `sessions/<本机 machineKey>/` 属于本机；服务器 `dataDir` 额外聚合所有接入客户端的机器命名空间，均由各自机器写入。
- 权限边界同时由接口设计约束：服务端对客户端开放的写接口只落在 `sessions/<machineKey>/` 内的会话数据与注册文件，配置 / 技能 / 资源不提供客户端写接口。
- 单令牌模型下这是约定与接口级约束，不是密码学级别的机器身份认证（见第 12 节）。

## 4. 本机实例配置 `instance.json`

### 4.1 位置与归属

- 固定路径：`<globalStorageUri>/instance.json`。
- 仅本机使用，不写入任何 `dataDir`，不随配置同步，服务器 API 不提供该文件。
- 文件权限尽量设为 `0600`（POSIX）；Windows 依赖用户目录 ACL。
- 模式、地址、目录只以本文件为唯一来源，不同时写入 VS Code 设置，避免双写不一致。

### 4.2 结构

```json
{
  "schemaVersion": 1,
  "machineKey": "yzn-desktop-4f1c2d3e9a4b-1766000000000-7c9d2e1a9b3c",
  "machineName": "yzn-desktop",
  "mode": "local",
  "local": {
    "dataDir": null
  },
  "client": {
    "serverUrl": "",
    "dataDir": null
  },
  "server": {
    "dataDir": null,
    "host": "127.0.0.1",
    "port": 18765
  }
}
```

字段约定：

| 字段 | 说明 |
|---|---|
| `machineKey` | 首次启动生成并固定，结构见 4.5；独立于数据目录保存，复制数据目录到其他机器不会共用机器身份 |
| `machineName` | 默认 `os.hostname()`，可在实例配置界面修改 |
| `mode` | `"local"` \| `"client"` \| `"server"`，默认 `"local"` |
| `local.dataDir` | `null` 表示默认 `<globalStorageUri>/local`；支持绝对路径（如 `D:\\runfold-data`） |
| `client.serverUrl` | 中心服务器地址，如 `https://runfold.example.com:18765` 或 `http://192.168.1.10:18765` |
| `client.dataDir` | `null` 表示默认 `<globalStorageUri>/client`；客户端模式下作为本地缓存数据目录，权威数据仍在服务器 |
| `server.dataDir` | `null` 表示复用解析后的 `local.dataDir` |
| `server.host` | 监听地址，默认 `127.0.0.1`；局域网共享设为 `0.0.0.0` 或指定网卡 IP |
| `server.port` | 监听端口，默认 `18765`，合法范围 1024–65535 |

### 4.3 令牌与密钥

- **本地访问令牌不进 `instance.json`**，保存在 VS Code `SecretStorage`：
  - 客户端模式：`runfold.clientToken`（按服务器地址哈希也可扩展为多组，v1 单组足够）。
  - 服务器模式：`runfold.serverToken`，首次启用服务器模式时生成 32 字节随机 Base64URL 令牌并写入 SecretStorage，在服务器设置界面展示 / 复制 / 重新生成；客户端需填写同一令牌。
- 资源、会话等所有 HTTP 请求使用 `Authorization: Bearer <token>`。
- 共享 `settings.json` 的 `secrets` 域（API Key、SIWC 凭据）按既定决策随配置同步，因此服务器链路必须使用 HTTPS 或置于可信 VPN / 内网；详见第 12 节。

### 4.4 初始化与修改

- `instance.json` 不存在时自动创建默认配置并生成 `machineKey`。
- 修改 `mode`、任一 `dataDir`、`server.host`、`server.port` 后需要重启扩展宿主（或重新初始化存储）生效；界面提示用户重载窗口。
- 保存前校验：`dataDir` 必须为绝对路径（`null`/空走默认），创建并确认可写；`serverUrl` 必须为合法 `http://` 或 `https://` 地址；`port` 范围合法。
- 目录切换不自动迁移数据：目标目录为空或已是当前统一结构时按第 6 节初始化 / 直接使用；若目标目录存在不兼容结构，提示用户清空或更换目录，不自动读取、移动或删除。

### 4.5 machineKey 设计

`machineKey` 是"本机扩展数据环境"的命名空间标识，不是设备认证指纹；由三个必要信息加一个可读前缀组成：

```text
<machineSlug>-<fingerprint12>-<timestamp13>-<random12>
例：yzn-desktop-4f1c2d3e9a4b-1766000000000-7c9d2e1a9b3c
```

| 段 | 生成方式 | 作用 |
|---|---|---|
| `machineSlug` | 首次生成时由 `machineName` 转 ASCII 小写、非 `[a-z0-9]` 替换为 `-`、合并连续 `-`、截断到 16 字符，为空取 `machine` | 仅便于人眼浏览目录 / 日志；快照语义，之后改机器名不更新；不参与身份或权限判断 |
| `fingerprint12` | `sha256("runfold:machine-fp:v1:" + platform + "\0" + osMachineId + "\0" + hostname + "\0" + username)` 的前 12 位小写 hex | 机器关联与排查线索；只存哈希，不落原始 OS 标识 |
| `timestamp13` | 首次生成时的毫秒时间戳（十进制 13 位） | 记录创建时间、便于排查与按创建时间排序；只生成一次，之后系统时钟变化不更新 |
| `random12` | `crypto.randomBytes(6)` 转 12 位小写 hex（48 bit） | 同机器同毫秒的唯一性兜底，抵御指纹碰撞或时钟偏差 |

`osMachineId` 获取（best-effort，读不到时置空字符串并走 fallback）：

- Windows：`HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid`；
- Linux：`/etc/machine-id`，回退 `/var/lib/dbus/machine-id`；
- macOS：`IOPlatformUUID`（如 `ioreg -rd1 -c IOPlatformExpertDevice`）。

约束：

- 指纹用于机器关联与排查，**不作为鉴权或自动合并命名空间的依据**；容器镜像共享 `machine-id`、克隆虚拟机同指纹等情况由 `timestamp13 + random12` 保证 key 不冲突。
- key 生成后完全不可变：不改机器名、不换模式、不换数据目录、不因指纹变化重新生成。开发迭代阶段不做旧 key 恢复 / 候选接管逻辑；`instance.json` 丢失时直接生成新 key。
- 路径 / URL 安全：整体匹配 `^[a-z0-9][a-z0-9-]{0,63}$`，长度 ≤ 64；服务端将 `machineKey` 视为不透明目录名，不解析 `slug` 或各段含义。
- 不包含主机名原文、用户名、邮箱、绝对路径、令牌或凭据；`machineName` 由 `machine.json` 与界面独立展示。

## 5. 统一数据目录结构

任意模式的活跃 `dataDir`：

```text
<dataDir>/
├─ settings.json                          # 统一用户配置与凭据（schemaVersion 4，域结构不变）
├─ skills/                                # 共享用户技能包
│  └─ <skill-name>/SKILL.md
├─ resources/                             # 运行资源
│  └─ speech-models/sense-voice-int8/
│     ├─ model.int8.onnx
│     └─ tokens.txt
└─ sessions/
   └─ <machineKey>/
      ├─ machine.json                     # 可选：服务端注册的机器元数据
      └─ <workspaceKey>/
         ├─ index.json                    # 会话列表摘要
         ├─ <session-id>.jsonl            # 单会话事件日志
         └─ <session-id>.assets/          # 内容寻址图片附件
            └─ <asset>
```

- `settings.json` 继续由 `SettingsStore` 读写，分 `models` / `speech` / `browser` / `mcp` / `skills` / `secrets` 域，格式与现有实现一致（见 `persistence.md`）。
- `SessionStore` 根目录由原来的 `sessions/<workspaceKey>` 改为 `sessions/<machineKey>/<workspaceKey>`；会话日志格式、`index.json`、附件命名规则不变。
- `machine.json`（服务端注册信息，可选）：

```json
{
  "machineKey": "yzn-desktop-4f1c2d3e9a4b-1766000000000-7c9d2e1a9b3c",
  "name": "yzn-desktop",
  "platform": "win32",
  "lastSeenAt": 1766000000000
}
```

由客户端 / 服务器本机在连接或启动服务器时通过注册接口写入自己的命名空间；本地模式的机器目录不要求存在。中心复盘页据此展示机器名。

- 每个 `dataDir` 内只有本机命名空间 `sessions/<machineKey>/` 属于本机写入；服务器 `dataDir` 额外包含所有接入客户端的机器命名空间，均由各自机器写入。
- 本机目录建议布局：

```text
<globalStorageUri>/
├─ instance.json
├─ local/          # 本地模式 / 服务器模式默认数据目录（统一结构）
└─ client/         # 客户端模式默认 dataDir（统一结构，本地缓存，仅缓存本机命名空间）
```

## 6. 数据目录初始化

项目处于开发迭代阶段，**不做旧版本数据或目录结构的迁移兼容**；首次启动、模式切换或指定新数据目录时均按统一结构全新初始化。

首次激活流程：

```text
读取 <globalStorageUri>/instance.json
  → 不存在：
      生成 machineKey（slug + fingerprint12 + timestamp13 + random12）
      machineName 默认取主机名，mode = "local"
      原子写入 instance.json（0600）
  → 解析当前模式活跃 dataDir
  → 目录不存在则创建，并创建基础目录（skills/、resources/ 按需）
  → 进入本地模式：settings.json 在首次读写时写入默认 v4 结构；
    sessions/<machineKey>/<workspaceKey>/ 在首次创建会话时按需创建
```

初始化与不兼容处理：

- 任何模式下活跃 `dataDir` 内部结构必须符合第 5 节布局；`settings.json`、会话 JSONL、附件等格式沿用现有实现。
- 若活跃 `dataDir` 中已存在旧版根布局（例如 `sessions/<workspaceKey>/` 下直接有 `index.json` / `*.jsonl`、根下有 `speech-models/`、`credentials.json` 等）或其他不兼容内容：启动时记录 `[storage]` 警告，并在实例配置界面提示“数据目录结构不兼容，请清空目录或更换数据目录”；**不自动读取、移动、合并或删除**。
- 开发阶段重置数据：停止扩展后删除 `instance.json` 与对应数据目录（`local/`、`client/` 或服务器 `dataDir`）即可重新初始化。
- 服务器模式自定义 `server.dataDir` 为新建空目录时直接按统一结构创建，不包含历史兼容逻辑；客户端缓存目录首次连接后由服务器同步填充。

## 7. 服务器模式

### 7.1 生命周期

- 扩展激活时若 `mode === "server"`，启动内嵌 HTTP 服务，直接使用解析后的服务器 `dataDir` 作为活跃存储（与本地模式共用同一 `SettingsStore` / `SessionStore` 实现与写队列）。
- 服务器本机的插件界面直接读写该 `dataDir`：修改共享配置、维护技能、触发资源下载均通过本地文件操作完成，不经过 HTTP。
- 监听 `server.host:server.port`；启动失败（端口占用、权限不足等）记录日志并在输出面板 / 界面提示，不阻断本机本地使用。
- 扩展宿主停用时优雅关闭 HTTP 服务与连接。
- **常驻性说明**：普通桌面 VS Code 关闭窗口后扩展宿主即退出，服务随之停止；长期作为中心建议在常驻的 code-server 上启用服务器模式（或后续用独立 CLI 启动同一服务端引擎）。服务端实现应避免直接依赖 VS Code API，便于后续抽出独立入口。

### 7.2 并发与写入队列

- 服务器进程内的本机读写（服务器本机插件界面）经过同一 `SettingsStore`（串行写队列）与按会话命名空间的写串行化，避免进程内交叉覆盖。
- 配置、技能、资源只由服务器本机写入，不提供客户端 HTTP 写接口；客户端只能读取。
- HTTP 写入仅限各机器命名空间 `sessions/<machineKey>/`：每个命名空间只有该机器写入，服务器不提供跨机器写同一会话的接口。
- `workspace index.json` 等可变 JSON 资源使用 HTTP ETag 条件写；会话文件追加按字节偏移串行校验。

### 7.3 HTTP 通用约定

- 基础路径：`/api/v1`。
- 编码：JSON 使用 UTF-8；会话日志为 `application/x-ndjson`；文件下载为 `application/octet-stream`。
- 鉴权：除 `GET /api/v1/health` 外，全部要求 `Authorization: Bearer <token>`；令牌比较使用常量时间比较；缺失或错误返回 `401`。
- 错误响应统一结构：

```json
{
  "error": {
    "code": "etag_mismatch",
    "message": "索引已被其他写入方修改"
  }
}
```

常用状态码 / 错误码：

| HTTP | code | 场景 |
|---|---|---|
| 400 | `invalid_request` | 参数、路径、JSON 结构非法 |
| 401 | `unauthorized` | 令牌缺失 / 错误 |
| 404 | `not_found` | 会话 / 文件 / 资源不存在 |
| 409 | `offset_mismatch` | 会话追加时的字节偏移不一致 |
| 412 | `etag_mismatch` | 索引写入的 `If-Match` / `If-None-Match` 条件失败 |
| 413 | `payload_too_large` | 请求体超过限制 |
| 428 | `precondition_required` | 索引条件写接口缺少条件头 |
| 500 | `internal_error` | 服务端异常，响应不含敏感细节 |

- ETag 统一使用响应内容字节的 SHA-256 十六进制（加双引号作为 HTTP ETag），`Cache-Control: no-store`；用于 `GET settings`、`GET sessions` 与索引条件写。
- 请求体大小限制：索引 ≤ 2 MB；机器注册体 ≤ 16 KB；会话单次追加 ≤ 16 MB；图片附件 ≤ 16 MB；请求头与超时设置合理上限并超时关闭慢连接。
- 路径参数安全：`machineKey` 必须匹配 `^[a-z0-9][a-z0-9-]{0,63}$`；`workspaceKey`、`sessionId` 必须匹配 `^[A-Za-z0-9_-]+$`；资源 / 技能相对路径逐段校验，禁止 `..`、绝对路径、反斜杠与空字节，解析后必须落在对应根目录内（用 `path.resolve` 后校验前缀），否则 `400`。
- 写接口边界：除语音模型下载管理接口外，所有 HTTP 写接口只允许作用于 `sessions/<machineKey>/` 内；配置、技能正文不存在客户端写接口。
- 不提供目录列表接口，不返回文件系统绝对路径与堆栈信息。

### 7.4 API 列表

#### 健康检查

- `GET /api/v1/health`（无需鉴权）
  - `200 { "ok": true, "apiVersion": 1 }`

#### 共享配置（只读）

- `GET /api/v1/settings`
  - `200`：`settings.json` 原始 v4 JSON，带 `ETag`。
  - 服务端不提供客户端写配置的接口；配置修改在服务器本机完成。

#### 共享技能（只读）

- `GET /api/v1/skills/manifest`
  - `200 { "files": [{ "path": "foo/SKILL.md", "size": 123, "sha256": "..." }] }`
- `GET /api/v1/skills/file?path=<相对路径>`
  - `200`：文件原始字节，带 `ETag`（sha256）。
  - 技能包维护在服务器数据目录或服务器本机插件界面完成，不提供客户端写接口。

#### 机器注册

- `PUT /api/v1/machines/:machineKey`
  - 请求体：`{ "name": "机器名", "platform": "win32|linux|darwin" }`。
  - 服务端写入 `sessions/<machineKey>/machine.json`，`lastSeenAt` 取服务端当前时间；只作用于该机器自己的命名空间。
  - `200` 返回写入后的注册信息。

#### 会话（机器命名空间，仅该机器可写）

- `GET /api/v1/workspaces/:machineKey/:workspaceKey/index`
  - `200`：`index.json` 原始 JSON + `ETag`；不存在 `404`。
- `PUT /api/v1/workspaces/:machineKey/:workspaceKey/index`
  - 请求头：更新用 `If-Match: "<etag>"`，创建用 `If-None-Match: *`；均缺失返回 `428`，条件失败返回 `412`（响应体带 `error.code = "etag_mismatch"` 与当前 ETag）。
  - 请求体：`index.json`；写入后 `200` 返回新 `ETag`。
- `GET /api/v1/workspaces/:machineKey/:workspaceKey/sessions/:sessionId`
  - `200`：`<session-id>.jsonl` 原始内容，`Content-Type: application/x-ndjson`，带 `ETag`（文件字节 SHA-256）；不存在 `404`。
- `POST /api/v1/workspaces/:machineKey/:workspaceKey/sessions/:sessionId/append`
  - 请求体：`{ "offset": 1234, "data": "{...}\n{...}\n" }`。
  - 服务端校验当前文件字节数等于 `offset` 后追加（文件不存在且 `offset = 0` 时创建），单文件操作串行执行；不一致返回 `409 offset_mismatch`，响应体带 `{ "error": {...}, "size": 当前字节数 }`。
  - `200 { "size": 追加后字节数 }`。
- `DELETE /api/v1/workspaces/:machineKey/:workspaceKey/sessions/:sessionId`
  - 删除会话 `.jsonl` 与对应 `.assets/` 目录；`204`（不存在也返回 `204`，幂等）。
- `PUT /api/v1/workspaces/:machineKey/:workspaceKey/sessions/:sessionId/assets/:asset`
  - 请求体：图片二进制；`:asset` 必须符合内容寻址命名（`<24位十六进制>.<png|jpg|jpeg|webp|gif>`）。
  - 内容寻址天然幂等：已存在则直接返回成功，不覆盖。
  - `201` 创建 / `200` 已存在。
- `GET /api/v1/workspaces/:machineKey/:workspaceKey/sessions/:sessionId/assets/:asset`
  - `200`：图片二进制（正确 `Content-Type`）；不存在 `404`。

#### 中心归档（只读，供管理页使用）

- `GET /api/v1/archive/sessions`
  - 服务端扫描 `sessions/*/*/index.json`（缺失时可扫描 `.jsonl` 重建摘要，不写回），返回：

```json
{
  "machines": [
    { "machineKey": "...", "name": "...", "platform": "win32", "lastSeenAt": 1766000000000 }
  ],
  "sessions": [
    {
      "machineKey": "...",
      "workspaceKey": "...",
      "workspaceRoot": "D:\\Projects\\Runfold",
      "id": "...",
      "title": "...",
      "createdAt": 1766000000000,
      "updatedAt": 1766000000000,
      "model": "deepseek-chat",
      "stepCount": 3
    }
  ]
}
```

  - 会话按 `updatedAt` 降序；可按查询参数过滤（实现可选，如 `machineKey`、`workspaceKey`、`q`）。
- `GET /api/v1/archive/sessions/:machineKey/:workspaceKey/:sessionId`
  - 返回对应 `.jsonl` 原始内容，供网页回放解析；带 `ETag`。
- `GET /api/v1/archive/sessions/:machineKey/:workspaceKey/:sessionId/assets/:asset`
  - 返回会话附件图片。

> 归档接口只读；不提供通过归档接口修改 / 删除其他机器会话的能力。

#### 资源分发

- `GET /api/v1/resources/manifest`
  - 扫描 `<serverDataDir>/resources/` 下运行资源，返回：

```json
{
  "files": [
    {
      "path": "speech-models/sense-voice-int8/model.int8.onnx",
      "size": 123456789,
      "sha256": "..."
    }
  ]
}
```

- `GET /api/v1/resources/file?path=<相对路径>`
  - 返回资源文件二进制；不存在 `404`。
- `POST /api/v1/resources/speech-model/download`（服务器侧管理接口，管理页 / 服务器设置触发）
  - 触发服务器复用现有语音模型下载逻辑下载到 `<serverDataDir>/resources/speech-models/sense-voice-int8/`；已有完整文件时直接返回就绪；下载状态可由 `GET /api/v1/resources/speech-model/status` 查询（实现可复用 `SpeechService` 状态）。
  - 这是唯一允许写入服务器资源区（机器命名空间之外）的 HTTP 写接口，属于服务器侧管理操作；客户端正常使用不调用。

### 7.5 服务端网页管理页

- 地址：`http://<server.host>:<port>/admin`（静态资源由扩展 `dist` 内构建产物提供，不依赖外网）。
- 鉴权：页面初始只提供令牌输入框；令牌保存在浏览器 `sessionStorage`，所有数据请求携带 `Authorization: Bearer <token>`；不落 Cookie，刷新后重新输入或由用户选择记住。
- 功能（除语音模型下载外全部只读，不修改配置与会话）：
  - 顶部统计：机器数、工作区数、会话总数、最近更新时间；
  - 机器列表与 `lastSeenAt`；
  - 会话列表：按机器、工作区筛选，按更新时间排序，显示标题、机器名、工作区路径、模型、Step 数；
  - 点击会话进入只读回放：复用与插件内一致的日志解析 / 回放规则展示 user / step / tool_call / turn_end 与图片附件预览；
  - 导出：下载原始 `.jsonl` 或导出 HTML（可在前端复用现有回放渲染逻辑）；
  - 语音模型卡片：显示服务器是否已安装模型，提供“下载到服务器”按钮并展示进度（调用资源下载管理接口）。
- 该页面与插件内会话历史完全独立：插件会话列表仍只显示本机当前目录的会话；配置修改在服务器本机插件界面完成。

## 8. 客户端模式

### 8.1 实例配置与连接

- 读取 `instance.json`：要求 `mode === "client"` 且 `client.serverUrl` 已填写；访问令牌从 VS Code SecretStorage 读取。
- 启动 / 初始化时连接服务器：
  1. `GET /api/v1/health` 探测可达；
  2. 拉取 `settings.json` 写入本地缓存并加载内存；
  3. 拉取技能清单与差异文件到本地缓存 `skills/`；
  4. `PUT /api/v1/machines/<machineKey>` 注册机器信息；
  5. `GET /api/v1/resources/manifest` 获取可用资源清单（资源文件按需下载）。
- 首次连接采用服务器配置为准：客户端数据目录 `client.dataDir`（默认 `globalStorageUri/client`）会被服务器内容刷新；本地模式的 `local/` 目录完全不动，作为备份保留，可随时切回本地模式。
- 连接失败（超时、401、网络不可达）：进入只读离线态，界面提示原因；设置 / 能力界面提示离线；允许重试连接或修改实例配置。
- **刷新时机**：扩展启动、打开设置 / 能力 / 技能等面板、切换工作区、手动刷新。刷新只更新本地缓存与界面，不产生任何配置 / 技能写请求。v1 不做后台轮询或推送，其他机器对配置的修改在本端下次刷新后可见。

### 8.2 本地缓存

- 客户端数据目录（`client.dataDir`）与本地模式同构：
  - `settings.json`：服务器最近一次成功读取的副本；
  - `skills/`：服务器技能包缓存，普通用户手工放这里的文件在客户端模式下不作为权威（下一次同步可能被覆盖）；
  - `resources/`：按需下载的资源缓存；
  - `sessions/<本机 machineKey>/<当前 workspaceKey>/`：本机当前目录的已拉取会话日志、索引与附件缓存。
- 其他机器 / 其他工作区的会话不缓存到客户端，只在服务器管理页查看。
- 缓存是可随时重建的副本，不是权威数据；客户端模式下的配置与技能缓存不回写服务器。

### 8.3 配置只读与刷新失效

客户端模式下共享配置只读：

- `SettingsStore` 从本地缓存读取配置与凭据（`speech`、`browser`、`mcp`、`skills` 开关、`secrets` 等全部以服务器同步结果为准）。
- `SettingsStore.update()` 在客户端模式直接拒绝并抛出明确错误（如“客户端模式配置由中心服务器统一管理，请在服务器上修改或切换到本地模式”），不请求服务器、不写本地缓存。
- 配置界面（模型来源、MCP、技能启停、语音设置、联网搜索等）在客户端模式置为只读或隐藏编辑入口，并显示“配置由中心服务器管理”与当前服务器地址；如需独立配置，引导切换到本地模式。
- `speech.modelDir` 等含本机绝对路径的字段 v1 照常随配置同步、暂不做特殊处理：若服务器指定的目录在本机不存在，语音服务按现有缺失逻辑提示 / 回退；后续如确有需要再迁入本机实例配置。
- 刷新流程：

```text
GET /api/v1/settings
  → 归一化校验
  → 原子写入本地缓存 settings.json
  → 替换 SettingsStore 内存状态
  → 发出配置变更通知
  → 带内存缓存的子 store（SkillStateStore / McpConfig / SIWC 凭据管理器等）重新 load
  → 刷新能力快照与界面
```

- 各子 store 不保存独立的持久化状态，只缓存派生态；收到配置变更通知后必须重新加载。技能 / 资源清单刷新完成后同样触发能力与界面更新。
- 刷新失败（离线、401、网络错误）保留现有缓存与内存状态，标记离线并提示，不把缓存清空或写坏。

### 8.4 技能同步

- 客户端启动或手动刷新时，比较 `GET /api/v1/skills/manifest` 与本地缓存文件列表：新增 / `sha256` 或大小变化的文件逐个 `GET` 下载并原子写入；服务器已删除的文件从缓存清理（`SKILL.md` 解析与能力装配复用现有 `SkillManager`）。
- 客户端模式下技能的启停 / 平台过滤由服务器 `settings.json` 的 `skills` 域驱动，客户端只读展示。
- 客户端不提供修改技能包正文与技能启停状态的入口；技能包维护在服务器数据目录或服务器本机插件界面完成。

### 8.5 会话读写

- 客户端在客户端模式下只写自己的机器命名空间 `sessions/<本机 machineKey>/<workspaceKey>/`，经 HTTP 提交服务器；服务器保存归档副本，其他机器只读。
- **工作区打开 / 会话列表**：客户端 `SessionStore` 的 `rootDir` 指向缓存命名空间；在线时先从服务器 `GET .../index` 覆盖缓存索引（404 视为空索引），再走现有列表逻辑；离线时使用本地缓存索引。
- **加载会话**：优先从本地缓存读取 `<session-id>.jsonl`；缓存缺失时在线从服务器 `GET` 下载并写入缓存；离线且未缓存时提示会话不可用。附件优先读本地缓存，缺失时在线 `GET .../assets/:asset` 下载并缓存。
- **缓存以服务器为准**：刷新索引时清理本地缓存中服务器已不存在的会话日志与附件目录（缓存可随时从服务器重建）；本地缓存初始化 / 加载不得触发旧数据迁移或把默认值写回服务器，`SessionIndexStore.init()` 在缓存上的归一化不产生远端写。
- **新会话与写入**（发送消息、Step 落盘、Turn 结束、附件上传、重命名、删除、切换 activeSessionId）：
  - 所有写操作要求在线，采用「服务器先成功、再更新本地缓存」的顺序：
    - 附件：先 `PUT .../assets/:asset`（内容寻址幂等）成功后写入缓存，再写入引用它的会话记录；
    - 事件追加：本地缓存文件当前字节数作为 `offset`，将新增 NDJSON 行作为 `data` 调 `POST .../append`；成功按返回的 `size` 追加到本地缓存。若返回 `409 offset_mismatch`，或请求超时 / 网络错误（服务端可能已写入，结果不确定）：重新 `GET` 完整会话文件并与本地待写批次对账——若服务器内容已包含本批数据，视为成功并刷新缓存；若确认未写入，则以新偏移重试一次；仍失败则刷新缓存并向上抛出错误，由现有 `TurnRecorder` 错误提示机制告知用户；
    - 索引：`PUT .../index` 带 `If-Match` / `If-None-Match: *`；`412` 时重新 `GET` 索引后重新应用本次索引变化（标题、activeSessionId、stepCount、删除等）并重试，最多 3 次；这是客户端内部同一命名空间的条件写重试，不涉及配置同步；
    - 删除：`DELETE` 成功后删除本地缓存会话与附件目录。
  - 任一步网络失败：不更新本地缓存，错误向上抛出，复用现有持久化失败提示机制，告知用户当前无法连接中心服务器。
- **本机机器标识**：会话根路径始终为 `sessions/<本机 machineKey>/<workspaceKey>`；新机器天然是全新命名空间，不会与旧机器冲突；同一机器同一目录沿用现有行为。

### 8.6 离线能力矩阵

| 操作 | 在线 | 离线 |
|---|---|---|
| 读取已缓存设置 / 模型来源 / 技能状态 / 资源 | 可用 | 可用 |
| 查看已缓存会话历史、已缓存会话正文与图片 | 可用 | 可用 |
| 打开未缓存会话 / 其他机器会话 | 从服务器下载 | 不可用 |
| 发送消息 / 工具执行落盘 / 新建会话 | 可用 | 不可用，提示离线 |
| 修改模型配置 / MCP / 技能开关 / 语音设置 | 不可用（客户端只读，需在服务器本机修改或切回本地模式） | 不可用 |
| 下载语音模型资源 | 优先从服务器 | 走本地上游下载（若配置允许） |
| 切换本地模式 | 可通过实例配置切换并重载 | 同左 |

- 离线态不排队写入；恢复连接后仅刷新缓存，不自动补发离线操作（v1 明确无离线写队列）。
- 客户端模式没有任何配置 / 技能写入口，因此离线与在线都不会出现配置写冲突。

### 8.7 机器身份

- `machineKey` 来自本机 `instance.json`，与本地模式共用；模式切换不会改变机器身份。`instance.json` 丢失时直接生成新 key（开发阶段不做旧数据恢复）；旧机器会话仍保留在中心归档中。
- 客户端连接时上报 `machineName` / 平台，供服务端注册与复盘页展示。

## 9. 资源分发

- **服务器端**：
  - 服务器模式下，资源统一放在 `<服务器 dataDir>/resources/`；语音模型默认目录 `<dataDir>/resources/speech-models/sense-voice-int8/`（与现有 `defaultSpeechModelDir` 一致）。
  - 服务器本机与管理页可触发语音模型下载（复用现有 `SpeechService` 与 `downloadSpeechModelFiles` 的地址、大小、SHA-256 校验与 `.part` 原子改名逻辑），下载目录即服务器资源目录。
  - 资源清单由服务端扫描 `resources/` 生成（路径、大小、SHA-256），不提前缓存元数据，避免与磁盘不一致。
- **客户端端**：
  - 客户端对服务器资源只读，只下载到本机缓存，不会反向写入服务器。
  - 语音模型状态检查看本地缓存 `<client dataDir>/resources/speech-models/sense-voice-int8/`；
  - 下载时优先使用中心服务器：`GET /api/v1/resources/manifest` 确认模型文件存在后，逐个 `GET /api/v1/resources/file?path=...`，沿用现有 `.part` + 大小 / SHA-256 校验 + 原子改名；进度、取消、错误状态沿用 `SpeechService` 界面与事件。
  - 若服务器清单不存在该资源（`404` / 清单无对应项）：客户端回退到原有上游地址下载到本地缓存（可配置开关，默认允许回退）；不会反向写入服务器。
  - 客户端缓存可随时清理，重新从服务器获取。
- 未来其他大资源（模型、运行时）沿用 `resources/<category>/...` 目录与同一清单 / 下载接口。

## 10. 模式切换与目录语义

| 切换 | 行为 |
|---|---|
| `local` → `server` | 修改 `mode` 并配置监听地址 / 端口；默认复用 `local/` 数据目录，本机已有会话直接成为中心数据；重启生效 |
| `server` → `local` | 停止 HTTP 监听；若之前复用 `local/`，数据不变；若使用自定义 `server.dataDir`，本地模式回到 `local.dataDir`，自定义目录保留 |
| `local` / `server` → `client` | 本机 `local/`（及自定义数据目录）完全保留作为备份；客户端使用独立 `client/` 缓存；首次连接以服务器配置为准，本机原有配置不再参与运行 |
| `client` → `local` / `server` | 本地原数据目录与其中配置原样恢复；客户端缓存保留，可在再次切回客户端时复用 / 被服务器刷新 |

- 模式切换只在实例配置界面进行，修改后提示重载窗口；应用写入前对 `dataDir` 做可写校验。
- 服务器模式首次启动需要确保 `serverToken` 存在（不存在则生成并展示），客户端首次连接需要填写 `serverUrl` 与访问令牌。
- 需要本机独立配置时切换到本地模式；客户端模式本身不提供配置修改能力，不存在“客户端覆盖服务器配置”的路径。

## 11. 具体模块划分（实现建议）

新增：

| 模块 | 职责 |
|---|---|
| `packages/vscode-extension/src/instance-config.ts` | 读取 / 写入 `instance.json`、生成默认值与 `machineKey`、校验路径与地址、解析当前模式活跃 `dataDir`、初始化目录结构、读写 SecretStorage 令牌 |
| `packages/vscode-extension/src/remote/http-client.ts` | 客户端 HTTP 客户端：Bearer token、超时、ETag / 条件头、错误码映射、JSON / 字节请求 |
| `packages/vscode-extension/src/remote/sync-service.ts` | 客户端连接与同步编排：settings / skills / index 刷新、缓存失效与变更通知、machines 注册、resources 清单获取与离线状态；不包含配置写回 |
| `packages/vscode-extension/src/server/http-server.ts` | 服务器模式内嵌 HTTP 服务：监听、路由分发、鉴权、请求体限制、路径校验、优雅关闭 |
| `packages/vscode-extension/src/server/routes.ts` | 第 7.4 节各 API 实现：只读配置 / 技能 / 资源接口、机器命名空间会话写入接口、注册与语音模型下载管理接口，复用 `SettingsStore` / `SessionStore` 文件格式与原子写工具 |
| `packages/vscode-extension/src/server/archive.ts` | 归档只读扫描与汇总、JSONL 摘要重建 |
| `packages/vscode-extension/src/server/admin/` | `/admin` 静态页面与回放脚本（构建到 `dist/`） |

改造：

| 模块 | 改动 |
|---|---|
| [extension-coordinator.ts](../../packages/vscode-extension/src/extension-coordinator.ts) | 启动读取 `instance.json`、解析活跃 `dataDir`；按模式注入本地 / 远程实现；服务器模式启动 / 关闭 HTTP；客户端模式初始化同步服务，维护在线状态并转发配置变更通知（触发各 store 重新加载与界面刷新） |
| [settings-store.ts](../../packages/vscode-extension/src/settings-store.ts) | 支持外部传入 `dataDir`；客户端模式为只读缓存（`update` 拒绝并抛出明确错误，外部 `refresh` 替换缓存并发出变更事件，不执行旧数据迁移 / 写盘）；本地 / 服务器模式保持直接原子写 |
| [session-store.ts](../../packages/vscode-extension/src/session/store/session-store.ts) | 会话根路径改为 `sessions/<machineKey>/<workspaceKey>`；客户端模式读写通过远程同步层（缓存 + 服务器先写 + 对账）；本地 / 服务器模式保持本地文件实现；缓存初始化不触发远端写或迁移 |
| [config-store.ts](../../packages/vscode-extension/src/config-store.ts) | 接口不变；客户端模式下写操作被 `SettingsStore` 拒绝并透传错误，读操作使用刷新后的缓存 |
| [speech-service.ts](../../packages/vscode-extension/src/speech/speech-service.ts)、[model-download.ts](../../packages/vscode-extension/src/speech/model-download.ts) | 支持资源来源优先级（客户端模式：服务器清单 / 文件 → 上游地址）；资源目录跟随活跃 `dataDir` |
| [skills/manager.ts](../../packages/vscode-extension/src/skills/manager.ts) | 客户端模式从缓存目录扫描，配合技能同步服务刷新清单并响应配置变更通知；扫描规则不变 |

## 12. 安全与隐私

- **传输**：服务端默认只监听 `127.0.0.1`；跨机使用建议绑定内网地址并置于 HTTPS 反向代理或 Tailscale / WireGuard 等可信通道。由于 `settings.json` 中的 API Key 与 SIWC 凭据明文同步（已确认的取舍），不得在可信网络之外使用明文 HTTP；文档与设置界面需明确提示。
- **本机令牌**：客户端 / 服务端访问令牌保存在 VS Code SecretStorage，不写入 `instance.json`、日志、导出内容；服务端在日志中只记录请求方法 / 路径 / 状态码，不记录请求体与 `Authorization` 头。
- **文件权限**：`instance.json`、`settings.json`（含 `secrets` 域）以及客户端缓存中的 `settings.json` 在 POSIX 上尽量设为 `0600`；Windows 依赖用户目录 ACL。
- **路径安全**：所有带路径参数的接口严格校验段格式与解析后目录边界，禁止访问 `dataDir` 之外的文件（包括 `instance.json`、系统文件、`../client` 等）。
- **访问控制**：单用户单令牌；接口层面将客户端写能力限制在 `sessions/<machineKey>/` 的会话数据与注册文件，配置 / 技能不提供客户端写接口，语音模型下载为服务器侧管理接口。拥有令牌即拥有全部读、会话写与归档查看权限；单令牌无法对机器身份做强认证，属于约定与接口级权限边界。
- **客户端只读**：客户端模式下共享配置与技能只存在于本地缓存，实现中没有把配置 / 技能正文写回服务器的代码路径；本地缓存加载不会迁移或回写服务器。
- **管理页**：归档只读（语音模型下载除外）；令牌保存在浏览器会话存储中；页面本身不内嵌任何数据。
- **日志脱敏**：继续遵守 `persistence.md` 的约束，任何日志、错误响应、导出内容不得包含 `secrets` 域内容；服务端错误响应只返回通用错误信息与错误码，内部错误写入本机 Output 日志。

## 13. 错误处理与一致性

- **服务器启动失败**：端口占用 / 地址无效 → 提示并记录日志，本机数据仍可本地使用，界面显示“服务未启动”。
- **客户端离线 / 超时**：读取缓存；会话写操作失败并提示；不修改本地缓存；配置界面保持只读并提示离线；恢复后刷新缓存。
- **配置只读**：客户端模式下任何共享配置修改调用直接拒绝并提示“配置由中心服务器统一管理”，不发送请求、不写本地缓存；界面同步处于只读态。
- **配置 / 技能刷新失败**：保留现有缓存与内存状态，不清空、不写坏；下次刷新重试。
- **索引 ETag 冲突**：仅发生在客户端自身命名空间的 `index.json` 条件写；客户端重新拉取索引并重放本次变化，最多 3 次；仍失败则提示用户重试，不写入脏数据，不产生配置冲突。
- **追加偏移不一致 / 超时**：重新拉取完整会话文件对账，已包含本批数据视为成功并刷新缓存，确认未写入则重试一次，仍失败按现有 `TurnRecorder` 持久化失败策略提示；不产生重复或截断行。
- **部分写入**：沿用现有 `settings.json` 原子写与 JSONL 按行容忍不完整尾行的规则；服务端追加请求单次写入整批 NDJSON，服务端崩溃最多留下不完整末行，由读取逻辑丢弃。
- **不兼容数据目录**：记录警告并在实例配置界面提示用户清空或更换目录，不自动读取或改动目录内已有文件。
- **版本兼容**：API 路径保留 `/api/v1`，响应 `health.apiVersion = 1`；后续不兼容变更递增路径版本；服务端数据文件格式沿用 `settings.json` v4 与会话日志 schema v2。

## 14. 实施顺序与测试

### 14.1 实施阶段

1. **实例配置与统一目录**：`instance.json`、`machineKey` 生成、活跃 `dataDir` 解析与目录初始化、会话 `sessions/<machineKey>/` 路径改造、现有测试适配。
2. **服务器模式**：内嵌 HTTP 服务、鉴权、第 7.4 节只读配置 / 技能 / 资源接口、机器命名空间会话写入接口、注册与语音模型下载管理接口、服务器设置界面与令牌生成、路径与限流安全测试。
3. **客户端模式**：激活连接、只读配置缓存与刷新失效通知、配置界面只读态、技能拉取、会话读写同步与对账、只读离线降级、资源从服务器下载与上游回退。
4. **服务端网页管理页**：`/admin` 静态资源构建、登录、归档列表 / 筛选 / 只读回放 / 导出、语音模型下载入口。

### 14.2 测试建议

- 单元测试：`instance.json` 解析与默认值、`machineKey` 结构与稳定性、活跃 `dataDir` 选择与目录初始化、不兼容目录提示；客户端模式 `SettingsStore.update` 被拒绝且不写缓存、刷新替换缓存并触发变更通知；`skills` manifest 差异与删除清理；会话 index 条件写与 412 重放；追加偏移 409 / 超时对账；路径穿越 / 非法参数；资源清单哈希校验。
- 集成测试：在临时目录启动内嵌服务器（随机端口），模拟服务器模式 + 客户端模式双实例：首次连接同步配置 / 技能、客户端修改配置被拒绝、会话创建 / 追加 / 附件上传 / 重命名 / 删除、409 与超时对账、离线只读、重连刷新。
- 回归测试：现有 `config-store` / `speech-model` / 会话日志测试适配新路径后全部通过；全新空目录首次激活生成 `instance.json` 与统一 `local/` 结构。
- 手动验证：服务器模式在 code-server / Windows VS Code 中启动、`/admin` 查看多机器归档、真实局域网 HTTPS / 反向代理鉴权、移动端浏览器只读复盘。
