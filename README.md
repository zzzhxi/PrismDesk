# PrismDesk

> **基于 Muse（`muse.ai`）逆向封装的独立多轮图文/视频创意对话工作台 · 零第三方依赖 · 桌面与服务端双形态**

**PrismDesk** 是一个面向 **[Muse](https://muse.ai/)** 逆向封装的独立桌面与 Web 创意工作区，基于原生 Node.js（20.11+）与本地 Chrome / Edge CDP 自动化驱动 **Muse** 完成文生图、文生视频与多轮上下文连续创作。整个项目**不依赖任何第三方 npm 包（无 `node_modules`）**，既可作为 Windows 免安装绿色桌面应用双击即用，也可部署在 Linux 服务器上配合 Nginx 长期运行。

## 核心特性

- **驱动 Muse 进行多轮图文与视频创作**
  - 通过本地无头浏览器 CDP 对接 `muse.ai`，支持文生图、文生视频与多轮上下文追问，同时支持上传参考文件（格式以 Muse 支持为准，单文件 ≤40 MB、视频 ≤120 秒）并自动下载保存 Muse 回复的文件与媒体附件。
  - 生成结果支持灯箱大图预览、一键**「作参考」**继续基于 Muse 二创，以及一键**「保存到导出目录」**（支持自定义本地路径）。
- **可复用的 Muse 技能库**
  - 支持 ZIP、文件夹和纯文本导入，输入 `/` 即可选用；共享技能可附可展开的使用说明。旧版浏览器记忆卡不再作为入口，快捷提示词仍可用。
- **Muse 多账号池、自动保活与官网额度调度**
  - 配套 Chrome/Edge 扩展（`extension/`，Manifest V3），一键导出当前登录的 `muse.ai` 会话 Cookie（含 `HttpOnly`），支持单条、批量文本及 `accounts.json` 导入。
  - 内置后台自动保活（定时刷新 Muse 会话与唤醒 VM、保存轮换 Cookie）与空闲自动检测 Muse 官网额度，配合额度耗尽冷却隔离与可配置并发调度，减少人工切号与掉线中断。
- **桌面免安装与 Linux 服务端双运行形态**
  - **桌面应用模式**：自动拉起本地服务并打开无地址栏独立窗口（`--app=`），支持 Windows 无黑框双击启动（`PrismDesk.vbs`）及放入 `runtime\node.exe` 实现免安装便携分发，关闭窗口自动回收后台服务。
  - **服务端部署模式**：提供开箱可用的 `systemd` 服务与 Nginx（HTTP / HTTPS / 子路径反代）部署模板，支持从现有 LumaVision 数据目录平滑迁移账号池与历史对话。
- **数据本地隔离与访问保护**
  - 对话记录、媒体库、账号池与浏览器配置全部保存在本地 `data/`（支持 `PRISMDESK_STORAGE_ROOT` 自定义目录），本地单机使用免登录，对外部署请通过 `PRISMDESK_ACCESS_PASSWORD` 配置访问密码，并启用 HTTPS。通过验证的访问者共用同一个工作区。

## 目录结构

```text
PrismDesk/
├── server.mjs               # HTTP 服务端入口（默认监听 127.0.0.1:5178）
├── desktop.mjs              # 桌面应用启动器（拉起本地服务 + 无地址栏独立应用窗口）
├── PrismDesk.vbs            # Windows 无黑框双击启动入口
├── PrismDesk.cmd            # Windows 控制台启动入口
├── start-server.cmd         # Windows 纯服务端模式启动入口
├── start-linux.sh           # Linux 服务端启动脚本
├── start-linux-desktop.sh   # Linux 桌面窗口启动脚本
├── lib/                     # 零依赖后端引擎、账号池、CDP 驱动、导出与鉴权模块
├── public/                  # 前端静态资源（对话工作区、技能库、账号池、运行记录、媒体库与设置）
├── extension/               # 配套 Chrome/Edge Cookie 导出扩展
├── deploy/                  # Linux systemd、Nginx（HTTP/HTTPS/子路径）与 .desktop 模板
└── tests/                   # node:test 自动化回归测试
```

---

## 快速开始（Windows 免安装桌面版）

### 前置条件
- **Windows 10/11**（已自带 Microsoft Edge，或已安装 Google Chrome）
- **Node.js 20.11+**（以下两种方式任选其一）：
  1. 系统已安装 Node.js 20.11+；
  2. **完全免安装绿色分发**：下载 Node.js Windows 绿色压缩包，将 `node.exe` 放入本目录下的 `runtime\node.exe`，即可把整个 `PrismDesk` 文件夹拷到任意无 Node 环境的 Windows 电脑上直接双击使用。

### 启动方式
- **无黑框桌面窗口（推荐）**：直接双击 `PrismDesk.vbs`。
- **带终端日志桌面窗口**：双击 `PrismDesk.cmd`，或运行 `npm run desktop`。
- **仅启动本地网页服务**：双击 `start-server.cmd`，或运行 `npm start`，随后在浏览器访问 `http://127.0.0.1:5178`。

> 桌面版会自动检测是否已有实例运行，避免重复启动；关闭应用窗口时会自动清理后台无头浏览器并退出本地服务。

---

## Linux 使用与服务端部署

### 1. Linux 桌面直接运行

确保系统已安装 `node`（20.11+）以及 `chromium` 或 `google-chrome`：

```bash
chmod +x start-linux-desktop.sh start-linux.sh
./start-linux-desktop.sh
```

### 2. Linux 服务端运行

```bash
# 本地回环免登录运行
./start-linux.sh

# 若需局域网/公网访问，建议配置访问密码并监听回环配合 Nginx 反代
PRISMDESK_ACCESS_PASSWORD="your-strong-password" ./start-linux.sh
```

完整的 Debian/Ubuntu `chromium` 安装、`systemd` 守护进程及 `Nginx` 配置（独立域名与 `/PrismDesk/` 子路径）请参阅 [deploy/README.md](deploy/README.md)。

---

## 核心使用说明

### 1. 导入账号 Cookie
1. 在 Chrome / Edge 打开 `chrome://extensions`（或 `edge://extensions`），开启「开发者模式」，点击「加载已解压的扩展程序」，选择本目录下的 `extension/` 文件夹。
2. 在浏览器登录上游网站后，点击扩展图标复制 Cookie（需包含 `hatch_sess`）。
3. 在 PrismDesk 顶部点击 **账号池**，选择「单条 Cookie」、「批量文本」或「导入 `accounts.json`」即可开始对话。

### 2. 技能库与快捷提示词
- 在输入框上方点 **技能**，导入含 `SKILL.md` 的 ZIP、文件夹或纯文本。每个包最多 100 个文件，压缩文件不超过 20 MiB，解压总计不超过 40 MiB。导入会规范化元数据，仅保留 `name`、`slug`、`category` 和 `description`，需要保真时请保留原件。
- 输入 `/` 选择技能，或在技能库点 **本轮附带**。每轮最多 3 个，发送时会把技能正文和必要的附件交给 Muse，不在本机执行包内脚本。请先检查内容，避免包含密钥或隐私数据。快捷提示词只填入可编辑文本，保存在当前浏览器。
- **工作区共享技能**可单独填写最多 4,000 字符的使用说明。说明可展开查看，不写入 ZIP，也不随技能发送给 Muse。更新已有技能时会检查版本，旧页面发生冲突时请刷新后重试。
- PrismDesk 使用**单一工作区管理员身份**，访问密码不是多用户隔离。同一实例的访问者都能管理、查看和下载「我的技能」和「工作区共享技能」。只向可信人员开放。技能存储在 `<数据目录>/muse-chat/skills/`。

### 3. 对话与设置
- 可搜索对话或当前消息、复用历史提示词，或用 **续聊** 把上下文摘要填入新对话，确认后再发送。可选开启浏览器完成通知。
- **设置** 中可开启新会话首轮隔离提示（仅作为提示，不保证隔离）及低风险工具单次自动授权，两项默认关闭。未知或高风险请求不会被自动批准。
- 账号池会区分额度周期、账号状态与会话更新。已有扩展仍保留原访问范围，后台导入时会校验适用域、路径和有效期。

### 4. 本地导出目录
- 对话生成的图片与视频除支持直接点击 **下载** 外，还可点击 **保存到导出目录**，一键导出到本地文件夹（默认位于 `<数据目录>/exports/`，可在顶部 **设置** 中修改为任意本机路径）。

---

## 环境变量说明

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `PRISMDESK_STORAGE_ROOT` | `./data` | 数据、账号池、媒体库与默认导出目录存储位置 |
| `PRISMDESK_HOST` / `HOST` | `127.0.0.1` | 服务端模式监听地址 |
| `PRISMDESK_PORT` / `PORT` | `5178` | 服务端模式监听端口 |
| `PRISMDESK_DESKTOP_PORT` | `0`（随机空闲端口） | 桌面模式监听端口 |
| `PRISMDESK_ACCESS_PASSWORD` | 空（本地免登录） | 设置后开启密码登录保护（HttpOnly Cookie 会话） |
| `PRISMDESK_PUBLIC_ORIGIN` | 空 | 公网 HTTPS 部署时的完整来源（如 `https://prismdesk.example.com`），开启后设置 `Secure` Cookie 并校验同源 |
| `PRISMDESK_CHROMIUM` | 自动探测 | 后台无头浏览器可执行文件路径 |
| `PRISMDESK_DESKTOP_BROWSER` | 自动探测 | 桌面模式 `--app=` 独立窗口浏览器路径 |
| `PRISMDESK_OWNER_ID` | 默认固定工作区 ID | 迁移既有 `user-<uuid>` 历史对话目录时使用 |

---

## 自检与测试

```bash
npm run check   # 语法检查全部服务端与前端 ESM 模块
npm test        # 运行隔离临时存储下的回归测试套件
```

本次同步了 LumaVision Muse 模块 `b958c50..4afe4ed` 的增量更新。明确补发时会为延迟出现的附件留出等待时间；同一轮中重复出现的相同视频只保存和计量一次。正文中的文件控件以「【Muse 附件】」标记，文件读取失败时仍保留其余回复。PrismDesk 保留独立启动、单工作区、访问密码、本地导出及原浏览器扩展，不依赖 LumaVision 的画廊、创作台或用户系统。

测试使用临时目录和模拟 Muse，不消耗真实额度；浏览器用例找不到兼容的 Chromium 时会跳过。维护约定见 [AGENTS.md](AGENTS.md)。
