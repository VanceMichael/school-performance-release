import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer } from './server.mjs';

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const stateDirectory = process.env.STATE_DIR || '/tmp/school-performance-release-state';
  const vendorUrl = process.env.VENDOR_URL || null;
  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || '0.0.0.0';
  const { server, app } = await createServer({ stateDirectory, vendorUrl, port, host });

  // 可选：到期撤回后的下架跟踪自动轮询（毫秒），默认关闭；置 0 或不设则只人工触发。
  const sweepIntervalMs = Number(process.env.TAKEDOWN_SWEEP_MS || 0);
  let timer = null;
  if (vendorUrl && sweepIntervalMs > 0) {
    timer = setInterval(() => {
      app.runTakedownSweep().catch(error => console.error(JSON.stringify({ error: 'takedown_sweep_failed', code: error.code })));
    }, sweepIntervalMs);
    timer.unref();
  }

  const shutdown = () => {
    if (timer) clearInterval(timer);
    server.close(() => process.exit(0));
    server.closeAllConnections();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  console.log(JSON.stringify({
    message: '学生展演业务服务已启动',
    address: server.address(),
    vendorConfigured: Boolean(vendorUrl),
    takedownSweepMs: sweepIntervalMs || null,
  }));
}
