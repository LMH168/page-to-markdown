# page-to-markdown
一个可运行的「网址收藏夹」Web 应用/浏览器插件：用户贴入一个网址即可收藏，并能把该网页的正文提取出来、转成 Markdown 保存，方便日后查阅整理管理。

## 当前版本

当前实现为多用户 Web 应用 MVP：支持邀请码注册、私有收藏、分类、标签、关键词搜索、正文提取和 Markdown 阅读。浏览器插件、正式服务器部署、HTTPS 和自动备份暂不包含在本版本中。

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
