# Phaethon — 本地优先的轻量 AI Agent 桌面应用

Phaethon 是一款用 Electron 构建的跨平台（Linux / Windows）本地 AI Agent 工作台。它连接本机的 **Ollama** 或 **llama.cpp（llama-server）**，让本地模型自主读写文件、执行命令、检索网页，并把每一次工具调用、授权与结果摊开在界面里。所有推理都在本机完成，不需要账号、云端服务或强制联网。

- 运行时零第三方依赖：仅用 Node.js 内置模块 + Electron
- 仅一个开发依赖：`electron`（打包时使用 `electron-builder`）
- 本地 JSON 持久化（配置、会话、任务清单），无数据库、无后台常驻进程、无定时轮询
- 前端为原生 HTML / CSS / ES Module，离线字体 Oswald / Mona Sans / JetBrains Mono
- UI 采用 **Hermes Agent** 的设计语言（官方仓库 `NousResearch/hermes-agent` 的 `apps/desktop/DESIGN.md` 与 `redesign/tokens`）：海军蓝画布、单一品牌电光蓝 `#0000F2`、Oswald Light 标题 / Mona Sans 正文 / JetBrains Mono 信号文字、扁平细线行与按角色划分的小圆角，设计说明见 [`DESIGN.md`](./DESIGN.md)
- 应用图标为太阳战车意象的 Phaethon logo（`build/icon.svg`）；界面内不展示 logo
- 界面图标（logo 除外，且不在界面中显示）全部来自 [IconMCP](https://iconmcp.com/mcp) MCP 服务器的 `get_icon` 工具，可用 `node scripts/fetch-icons.js` 重新拉取

---

## 快速开始

前置：Node.js ≥ 20（开发时使用 22），npm。

```bash
npm install          # 如 Electron 二进制被 npm 脚本策略拦截，可执行 node node_modules/electron/install.js
npm start            # 启动应用
npm test             # 运行 22 个自动化测试（node:test，零测试依赖）
npm run check        # 文件完整性与 JS 语法检查
```

### 连接本地模型

**Ollama**

```bash
ollama serve
ollama pull qwen2.5:7b        # 或任意支持 tools 的本地模型
```

打开 Phaethon → 右上角 `Ollama` 胶囊或左下角设置 → 服务地址默认 `http://127.0.0.1:11434` → 点击「检测并获取模型」→ 选择模型 → 保存。

**llama.cpp**

```bash
llama-server -m /path/to/model.gguf --port 8080 --jinja
```

设置中切换到 `llama.cpp` 标签，地址默认 `http://127.0.0.1:8080`（OpenAI 兼容 `/v1/chat/completions` 接口），检测并选择模型。`--jinja` 用于启用模型的 chat template / tool calling 能力（取决于模型自身支持情况）。

> 应用不内置任何模型权重，也不内置推理引擎；模型参数（Temperature / Top P / Context Length）会传递给对应后端（Ollama 的 `options`，llama.cpp 的 `temperature` / `top_p`）。

---

## 功能概览

### 1. 本地模型适配层

| Provider | 接口 | 流式 | Tool Calling |
|---|---|---|---|
| Ollama | `GET /api/tags`、`POST /api/chat`（NDJSON） | 逐 token 流式 | 原生 `tools` 字段；不支持的模型自动降级 |
| llama.cpp | `GET /health`、`GET /v1/models`、`POST /v1/chat/completions`（SSE） | 逐 token 流式，支持分片拼接的 tool_calls | 原生 `tools` + `tool_choice: auto`；失败自动降级 |

**统一兼容策略**（`src/main/agent/`）：

1. `auto`（默认）：先尝试原生 Tool Calling；若服务返回“模型/模板不支持 tools”类错误，自动切换到**提示协议模式**并记住该模型的能力。
2. `prompt`：强制提示协议。System Prompt 内只附加极简协议说明与工具的一行式签名，模型输出 `<tool_call>{"name":...,"arguments":{...}}</tool_call>`；解析器同时兼容 ```` ```json ```` 代码块、未闭合标签、JSON 数组与多个连续调用，工具结果以 `<tool_result>` 回填。
3. `native`：强制原生模式。

System Prompt 分层且精简：核心身份仅 3 句话，运行时只追加当前工作区/系统/Shell 一行上下文；原生模式下工具说明完全由结构化 `tools` 定义承载，不写进 System Prompt。已有的历史工具输出过长时会按字符预算裁剪，工具结果超过上限自动保留首尾截断。

### 2. Agent 执行引擎

`src/main/agent/engine.js` 实现真正的多轮工具循环：

```
用户任务 → 组装上下文 → 模型流式输出
        → 有 tool_calls？
           ├─ 否 → 保存并结束
           └─ 是 → 校验工具名/参数 schema
                 → 权限检查（工作区/删除/命令/高风险确认）
                 → 执行（超时 + 可中断 + 实时输出）
                 → 重复调用检测 → 结果回填
                 → 继续下一轮（受 maxIterations 限制）
```

- 支持连续多个工具调用、多轮迭代、工具失败/拒绝/参数错误后由模型自行恢复
- `cancel()` 可随时中断流式生成或终止正在运行的子进程树，保留已生成的部分文本
- 相同工具 + 相同参数的调用连续成功 2 次后，第 3 次被阻止并告知模型换方法，避免死循环
- 工具执行超时（默认 60s，可配置）、命令可用 `timeout` 参数单独指定
- 每个事件（流式增量、工具开始/输出/结束、权限请求、任务清单、运行结束）通过 IPC 推送到界面
- 会话每轮落盘（临时文件 + rename 原子写入），意外退出不丢已完成的步骤

### 3. 内置工具（21 个）

| 分组 | 工具 | 说明 |
|---|---|---|
| 文件 | `read_file` | 按行分块读取文本文件，带行号，拒绝二进制 |
| | `create_file` | 创建文件/父目录；覆盖已存在文件需确认 |
| | `edit_file` | 精确文本替换，多处匹配需 `replace_all` |
| | `delete_file` | 删除文件，始终需要用户确认 |
| | `move_file` | 重命名/移动，覆盖目标需确认 |
| | `make_dir` | 递归创建目录 |
| | `list_dir` | 目录树（深度 1–4，条数上限） |
| | `search_files` | 按 glob 查找文件 |
| | `grep_files` | 正则检索文件内容，跳过二进制/大文件 |
| | `replace_in_files` | 跨文件替换，可 `dry_run` 预览，写入前确认 |
| | `batch_files` | 批量 create/write/delete/rename/mkdir，破坏性操作合并确认一次 |
| 命令 | `run_command` | Linux 默认 bash，Windows 默认 PowerShell，可选 cmd/bash/sh/zsh；返回退出码与流式 stdout/stderr；支持后台运行与超时 |
| | `manage_process` | 列出/查看输出/终止由应用启动的后台进程 |
| 网页 | `web_search` | 可配置 DuckDuckGo、DuckDuckGo Tor `.onion` 或自建 SearXNG，返回标题/链接/摘要 |
| | `fetch_page` | 抓取网页并提取正文（去脚本/样式/导航，解码实体），支持经本地代理访问 `.onion` |
| | `http_request` | 通用 HTTP 请求（GET/POST/PUT/PATCH/DELETE/HEAD），支持 `.onion` |
| 基础 | `system_info` | 系统/CPU/内存/运行时/工作区信息 |
| | `current_time` | 当前时间（支持 IANA 时区） |
| | `json_process` | JSON 解析校验、点路径查询、格式化 |
| | `update_todos` | 维护任务进度清单，实时显示在右侧检查器 |

联网工具与命令执行可在设置中整体开关；关闭后模型的工具列表中不会出现对应工具。联网工具默认开启，纯本地场景可一键关闭。

#### Tor / `.onion` 支持

- 在 **设置 → 工具能力 → 本地代理（Tor）** 填写本地代理地址，支持 `socks5://127.0.0.1:9050`（Tor 默认）与 `http://127.0.0.1:8118`（Privoxy 等 HTTP 代理），也支持 `socks5://user:pass@host:port` 认证；只写 `host:port` 时默认按 SOCKS5 处理。
- 访问 `.onion` 域名时会自动通过该代理（SOCKS5 以域名方式交给 Tor 解析，不在本地做 DNS），无需开启全局代理；未配置代理时返回明确提示。
- 勾选「所有网页请求均经代理」后，普通网页与搜索请求也全部走代理（Tor 出口）。
- 搜索引擎新增「DuckDuckGo（Tor .onion）」，通过官方洋葱地址搜索；SearXNG 地址也可以直接填写 `.onion` 服务。
- 请求层为自实现的最小 HTTP(S) 客户端（`src/main/tools/net.js`，零第三方依赖），支持 SOCKS5 / HTTP CONNECT、重定向逐跳选择路由、HTTPS 隧道、超时与取消；`.onion` 的 HTTPS 跳过证书校验（v3 洋葱地址本身已完成服务端认证）。

### 4. 界面

- 三栏工作台：Hermes 风格侧栏（Oswald 字标 + 新任务 + 会话 + 工作区）、中央对话流（右对齐用户气泡 + 无头像助手正文 + 带编号的工具行）、右侧运行检查器（步骤、任务清单、环境）
- 扁平无嵌套卡片、细线分隔、按角色划分圆角（控件 3px / 卡片 4px / 对话面 6px / 浮层 8px），浮动 composer 与对话框使用细描边 + 柔和投影
- 明暗主题遵循 Hermes Portal：亮色 `#F2F2F2` 画布 + 白色面板，暗色海军蓝 `#07071A` 画布 + `#0E0E23` 舞台 + `#0D0D1E` 浮层
- 工具步骤可展开查看参数与输出（流式追加、可复制），失败自动展开，成功自动收拢
- 授权对话框展示风险标题、具体路径/命令、工作目录提示；支持仅本次允许、本会话允许（仅命令）
- 明暗主题、跟随系统；响应式隐藏右侧面板；完整键盘焦点样式与 `prefers-reduced-motion` 支持
- 浏览器窗口启用 `contextIsolation` + `sandbox`，关闭 `nodeIntegration`，CSP 禁止渲染进程联网与内联脚本，所有工具在 Main Process 执行

---

## 安全模型

- **工作区隔离**：所有文件路径先解析（支持 `~`），再同时做词法检查与最近存在祖先的 `realpath` 检查，阻止 `..` 穿越与符号链接逃逸；工作区外读写必须逐次授权。
- **高风险确认**：删除文件（无论内外）、覆盖文件、覆盖移动目标、批量替换、批量破坏性操作、工作区外访问均强制弹窗确认。
- **命令权限**：`每次询问`（默认，可在提示框选择“本会话允许命令执行”）、`仅允许匹配的命令`（每行一条正则；不匹配则逐次询问，不继承会话授权）、`自动允许`。
- **进程控制**：子进程以独立进程组启动（Linux 使用 `-pid` 信号组，Windows 使用 `taskkill /T /F`），取消任务/超时/退出应用时清理；后台进程可手动终止。
- **参数与注入防护**：工具参数经 JSON Schema 类型/必填/多余字段校验；路径拒绝 NUL 字节；`http_request`/`fetch_page` 仅允许 http/https 且限制响应大小与超时；shell 以参数数组传参，不拼接应用侧字符串。
- **Electron 加固**：`contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`、禁用新窗口与导航、拒绝所有权限请求（摄像头等）、IPC 走白名单预加载桥。

---

## 项目结构

```
phaethon/
├── package.json            # 零运行时依赖；electron-builder 打包配置
├── README.md
├── DESIGN.md               # Hermes Agent 风格设计系统与 token 说明
├── build/icon.svg|icon.png|icon.ico  # 太阳战车 logo 源文件与多尺寸应用图标
├── src/
│   ├── main/
│   │   ├── main.js         # 窗口、IPC、安全策略、生命周期
│   │   ├── preload.js      # contextBridge 白名单 API
│   │   ├── config.js       # 配置合并与 JSON 持久化
│   │   ├── store.js        # 会话持久化（index + 单会话文件）
│   │   ├── permissions.js  # 工作区/命令/风险授权
│   │   ├── errors.js
│   │   ├── providers/      # base / ollama / llamacpp / index(ProviderHub)
│   │   ├── agent/          # engine / prompts / toolcall(兼容解析)
│   │   └── tools/          # registry / files / shell / web / net / system / index
│   └── renderer/
│       ├── index.html      # 布局、SVG 符号、设置与授权对话框
│       ├── styles.css      # Design System（变量、组件、明暗主题）
│       ├── app.js          # 状态、事件流渲染、设置、权限交互
│       ├── markdown.js     # 无依赖安全 Markdown 渲染
│       └── assets/fonts/   # 离线 Oswald / Mona Sans / JetBrains Mono (OFL)
├── scripts/
│   ├── check.js
│   ├── fetch-icons.js      # 从 IconMCP 重新拉取界面图标符号表
│   ├── mock-ollama.js      # 演示/截图用脚本化 Ollama 服务
│   └── ui-e2e.js           # Electron 界面端到端截图脚本
└── test/                   # 22 个 node:test 用例
```

数据目录（Linux：`~/.config/Phaethon`，Windows：`%APPDATA%/Phaethon`；可用 `PHAETHON_USER_DATA` 覆盖）：

```
config.json
conversations/index.json
conversations/<uuid>.json     # messages / todos / 标题 / 时间
workspace/                    # 默认工作区目录
```

---

## 验证与测试

```bash
npm test        # 22 pass
npm run check
```

覆盖内容：

- 配置合并与持久化、会话 CRUD
- 权限：越权读取、`..` 穿越、符号链接逃逸、删除确认、命令询问/会话授权/允许列表不绕过
- 全部文件工具、批量操作、参数校验、路径穿越拒绝
- Shell：流式输出、退出码、超时杀进程、后台进程输出/列表/终止、Windows(PowerShell/CMD)/Linux(Bash/sh) Shell 解析
- 网页工具：本地 HTTP 服务验证页面正文提取、HTTP 请求、SearXNG 搜索、工具禁用\n- Tor 代理：模拟 SOCKS5 / HTTP CONNECT 代理验证 `.onion` 页面抓取、重定向、POST、onion 搜索、认证与 proxyAll
- 提示协议解析器：标签、代码块、未闭合标签、JSON 数组
- Provider：Ollama NDJSON 流与工具调用、llama.cpp SSE 分片工具参数拼接、探测与错误提示
- Agent 引擎端到端（真实 HTTP 模拟服务）：多步原生工具循环与落盘、模型不支持 tools 时自动降级提示协议并记忆、权限拒绝/未知工具/缺参后的恢复、重复调用拦截、流式中断并保留部分输出、最大步数限制、连接失败提示

界面端到端验证（Linux 无头环境示例）：

```bash
node scripts/mock-ollama.js &          # 端口 11435 的脚本化演示服务
rm -rf /tmp/phaethon-e2e
PHAETHON_USER_DATA=/tmp/phaethon-e2e PHAETHON_E2E="$PWD/scripts/ui-e2e.js" \
  xvfb-run -a -s "-screen 0 1440x1000x24" \
  npx electron --no-sandbox --disable-gpu .
# 截图输出到 screenshots/
```

该脚本实际驱动界面完成了：连接模型服务、明暗主题切换、打开设置、发送任务、创建文件、更新任务清单、弹出命令授权并允许、执行 `ls -la`、汇总回复、展开步骤输出、新建会话简单对话。

---

## 跨平台说明

| 方面 | Linux | Windows |
|---|---|---|
| 默认 Shell | `/bin/bash -c`（可选 sh / zsh） | `powershell.exe -NoProfile -NonInteractive -Command`（可选 cmd，强制 UTF-8 输出） |
| 进程树终止 | 进程组 `kill(-pid)`，SIGTERM → SIGKILL | `taskkill /pid <pid> /T /F` |
| 路径 | `node:path` 解析；`realpath` 防符号链接逃逸 | 同样逻辑，兼容反斜杠与盘符 |
| 字体回退 | PingFang / Noto Sans CJK | Microsoft YaHei / system-ui |
| 菜单/窗口 | 无边框自定义顶栏内容，原生窗口框保证 WM 兼容 | 同左，`autoHideMenuBar` |

开发过程中所有平台差异集中在 `src/main/tools/shell.js`、`permissions.js` 与 `platform` 字段，无平台专属运行时依赖。

---

## 打包

```bash
npm run dist:linux    # dist/Phaethon-<version>-x86_64.AppImage 与 .deb
npm run dist:win      # dist/Phaethon Setup <version>.exe（NSIS）
npm run dist          # 当前平台默认目标
```

- 打包配置位于 `package.json` 的 `build` 字段：
  - `files`: 仅打包 `src/**/*` 与 `package.json`，asar 开启
  - Linux：AppImage + deb，分类 Development，图标 `build/icon.png`
  - Windows：NSIS 安装包（可选安装目录、非管理员安装），图标 `build/icon.ico`
- 在 Linux 上交叉构建 Windows 安装包需要安装 Wine；推荐在对应平台或 CI 上分别执行 `npm run dist:linux` / `npm run dist:win`。
- 应用图标为太阳战车意象的 Phaethon logo：`build/icon.svg` 源文件、多尺寸 `icon.ico`（16–256）与 512px `icon.png`；界面中不出现 logo。界面图标全部由 `https://iconmcp.com/mcp` 获取。应用不包含模型文件或推理引擎，因此安装包仅包含 Electron 运行时与约 200 KB 的应用代码。
- 卸载：Linux 删除 AppImage / `sudo apt remove phaethon`（deb），用户数据在 `~/.config/Phaethon` 可手动删除；Windows 通过「应用和功能」卸载 Phaethon，用户数据位于 `%APPDATA%/Phaethon`。

---

## 设计取舍与已知边界

- 本地存储选择 JSON 文件而非 SQLite：避免 `better-sqlite3` 等原生模块带来的编译、ABI 与安装包体积问题；会话与配置均为小体量、单用户、低写入频率，原子写足够可靠。
- 不引入前端框架与打包器：渲染进程直接加载 ES Module 与本地字体，启动无构建步骤，内存占用低。
- 网页正文提取为轻量规则实现（去脚本/导航/样式 + 实体解码），对强 JS 渲染或复杂排版页面可能不如专用 Readability 库完整，但无额外依赖且结果可预期。
- 覆盖文件写入前的 `confirm` 审批不区分文件大小，统一按高风险确认处理。
- 模型是否真正支持 tools 取决于具体模型与 chat template；`auto` 模式在服务返回明确的不支持错误时降级到提示协议，仍建议使用支持工具调用的 instruct 模型以获得更稳定的结果。
