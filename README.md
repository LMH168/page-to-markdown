# page-to-markdown
一个可运行的「网址收藏夹」Web 应用/浏览器插件：用户贴入一个网址即可收藏，并能把该网页的正文提取出来、转成 Markdown 保存，方便日后查阅整理管理。

## 在线预览

[打开在线预览](http://8.138.100.22:3000)（当前为 HTTP 访问，注册需要邀请码）。

## 当前版本

当前实现为多用户 Web 应用 MVP：支持邀请码注册、私有收藏、分类、标签、关键词搜索、正文提取和 Markdown 阅读。搜索框还支持 `tag:AI`、`category:技术开发`、`status:unread`、`is:starred`、`is:pinned` 等结构化条件，以及 `category:"AI / 机器学习"` 这样的带空格分类值。浏览器插件、HTTPS 和自动备份暂不包含在本版本中。生产部署由 Issue #7、Issue #9 的 GitHub Actions、GHCR、Docker Compose 和 ECS self-hosted Runner 流程负责。

## 本地开发

需要 Node.js 20 或更高版本。首次运行前复制 `.env.example` 为 `.env`，设置邀请码和会话密钥，然后安装依赖并启动开发服务：

```bash
npm install
npm run dev
```

默认访问地址为 `http://localhost:3000`。业务数据库和会话数据库分别保存在 `data/app.sqlite` 与 `data/sessions.sqlite`，这两个文件不会提交到 Git。

## 测试

```bash
npm test
```

测试使用本地 HTML fixture 和模拟抓取响应，不依赖真实外网网页。

## ECS 自动部署

合并到 `main` 后，`.github/workflows/deploy.yml` 会运行测试、构建 Docker 镜像并推送到 GHCR，然后由 ECS 上标签为 `page-to-markdown` 的 self-hosted Runner 在本机执行 `deploy/deploy.sh`。部署通过 GitHub 的 HTTPS 长轮询连接回 Actions，不需要开放公网 SSH 22 端口。工作流使用提交 SHA 镜像作为实际部署版本，同时维护 `main` 标签。

### 首次配置 Runner

以下命令在 ECS 上以 `root` 执行。Runner 不应以 root 运行，部署用户只通过 Docker 权限和受限的 systemctl 权限完成更新：

```bash
useradd --create-home --shell /bin/bash actions
usermod -aG docker actions
groupadd --system page-to-markdown || true
usermod -aG page-to-markdown actions
mkdir -p /opt/actions-runner/page-to-markdown
mkdir -p /opt/page-to-markdown-deploy /opt/page-to-markdown/data
chown -R actions:actions /opt/actions-runner/page-to-markdown /opt/page-to-markdown-deploy /opt/page-to-markdown/data
chown root:page-to-markdown /opt/page-to-markdown/.env
chmod 640 /opt/page-to-markdown/.env
chown root:page-to-markdown /opt/page-to-markdown/data
chmod 770 /opt/page-to-markdown/data
```

在 GitHub 仓库的 `Settings -> Actions -> Runners -> New self-hosted runner` 中选择 Linux x64，复制页面提供的下载、解压和配置命令。配置时使用以下标签：

```text
self-hosted, linux, x64, page-to-markdown
```

安装为系统服务并启动：

```bash
cd /opt/actions-runner/page-to-markdown
./svc.sh install actions
./svc.sh start
./svc.sh status
```

为 Runner 配置仅能操作本应用服务的 sudo 权限：

```bash
cat >/etc/sudoers.d/page-to-markdown-actions <<'EOF'
actions ALL=(root) NOPASSWD: /usr/bin/systemctl is-active --quiet page-to-markdown
actions ALL=(root) NOPASSWD: /usr/bin/systemctl disable --now page-to-markdown
actions ALL=(root) NOPASSWD: /usr/bin/systemctl enable --now page-to-markdown
EOF
chmod 440 /etc/sudoers.d/page-to-markdown-actions
visudo -cf /etc/sudoers.d/page-to-markdown-actions
```

服务器还需要准备：

- `/opt/page-to-markdown/.env`：邀请码、Session Secret 等配置，只保存在服务器。
- `/opt/page-to-markdown/data`：SQLite 数据和会话数据库目录，目录组为 `page-to-markdown` 且权限允许 `actions` 用户访问。
- Docker、Docker Compose 和可用的 `curl`。
- ECS 出站 TCP 443：至少能够访问 `github.com`、`api.github.com`、`*.actions.githubusercontent.com` 和 `ghcr.io`；入站不需要开放 22 端口。可用 `curl -I https://api.github.com` 验证。

CentOS 7 已停止维护，系统 `libstdc++` 可能无法运行最新版 Runner。生产环境建议使用仍受支持的 Rocky Linux 或 AlmaLinux；如果暂时不能升级，必须先验证所选 Runner 版本与系统 ABI 兼容，并安排后续升级，不能直接替换系统运行库。

GHCR 镜像公开时不需要额外 Secret；如果改为私有镜像，再配置 `GHCR_READ_TOKEN` 和 `GHCR_USERNAME`。迁移到 self-hosted Runner 后，可以删除旧 SSH 部署使用的 `DEPLOY_HOST`、`DEPLOY_USER`、`DEPLOY_PORT`、`DEPLOY_SSH_KEY` 和 `DEPLOY_KNOWN_HOSTS` Secrets。

首次容器部署会停止原生 `page-to-markdown.service`，改由 Docker 容器占用 3000 端口。Compose 会把服务器数据目录挂载到 `/app/data`，不会覆盖 `.env` 或已有数据库。

### 查看状态与回滚

```bash
docker ps --filter name=page-to-markdown
docker logs -f page-to-markdown
cat /opt/page-to-markdown-deploy/current-image
cat /opt/page-to-markdown-deploy/previous-image
```

回滚时，将 `APP_IMAGE` 设置为 `previous-image` 中的版本，并执行：

```bash
cd /opt/page-to-markdown-deploy
APP_IMAGE=ghcr.io/lmh168/page-to-markdown:sha-提交SHA \
  docker compose --project-name page-to-markdown -f docker-compose.yml up -d --force-recreate app
```

当前服务器仍使用 HTTP，自动部署不会改变 HTTPS、域名或现有 Nginx 站点配置。
