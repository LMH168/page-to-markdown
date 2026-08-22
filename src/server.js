// 本文件是生产和本地开发的 HTTP 启动入口，负责读取配置并监听端口。

const { createApp } = require('./app');

const port = Number(process.env.PORT || 3000);
const app = createApp();
const server = app.listen(port, () => {
  console.log(`网址收藏夹已启动：http://localhost:${port}`);
});

/** 处理退出信号，确保 SQLite 连接和 HTTP 服务正常关闭。 */
function shutdown(signal) {
  console.log(`收到 ${signal}，正在关闭服务`);
  server.close(() => {
    app.locals.close();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
