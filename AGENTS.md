# AGENTS.md

## 项目边界

- PrismDesk 是独立的 Muse 桌面与 Web 工作区。使用 Node.js 20.11+、原生 ESM 和 `node:test`，不引入第三方 npm 依赖。
- `server.mjs` 是 HTTP 入口，`desktop.mjs` 管理桌面窗口及本地服务；后端在 `lib/`，前端在 `public/`，浏览器扩展在 `extension/`，部署模板在 `deploy/`。
- 上游 LumaVision Muse 同步到 `b958c50`。后续做增量移植，不直接覆盖整个仓库。保留 PrismDesk 的单工作区权限、本地导出、桌面启动、浏览器扩展权限和 `/PrismDesk/` 子路径支持。不引入 LumaVision 的画廊或多用户系统。

## 修改与验证

- 访问密码仅保护单个工作区，不提供多用户隔离；不要将「我的技能」或「共享技能」描述为同一实例内的权限边界。
- 技能正文与必要附件仅随用户明确发起的请求传给 Muse。公开使用说明只供界面展示，不写入包或发送给 Muse；不执行技能包内的脚本。
- 修改 API 或资源路径时，同时验证根路径和 `/PrismDesk/` 子路径；界面修改检查窄屏下账号、设置和锁定按钮仍可操作。
- 提交前运行 `npm run check`、`npm test` 和 `git diff --check`。测试使用临时数据目录和模拟 Muse；缺少兼容 Chromium 时，报告浏览器用例的跳过数量。未经明确授权，不连接真实 Muse、不消耗额度。
- 不提交 `data/`、`runtime/`、`.env`、真实 Cookie、导出内容、测试输出或本地工作日志。部署指令和变量示例可公开，实际密码与主机配置只保留在部署环境。只在收到明确要求时推送或部署。
