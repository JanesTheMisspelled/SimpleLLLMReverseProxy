const express = require('express');
const path = require('path');
const config = require('./config');
const healthChecker = require('./health');
const modelsAggregator = require('./models');
const proxy = require('./proxy');
const tracker = require('./tracker');
const logger = require('./utils/logger');

const app = express();
const PORT = config.serverPort;

const DASHBOARD_ASSETS = ['/', '/index.html', '/dashboard.css', '/dashboard.js', '/favicon.ico'];

app.use((req, res, next) => {
  const isDashboardTraffic = req.path.startsWith('/api/dashboard') || DASHBOARD_ASSETS.includes(req.path);

  if (!isDashboardTraffic) {
    logger.info('Incoming request', {
      method: req.method,
      path: req.path,
      ip: req.ip
    });
    tracker.touchUser(req.ip);
  }

  next();
});

app.use(express.static(path.join(__dirname, '../public')));

app.get('/dashboard', (req, res) => {
  res.redirect('/');
});

app.get(['/v1/models', '/models'], async (req, res) => {
  try {
    const models = await modelsAggregator.getAllModels(false);
    res.json(models);
    logger.info('Retrieved all models', { modelCount: models.data.length });
  } catch (error) {
    logger.error('Error fetching models', { error: error.message });
    res.status(500).json({ error: 'Failed to fetch models' });
  }
});

app.post('/v1/chat/completions', async (req, res) => {
  const chunks = [];
  
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', async () => {
    req.body = Buffer.concat(chunks);
    await proxy.proxyChatCompletions(req, res);
  });
  req.on('error', (error) => {
    logger.error('Request error', { error: error.message });
    if (!res.headersSent) {
      res.status(400).json({ error: 'Request error' });
    }
  });
});

app.get('/api/dashboard', async (req, res) => {
  try {
    const healthStatus = healthChecker.getStatus();
    const connectionStats = modelsAggregator.getConnectionStats();

    let endpointModels = {};
    let modelCount = 0;

    if (config.mode === 'single-model') {
      modelCount = config.singleModelName ? 1 : 0;
      if (config.singleModelName) {
        for (const endpoint of config.endpoints) {
          endpointModels[endpoint.name] = [config.singleModelName];
        }
      }
    } else {
      const models = await modelsAggregator.getAllModels(false);
      modelCount = models.data.length;
      endpointModels = modelsAggregator.getEndpointModels();
    }

    const endpoints = config.endpoints.map(ep => {
      const status = healthStatus[ep.name] || {};
      return {
        name: ep.name,
        address: ep.address,
        port: ep.port,
        url: `http://${ep.address}:${ep.port}`,
        healthy: !!status.healthy,
        lastCheck: status.lastCheck || null,
        lastError: status.lastError || null,
        errorCount: status.errorCount || 0,
        activeConnections: connectionStats[ep.name] || 0,
        models: endpointModels[ep.name] || []
      };
    });

    res.json({
      mode: config.mode,
      singleModelName: config.singleModelName,
      serverPort: config.serverPort,
      cacheTTL: config.cacheTTL,
      healthCheckInterval: config.healthCheck.interval,
      modelCount,
      uptimeSeconds: Math.floor(process.uptime()),
      generatedAt: new Date().toISOString(),
      endpoints,
      tracker: tracker.getSnapshot()
    });
  } catch (error) {
    logger.error('Error building dashboard data', { error: error.message });
    res.status(500).json({ error: 'Failed to build dashboard data' });
  }
});

app.get('/health', (req, res) => {
  const healthStatus = healthChecker.getStatus();
  const healthyCount = Object.values(healthStatus).filter(s => s.healthy).length;
  const connectionStats = modelsAggregator.getConnectionStats();
  
  res.json({
    status: healthyCount > 0 ? 'healthy' : 'unhealthy',
    endpoints: healthStatus,
    healthy_endpoints: healthyCount,
    total_endpoints: Object.keys(healthStatus).length,
    active_connections: connectionStats
  });
});

app.post('/health/force-check', async (req, res) => {
  try {
    await healthChecker.checkAll();
    modelsAggregator.clearCache();
    await modelsAggregator.getAllModels(true);
    const healthStatus = healthChecker.getStatus();
    const healthyCount = Object.values(healthStatus).filter(s => s.healthy).length;
    const connectionStats = modelsAggregator.getConnectionStats();

    res.json({
      status: healthyCount > 0 ? 'healthy' : 'unhealthy',
      endpoints: healthStatus,
      healthy_endpoints: healthyCount,
      total_endpoints: Object.keys(healthStatus).length,
      active_connections: connectionStats
    });
  } catch (error) {
    logger.error('Error during forced health check', { error: error.message });
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to perform forced health check' });
    }
  }
});

app.post('/config/reload', async (req, res) => {
  try {
    logger.info('Config reload requested');
    
    config.reload();
    modelsAggregator.clearCache();
    
    healthChecker.stop();
    healthChecker.initializeStatus();
    healthChecker.start();
    
    await healthChecker.checkAll();
    const models = await modelsAggregator.getAllModels(true);
    
    res.json({
      success: true,
      message: 'Configuration reloaded successfully',
      endpoints: config.endpoints.length,
      models: models.data.length
    });
  } catch (error) {
    logger.error('Failed to reload configuration', { error: error.message });
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.use((req, res) => {
  logger.warn('Route not found', { method: req.method, path: req.path });
  res.status(404).json({ error: 'Not found' });
});

app.use((err, req, res, next) => {
  logger.error('Unhandled error', { error: err.message, stack: err.stack });
  res.status(500).json({ error: 'Internal server error' });
});

function start() {
  logger.info('Starting LLM Reverse Proxy', { port: PORT });
  
  healthChecker.start();
  
  const server = app.listen(PORT, () => {
    logger.info(`Server running on port ${PORT}`);
    logger.info(`Dashboard: http://localhost:${PORT}/`);
    logger.info(`Health check endpoint: http://localhost:${PORT}/health`);
    logger.info(`Models endpoint: http://localhost:${PORT}/v1/models`);
    logger.info(`Chat completions endpoint: http://localhost:${PORT}/v1/chat/completions`);
  });

  server.on('connection', (socket) => {
    tracker.socketOpened(socket.remoteAddress);
    socket.on('close', () => tracker.socketClosed(socket.remoteAddress));
  });

  server.timeout = 300000;
  server.keepAliveTimeout = 65000;
}

function shutdown() {
  logger.info('Shutting down...');
  healthChecker.stop();
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

if (require.main === module) {
  start();
}

module.exports = { app, start };
