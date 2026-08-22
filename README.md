# page-to-markdown
一个可运行的「网址收藏夹」Web 应用/浏览器插件：用户贴入一个网址即可收藏，并能把该网页的正文提取出来、转成 Markdown 保存，方便日后查阅整理管理。

## 当前版本

当前实现为多用户 Web 应用 MVP：支持邀请码注册、私有收藏、分类、标签、关键词搜索、正文提取和 Markdown 阅读。浏览器插件、HTTPS 和自动备份暂不包含在本版本中。生产部署由 Issue #7 的 GitHub Actions、GHCR 和 Docker Compose 流程负责。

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

合并到 `main` 后，`.github/workflows/deploy.yml` 会依次运行测试、构建 Docker 镜像、推送到 GHCR，并通过 SSH 更新 ECS。工作流使用提交 SHA 镜像作为实际部署版本，同时维护 `main` 标签。

### 首次配置

GitHub 仓库需要配置以下 Secrets：

- `DEPLOY_HOST`：服务器地址，例如 `8.138.100.22`。
- `DEPLOY_USER`：部署用户。建议使用仅用于部署的用户；当前服务器也可以先使用 `root` 完成迁移。
- `DEPLOY_PORT`：SSH 端口，不填时使用 `22`。
- `DEPLOY_SSH_KEY`：部署用户的私钥。
- `DEPLOY_KNOWN_HOSTS`：经过人工核验的服务器 SSH host key。
- `GHCR_READ_TOKEN`：服务器拉取私有 GHCR 镜像的只读 Token；将镜像设为公开时可以不配置。

服务器需要准备：

- `/opt/page-to-markdown/.env`：邀请码、Session Secret 等配置，只保存在服务器。
- `/opt/page-to-markdown/data`：SQLite 数据和会话数据库目录。
- Docker、Docker Compose、SSH 和可用的 `curl`。

首次部署会自动停止原生 `page-to-markdown.service`，改由 Docker 容器占用 3000 端口。Compose 会把服务器数据目录挂载到 `/app/data`，不会覆盖 `.env` 或已有数据库。

### 查看状态与回滚

```bash
ssh root@8.138.100.22 'docker ps --filter name=page-to-markdown'
ssh root@8.138.100.22 'docker logs -f page-to-markdown'
ssh root@8.138.100.22 'cat /opt/page-to-markdown-deploy/current-image'
ssh root@8.138.100.22 'cat /opt/page-to-markdown-deploy/previous-image'
```

回滚时，将 `APP_IMAGE` 设置为 `previous-image` 中的版本，并执行：

```bash
cd /opt/page-to-markdown-deploy
APP_IMAGE=ghcr.io/lmh168/page-to-markdown:sha-提交SHA \
  docker compose --project-name page-to-markdown -f docker-compose.yml up -d --force-recreate app
```

当前服务器仍使用 HTTP，自动部署不会改变 HTTPS、域名或现有 Nginx 站点配置。
