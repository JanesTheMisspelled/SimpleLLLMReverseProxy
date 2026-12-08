const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const logger = require('./utils/logger');

class Config {
  constructor() {
    this.config = null;
    this.configPath = path.join(__dirname, '../config/endpoints.yml');
    this.load();
  }

  load() {
    let candidate;
    try {
      const fileContents = fs.readFileSync(this.configPath, 'utf8');
      candidate = yaml.load(fileContents);
    } catch (e) {
      logger.error('Failed to load configuration', { error: e.message });
      throw e;
    }

    // Validate and normalize BEFORE assigning. A failed reload must leave the
    // previously loaded (known-good) config live, and the getters below must
    // never see a broken object.
    this.config = this.validate(candidate);

    logger.info('Configuration loaded successfully', {
      endpoints: this.config.endpoints.length,
      mode: this.config.mode
    });
  }

  /**
   * Validates the parsed YAML and returns a normalized config object.
   * Throws an Error with a clear message listing every problem found.
   * Optional sections are defaulted; only `endpoints` and `server.port`
   * are required.
   */
  validate(candidate) {
    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw new Error('Invalid configuration: expected a mapping at the top level');
    }

    const errors = [];

    // endpoints (required, may be an empty array)
    if (!Array.isArray(candidate.endpoints)) {
      errors.push('"endpoints" is required and must be an array');
    } else {
      candidate.endpoints.forEach((ep, i) => {
        const where = `endpoints[${i}]`;
        if (ep === null || typeof ep !== 'object' || Array.isArray(ep)) {
          errors.push(`${where}: must be an object`);
          return;
        }
        if (typeof ep.name !== 'string' || !ep.name.trim()) {
          errors.push(`${where}: "name" is required and must be a non-empty string`);
        }
        if (typeof ep.address !== 'string' || !ep.address.trim()) {
          errors.push(`${where}: "address" is required and must be a non-empty string`);
        }
        const ports = Array.isArray(ep.port) ? ep.port : [ep.port];
        const invalidPorts = ports.length === 0 || ports.some(p => !Number.isInteger(p) || p < 1 || p > 65535);
        if (ep.port === undefined || ep.port === null || invalidPorts) {
          errors.push(`${where}: "port" is required and must be an integer (or an array of integers) between 1 and 65535`);
        }
        if (ep.healthCheckPath !== undefined && typeof ep.healthCheckPath !== 'string') {
          errors.push(`${where}: "healthCheckPath" must be a string`);
        }
      });
    }

    // mode (optional, defaults to model-lookup)
    let mode = candidate.mode === undefined ? 'model-lookup' : candidate.mode;
    if (mode !== 'model-lookup' && mode !== 'single-model') {
      logger.warn(`Unknown mode "${mode}", falling back to "model-lookup"`);
      mode = 'model-lookup';
    }

    // model (optional)
    if (candidate.model !== undefined && candidate.model !== null && typeof candidate.model !== 'string') {
      errors.push('"model" must be a string');
    }

    // healthCheck (optional, defaults applied to any present section)
    if (candidate.healthCheck !== undefined && (candidate.healthCheck === null || typeof candidate.healthCheck !== 'object' || Array.isArray(candidate.healthCheck))) {
      errors.push('"healthCheck" must be an object');
    }
    const healthCheck = Object.assign({
      interval: 30000,
      timeout: 5000,
      path: '/v1/models',
      failureThreshold: 3
    }, candidate.healthCheck || {});
    if (!Number.isFinite(healthCheck.interval) || healthCheck.interval < 1) {
      errors.push('"healthCheck.interval" must be a number >= 1 (milliseconds)');
    }
    if (!Number.isFinite(healthCheck.timeout) || healthCheck.timeout < 1) {
      errors.push('"healthCheck.timeout" must be a number >= 1 (milliseconds)');
    }
    if (typeof healthCheck.path !== 'string' || !healthCheck.path.startsWith('/')) {
      errors.push('"healthCheck.path" must be a string starting with "/"');
    }
    if (!Number.isInteger(healthCheck.failureThreshold) || healthCheck.failureThreshold < 1) {
      errors.push('"healthCheck.failureThreshold" must be an integer >= 1');
    }

    // cache (optional)
    if (candidate.cache !== undefined && (candidate.cache === null || typeof candidate.cache !== 'object' || Array.isArray(candidate.cache))) {
      errors.push('"cache" must be an object');
    }
    const cache = candidate.cache || {};
    if (cache.ttlMs !== undefined && (typeof cache.ttlMs !== 'number' || !Number.isFinite(cache.ttlMs) || cache.ttlMs < 1)) {
      errors.push('"cache.ttlMs" must be a number >= 1 (milliseconds)');
    }
    if (cache.ttlMultiplier !== undefined && cache.ttlMultiplier !== null
        && (typeof cache.ttlMultiplier !== 'number' || !Number.isFinite(cache.ttlMultiplier) || cache.ttlMultiplier <= 0)) {
      errors.push('"cache.ttlMultiplier" must be a number > 0');
    }

    // server (required: port)
    const server = candidate.server;
    if (server === null || typeof server !== 'object' || Array.isArray(server)) {
      errors.push('"server" is required and must be an object');
    } else if (!Number.isInteger(server.port) || server.port < 1 || server.port > 65535) {
      errors.push('"server.port" is required and must be an integer between 1 and 65535');
    }

    if (errors.length > 0) {
      throw new Error(`Invalid configuration: ${errors.join('; ')}`);
    }

    return {
      endpoints: candidate.endpoints,
      mode,
      model: candidate.model || null,
      healthCheck,
      cache,
      server: { port: server.port }
    };
  }

  reload() {
    logger.info('Reloading configuration');
    this.load();
  }

  get endpoints() {
    const enabledEndpoints = this.config.endpoints.filter(ep => ep.enabled);
    const expandedEndpoints = [];

    enabledEndpoints.forEach(ep => {
      const ports = Array.isArray(ep.port) ? ep.port : [ep.port];
      const weight = Number.isInteger(ep.weight) && ep.weight > 0 ? ep.weight : 1;

      if (ep.weight !== undefined && ep.weight !== null && weight !== ep.weight) {
        logger.warn(`Invalid weight "${ep.weight}" for endpoint ${ep.name}, must be a positive integer, defaulting to 1`);
      }

      const priority = Number.isInteger(ep.priority) ? ep.priority : 0;

      if (ep.priority !== undefined && ep.priority !== null && priority !== ep.priority) {
        logger.warn(`Invalid priority "${ep.priority}" for endpoint ${ep.name}, must be an integer, defaulting to 0`);
      }

      ports.forEach((port, index) => {
        const newEndpoint = { ...ep, port, weight, priority };

        if (ports.length > 1) {
          newEndpoint.name = `${ep.name}-${port}`;
        }

        expandedEndpoints.push(newEndpoint);
      });
    });

    return expandedEndpoints;
  }

  get healthCheck() {
    const hc = this.config.healthCheck;
    const envInterval = process.env.HEALTH_CHECK_INTERVAL;
    if (envInterval !== undefined && envInterval !== '') {
      const interval = Number(envInterval);
      if (Number.isFinite(interval) && interval >= 1) {
        return { ...hc, interval };
      }
      logger.warn('Invalid HEALTH_CHECK_INTERVAL, falling back to configuration', { value: envInterval });
    }
    return hc;
  }

  get mode() {
    return this.config.mode;
  }

  get singleModelName() {
    return this.config.model || null;
  }

  get serverPort() {
    const envPort = process.env.PORT;
    if (envPort !== undefined && envPort !== '') {
      const port = Number(envPort);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        return port;
      }
      logger.warn('Invalid PORT, falling back to configuration', { value: envPort });
    }
    return this.config.server.port;
  }

  get cacheTTL() {
    const { ttlMs, ttlMultiplier } = this.config.cache;
    const healthCheckInterval = this.healthCheck.interval;

    const ttlOptions = [];

    if (ttlMs !== null && ttlMs !== undefined) {
      ttlOptions.push({ value: ttlMs, source: 'ttlMs' });
    }

    if (ttlMultiplier !== null && ttlMultiplier !== undefined) {
      ttlOptions.push({ value: healthCheckInterval * ttlMultiplier, source: `ttlMultiplier (${ttlMultiplier} × ${healthCheckInterval}ms)` });
    }

    if (ttlOptions.length === 0) {
      return healthCheckInterval;
    }

    if (ttlOptions.length > 1) {
      const minOption = ttlOptions.reduce((a, b) => a.value < b.value ? a : b);
      return minOption.value;
    }

    return ttlOptions[0].value;
  }
}

module.exports = new Config();
