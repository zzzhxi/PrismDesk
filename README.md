# PrismDesk · 创意对话独立工作区

**PrismDesk** 是零第三方依赖的独立多轮图文/视频创意对话桌面与 Web 工作区，基于 Node.js 原生能力与本机 Chrome / Edge / Chromium 运行，支持 **Windows 免安装桌面启动**、**Linux 桌面窗口** 与 **Linux 服务端部署**。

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
├── public/                  # 前端静态资源（全屏对话工作区、账号池/运行记录/媒体库/设置弹窗）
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

### 2. 本地导出目录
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
