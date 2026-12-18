const cookieParser = require('cookie-parser');
const cors = require('cors');
const express = require('express');
const helmet = require('helmet');
const { env } = require('./utils/env');
const { logger } = require('./utils/logger');
const { closeConnections } = require('./utils/connections');
const { createSocketServer } = require('./utils/socket');
const requestId = require('./middlewares/requestId');
const httpLogger = require('./middlewares/httpLogger');
const notFound = require('./middlewares/notFound');
const errorHandler = require('./middlewares/errorHandler');
const routes = require('./routes');
const webhookRoutes = require('./routes/webhooks.routes');
const setupRoutes = require('./routes/setup.routes');

function createApp() {
  const app = express();

  app.disable('x-powered-by');
  // Which proxies to trust for the client IP (rate limits, audit log): Nginx on the same host by
  // default; on Render, the number of proxy hops in front of the app.
  app.set('trust proxy', env.TRUST_PROXY);

  app.use(requestId);
  app.use(httpLogger);
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })
  );
  // Only the portal's own frontend may call the API from a browser.
  const allowedOrigins = [
    env.APP_URL,
    'https://portalops.online',
    'https://www.portalops.online',
    'http://portalops.online',
    'http://www.portalops.online',
    'https://deploy.travaiq.com',
    'http://localhost:5173',
    'http://localhost:3000',
    'http://101-php-01.fmdqgroup.com',
    'https://101-php-01.fmdqgroup.com',
  ].filter(Boolean);

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes(origin)) {
          return callback(null, true);
        }
        return callback(null, false);
      },
      credentials: true,
      exposedHeaders: ['X-CSRF-Token', 'X-Request-Id'],
    })
  );
  app.use(cookieParser());

  // Webhooks need the exact raw body to check the signature, so they come before express.json().
  app.use('/api/v1/webhooks', express.raw({ type: 'application/json', limit: '1mb' }), webhookRoutes);

  // SQL dumps for import-sql can be large; every other request stays at 1 MB.
  // (A body parsed here is skipped by the 1 MB parser below.)
  app.use('/api/v1/targets/:id/import-sql', express.json({ limit: '100mb' }));
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));

  // BYOS Zero-Friction 1-Line Setup Script routes (no CSRF or session cookies needed)
  app.use('/setup', setupRoutes);
  app.use('/api/v1/setup', setupRoutes);

  app.use('/api/v1', routes);

  // Root ping endpoint for load balancer & deployment health checks
  app.get('/', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'PortalOps Control Plane API',
      version: '0.1.0',
      timestamp: new Date().toISOString(),
    });
  });

  app.use(notFound);
  app.use(errorHandler);

  return app;
}

function start() {
  // Database migrations are applied during deployment (postDeploy).
  // Only run inside start() if explicitly requested via AUTO_MIGRATE=true to prevent
  // heavy child-process spawning and timeouts on resource-constrained hosts.
  if (process.env.AUTO_MIGRATE === 'true') {
    try {
      const { execSync } = require('child_process');
      logger.info('Applying database migrations (prisma migrate deploy)...');
      execSync('npx prisma migrate deploy', { stdio: 'inherit', env: process.env });
      logger.info('Database migrations verified successfully.');
    } catch (migErr) {
      logger.warn({ err: migErr.message }, 'Startup migration check notice');
    }
  }

  const fs = require('fs');
  const socketPath = process.env.SOCKET_PATH;
  if (socketPath) {
    try {
      fs.unlinkSync(socketPath);
    } catch (_) {}
  }

  const listenTarget = socketPath || env.PORT;

  const server = createApp().listen(listenTarget, (err) => {
    if (err) {
      logger.fatal({ err }, 'API failed to start');
      process.exit(1);
    }
    if (socketPath) {
      try {
        fs.chmodSync(socketPath, 0o777);
      } catch (_) {}
      logger.info(`API listening on UNIX socket ${socketPath}`);
    } else {
      logger.info(`API listening on http://localhost:${env.PORT}`);
    }
  });
  const sockets = createSocketServer(server);

  // Website analytics: download or refresh the IP → location database in the background.
  require('./utils/geoip').scheduleUpdates();

  // One process for API and worker, for hosts without background workers.
  // Resilient: worker warning should never crash-loop the HTTP API server.
  let worker = null;
  if (env.WORKER_IN_PROCESS) {
    try {
      worker = require('./worker');
      worker.startWorker().catch((err) => {
        logger.warn({ err: err.message }, 'background worker unavailable or waiting for redis; API server remains online');
      });
    } catch (err) {
      logger.warn({ err: err.message }, 'worker module failed to load');
    }
  }

  const shutdown = (signal) => {
    logger.info(`${signal} received, shutting down`);
    setTimeout(() => process.exit(1), 10_000).unref();
    sockets.close();
    if (socketPath) {
      try {
        fs.unlinkSync(socketPath);
      } catch (_) {}
    }
    server.close(async () => {
      await worker?.stopWorker();
      await closeConnections();
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

// `node index.js` starts the server; tests require this file and use createApp() directly.
if (require.main === module) start();

module.exports = { createApp };
