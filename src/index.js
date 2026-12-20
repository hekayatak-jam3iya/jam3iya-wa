import http from 'node:http';
import { config, assertConfig } from './config.js';
import { WaService } from './wa.js';
import { createApp } from './http.js';

const log = (...args) => console.log(new Date().toISOString(), ...args);

const problems = assertConfig(config);
if (problems.length) {
  log(`config problems: ${problems.join('; ')}`);
  if (!config.apiToken) {
    log('refusing to start without WA_API_TOKEN');
    process.exit(1);
  }
}

const wa = new WaService(config, log);
const { app } = createApp({ wa, cfg: config, log });
const server = http.createServer(app);

server.listen(config.port, () => {
  log(`listening on :${config.port} · phone ${config.phone} · auth store ${config.authStore}`);
  wa.start().catch((err) => log(`wa start failed: ${err.message}`));
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log(`${sig}: shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
