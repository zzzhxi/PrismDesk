# PrismDesk Linux 部署指南

## 1. 准备运行环境（Debian / Ubuntu 示例）

1. 安装 **Node.js 20.11+**（`node -v` 确认版本）。
2. 安装 **Chromium**（用于后台 CDP 自动化会话）：

```bash
sudo apt-get update
sudo apt-get install -y chromium fonts-noto-cjk ca-certificates
```

若使用 Google Chrome 或自定义二进制路径，可在 `/etc/prismdesk/prismdesk.env` 中设置：

```ini
PRISMDESK_CHROMIUM=/usr/bin/google-chrome
```

## 2. 放置程序与配置

```bash
sudo useradd --system --home /var/lib/prismdesk --shell /usr/sbin/nologin prismdesk || true
sudo mkdir -p /opt/prismdesk /var/lib/prismdesk /etc/prismdesk
sudo cp -r ./* /opt/prismdesk/
sudo chmod +x /opt/prismdesk/start-linux.sh /opt/prismdesk/start-linux-desktop.sh
sudo cp /opt/prismdesk/deploy/prismdesk.env.example /etc/prismdesk/prismdesk.env
sudo chown -R prismdesk:prismdesk /var/lib/prismdesk
```

编辑 `/etc/prismdesk/prismdesk.env`，公网或局域网访问请务必设置 `PRISMDESK_ACCESS_PASSWORD`；使用 HTTPS 域名时同时配置 `PRISMDESK_PUBLIC_ORIGIN`。

## 3. 注册 systemd 服务

```bash
sudo cp /opt/prismdesk/deploy/prismdesk.service /etc/systemd/system/prismdesk.service
sudo systemctl daemon-reload
sudo systemctl enable --now prismdesk
sudo systemctl status prismdesk
```

## 4. 配置 Nginx 反向代理

- 独立 HTTPS 站点：参考 `deploy/prismdesk-https.conf`
- 独立 HTTP 内网站点：参考 `deploy/prismdesk-http.conf`
- 挂载到现有站点子路径 `/PrismDesk/`：在目标 `server {}` 内 `include` `deploy/prismdesk-subpath.conf`

## 5. Linux 桌面环境直接启动

在带图形界面的 Linux（GNOME / KDE / XFCE）上，直接运行：

```bash
chmod +x start-linux-desktop.sh
./start-linux-desktop.sh
```

如需加入应用菜单，可将 `deploy/prismdesk.desktop` 中的路径替换为实际安装路径后复制到 `~/.local/share/applications/prismdesk.desktop`。