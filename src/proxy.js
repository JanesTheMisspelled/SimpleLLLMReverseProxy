const http = require('http');
const https = require('https');
const axios = require('axios');
const modelsAggregator = require('./models');
const healthChecker = require('./health');
const config = require('./config');
const tracker = require('./tracker');
const logger = require('./utils/logger');

class Proxy {
  getEndpointUrl(endpoint) {
    return `${endpoint.address}:${endpoint.port}`;
  }

  async proxyChatCompletions(req, res) {
    let endpoint;
    let trackedRequestId = null;
    try {
      let modelName = config.singleModelName;
      let body = null;

      if (config.mode !== 'single-model') {
        try {
          body = JSON.parse(req.body.toString());
        } catch (e) {
          tracker.recordRejected({ ip: req.ip, model: null, reason: 'invalid-json' });
          res.status(400).json({ error: 'Invalid JSON in request body' });
          return;
        }

        modelName = body.model;

        if (!modelName) {
          tracker.recordRejected({ ip: req.ip, model: null, reason: 'missing-model' });
          res.status(400).json({ error: 'Missing "model" field in request body' });
          return;
        }
      } else {
        // Single-model mode forwards the raw body untouched. Parse it
        // best-effort only so the tracker can record whether it streams;
        // a parse failure is ignored and upstream decides on malformed bodies.
        try {
          body = JSON.parse(req.body.toString());
        } catch (e) {
          // body stays null; streaming is recorded as false
        }
      }

      endpoint = await this.findEndpointForModel(modelName);
      if (!endpoint) {
        if (config.mode === 'single-model') {
          tracker.recordRejected({ ip: req.ip, model: modelName, reason: 'no-healthy-endpoints' });
          res.status(503).json({ error: 'No healthy endpoints available' });
          return;
        }

        const allModels = await modelsAggregator.getAllModels(false);
        const availableModels = allModels.data.map(m => m.id || m.name).join(', ');

        tracker.recordRejected({ ip: req.ip, model: modelName, reason: 'model-not-found' });
        res.status(404).json({ 
          error: `Model "${modelName}" not found on any healthy endpoint`,
          available_models: availableModels
        });
        return;
      }

      modelsAggregator.incrementConnection(endpoint);

      trackedRequestId = tracker.startRequest({
        ip: req.ip,
        model: modelName,
        endpoint: endpoint.name,
        streaming: !!(body && body.stream)
      });

      logger.info(`Proxying request for model ${modelName} to ${endpoint.name}`, {
        model: modelName,
        endpoint: endpoint.name,
        stream: (body && body.stream) || false
      });

      const options = {
        hostname: endpoint.address,
        port: endpoint.port,
        path: '/v1/chat/completions',
        method: 'POST',
        timeout: 0,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(req.body),
          'Accept': 'application/json, text/event-stream'
        }
      };

      const proxyReq = http.request(options, (proxyRes) => {
        logger.info('Received response from upstream', {
          statusCode: proxyRes.statusCode,
          headers: proxyRes.headers
        });

        const headers = { ...proxyRes.headers };
        res.writeHead(proxyRes.statusCode, headers);
        
        let dataCount = 0;
        proxyRes.on('data', (chunk) => {
          dataCount++;
          if (dataCount === 1) {
            logger.info('First chunk received from upstream', { size: chunk.length });
          }
        });

        proxyRes.pipe(res, { end: false });

        proxyRes.on('error', (error) => {
          logger.warn('Upstream response error', { error: error.message });
        });

        proxyRes.on('end', () => {
          logger.info('Upstream response ended', { totalChunks: dataCount });
          settled = true;
          modelsAggregator.decrementConnection(endpoint);
          if (trackedRequestId !== null) {
            tracker.endRequest(trackedRequestId, 'completed');
          }
          if (!res.writableEnded) {
            res.end();
          }
        });
      });

      proxyReq.on('error', (error) => {
        logger.error(`Proxy request error for ${endpoint.name}`, { 
          endpoint: endpoint.name,
          error: error.message 
        });
        settled = true;
        modelsAggregator.decrementConnection(endpoint);
        if (trackedRequestId !== null) {
          tracker.endRequest(trackedRequestId, 'error');
        }
        if (!res.headersSent) {
          res.status(502).json({ error: 'Bad gateway: Failed to reach endpoint' });
        }
      });

      let abortHandled = false;
      let settled = false;

      const handleClientAbort = () => {
        if (abortHandled || settled) return;
        abortHandled = true;

        if (!proxyReq.destroyed) {
          logger.info('Client aborted, cancelling upstream request', {
            endpoint: endpoint.name
          });
          proxyReq.destroy();
          modelsAggregator.decrementConnection(endpoint);
          if (trackedRequestId !== null) {
            tracker.endRequest(trackedRequestId, 'aborted');
          }
        }
      };

      res.on('close', () => {
        handleClientAbort();
      });

      req.on('close', () => {
        handleClientAbort();
      });

      logger.info('Writing request body to upstream', { size: req.body.length });
      proxyReq.write(req.body);
      proxyReq.end();
      logger.info('Request sent to upstream');

    } catch (error) {
      logger.error('Error in proxy chat completions', { error: error.message });
      if (!res.headersSent) {
        res.status(500).json({ error: 'Internal server error' });
      }
      if (trackedRequestId !== null) {
        tracker.endRequest(trackedRequestId, 'error');
      }
      if (endpoint) {
        modelsAggregator.decrementConnection(endpoint);
      }
    }
  }

  async findEndpointForModel(modelName) {
    if (config.mode === 'single-model') {
      return modelsAggregator.getLeastConnectedHealthyEndpoint();
    }

    const endpoint = modelsAggregator.getEndpointForModel(modelName);
    
    if (endpoint) {
      return endpoint;
    }
    
    const healthyEndpoints = healthChecker.getHealthyEndpoints();

    const results = await Promise.all(
      healthyEndpoints.map(async (ep) => {
        try {
          const url = `http://${ep.address}:${ep.port}/v1/models`;
          const response = await axios.get(url, { timeout: 5000 });
          const models = response.data.data || [];
          return { endpoint: ep, matches: models.some(m => m.id === modelName || m.name === modelName) };
        } catch (error) {
          logger.warn(`Failed to check endpoint ${ep.name} for model ${modelName}`, {
            endpoint: ep.name,
            model: modelName,
            error: error.message
          });
          return { endpoint: ep, matches: false };
        }
      })
    );

    const match = results.find(r => r.matches);
    if (match) {
      modelsAggregator.addModelEndpointMapping(modelName, match.endpoint);
      return match.endpoint;
    }

    return null;
  }
}

module.exports = new Proxy();
