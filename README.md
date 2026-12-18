# Only intended for Local use in a Homelab environment
No security is implemented, including logs that might leak.

# Simple LLM Reverse Proxy

A simple reverse proxy manager for local LLM endpoints that aggregates models from multiple servers and routes requests based on model names.

## Features

- **Model Aggregation**: Combines models from all healthy endpoints into a single `/v1/models` response
- **Request Routing**: Routes `/v1/chat/completions` requests to the appropriate endpoint based on the model name
- **Single-Model Mode**: Optional mode that skips model discovery entirely and load-balances all requests across healthy endpoints (for setups where every endpoint runs the same model)
- **Streaming Support**: Handles streaming responses from endpoints to clients
- **Health Checking**: Monitors endpoint availability and auto-failover with custom health check paths per endpoint
- **Force Health Checks**: Manually trigger health checks on all endpoints via API
- **Live Dashboard**: Built-in web UI showing endpoints (with their models), connected users and live user → endpoint request traffic
- **Configuration**: Simple YAML-based endpoint configuration
- **Config Reload**: Reload configuration without restarting the server via API

## Installation

```bash
npm install
```

## Configuration

Edit `config/endpoints.yml` to configure your endpoints:

```yaml
endpoints:
  - name: server1
    address: 127.0.0.2
    port: 8001
    enabled: true
    healthCheckPath: /health  # Optional: override global health check path, for example /health for llama-server
  - name: server2
    address: 127.0.0.1
    port: [8002, 8003, 8004]  # Multiple ports - each port is treated as a unique endpoint
    enabled: true
    weight: 2                  # Optional: positive integer load cost per active request, see Weight & Priority (default 1)
    priority: 10               # Optional: integer, higher wins when endpoints tie on active connections (default 0)

healthCheck:
  interval: 30000              # Check every 30 seconds
  timeout: 5000                # Request timeout in ms
  path: /v1/models
  failureThreshold: 3          # Mark unhealthy after 3 failures

cache:
  ttlMs: 30000                 # Cache TTL in milliseconds (optional)
  ttlMultiplier: null          # Cache TTL as multiplier of healthCheck interval (optional)
                               # If both specified, the smaller value is used

mode: model-lookup             # model-lookup (default) or single-model
model: my-model-name           # Only used in single-model mode: name advertised via /v1/models (optional)

server:
  port: 8080
```

**Multiple Ports**: You can specify multiple ports for an endpoint using an array (e.g., `port: [8002, 8003, 8004]`). Each port will be treated as a unique endpoint, with names like `server2-8002`, `server2-8003`, etc.

**Weight & Priority**: Requests are routed to the endpoint with the lowest active-connection count. Each active request adds `weight` (positive integer, default 1) to that count, and when endpoints tie, the higher `priority` wins. A higher weight therefore means the endpoint is considered busier and receives less traffic: `weight: 1` vs `weight: 2` splits traffic roughly 2:1 in favor of the lighter endpoint. The connection counts shown by the dashboard and `/health` are weighted, not raw socket counts.

### Modes

- **`model-lookup`** (default): The proxy fetches `/v1/models` from each endpoint, aggregates the results, and routes each request to an endpoint that hosts the requested model (least-connected first).
- **`single-model`**: Skips all model discovery (`/v1/models` is never fetched from endpoints). Every request is routed to the healthy endpoint with the fewest active connections, regardless of the requested model name. Use this when all endpoints run the same model. Optionally set `model:` to have `/v1/models` advertise that name.

## Docker

Build the image:

```bash
docker build -t simple-llm-reverse-proxy .
```

Run it (note: endpoint addresses must be reachable from inside the container):

```bash
docker run -d --name llm-proxy -p 9931:9931 -v "$PWD/config:/app/config:ro" simple-llm-reverse-proxy
```

Or use Docker Compose (builds the image, mounts `./config` read-only, restarts automatically):

```bash
docker compose up -d --build
```

The app reads its configuration from `config/endpoints.yml`, which is mounted read-only at `/app/config`. The published port must match `server.port` in that file (default `9931` in the bundled config). You can also override the port with the `PORT` environment variable (e.g. in `.env` next to `docker-compose.yml`, then `docker compose up -d`), which the app uses instead of the config file. `HEALTH_CHECK_INTERVAL` overrides the health check interval (ms) the same way.

**Container networking**: `127.0.0.1` inside the container refers to the container itself, not the host. Point endpoints at LAN addresses (e.g. `192.168.0.13`) or at `host.docker.internal` (compose sets this up automatically) to reach services on the host. The container also needs network access to your LLM endpoints.
## Usage

Start the server:

```bash
npm start
```

## Dashboard

A built-in web dashboard is served by the proxy itself at `http://localhost:<port>/` (no build step, no extra dependencies). It shows:

- **Live traffic graph** — users (client IPs) on the left, endpoints on the right, with an animated edge for every active request labelled by model name. Hover a node to highlight its edges; enable "show recent" to also draw faded edges for requests finished within the last 30 seconds (rejected requests end in a ✕)
- **Endpoints** — health status, address, active connections and the models each endpoint provides
- **Users** — clients that have talked to the proxy, tracked by IP (the proxy has no authentication), with open sockets, request counts and the models they used. A user counts as "online" when seen within the last 60 seconds
- **Requests** — active requests with live durations (stream/buffered) and a recent history including rejected requests (`model not found`, `invalid JSON`, aborted, error, ...)

The dashboard polls `GET /api/dashboard` (interval selectable in the header) and offers **Force health check** and **Reload config** buttons that call the existing API endpoints.

## API Endpoints

### GET /v1/models

Returns a list of all available models from healthy endpoints. Also available at `/models` (alias, identical response).

Response format:
```json
{
  "object": "list",
  "data": [
    {
      "id": "model-name",
      "object": "model",
      "provider": "server1",
      "endpoint": "127.0.0.1:8001"
    }
  ]
}
```

### POST /v1/chat/completions

Proxies chat completion requests to the appropriate endpoint based on the `model` field.

Request format:
```json
{
  "model": "model-name",
  "messages": [
    { "role": "user", "content": "Hello!" }
  ],
  "stream": true
}
```

### GET /api/dashboard

Returns all data for the web dashboard: endpoints (with the models they provide), users seen by the proxy, active connections and recent request history.

Response format (abbreviated):
```json
{
  "mode": "model-lookup",
  "modelCount": 2,
  "endpoints": [
    {
      "name": "server1",
      "address": "127.0.0.1",
      "port": 8001,
      "healthy": true,
      "activeConnections": 1,
      "models": ["model-a", "model-b"]
    }
  ],
  "tracker": {
    "users": [
      { "ip": "192.168.0.5", "online": true, "openSockets": 2, "totalRequests": 14, "activeRequests": 1, "modelsUsed": ["model-a"] }
    ],
    "activeConnections": [
      { "id": 1, "userIp": "192.168.0.5", "model": "model-a", "endpoint": "server1", "streaming": true, "durationMs": 630 }
    ],
    "history": [
      { "id": 1, "userIp": "192.168.0.5", "model": "model-a", "endpoint": "server1", "status": "completed", "durationMs": 1530 }
    ]
  }
}
```

### GET /health

Returns health status of all endpoints.

Response format:
```json
{
  "status": "healthy",
  "endpoints": {
    "server1": {
      "healthy": true,
      "lastCheck": "2024-01-31T22:00:00.000Z",
      "errorCount": 0,
      "lastError": null
    }
  },
  "healthy_endpoints": 2,
  "total_endpoints": 2
}
```

### POST /health/force-check

Forces an immediate health check on all endpoints and returns the updated status.

Response format:
```json
{
  "status": "healthy",
  "endpoints": {
    "server1": {
      "healthy": true,
      "lastCheck": "2024-01-31T22:00:00.000Z",
      "errorCount": 0,
      "lastError": null
    }
  },
  "healthy_endpoints": 2,
  "total_endpoints": 2
}
```

### POST /config/reload

Reloads the configuration from `config/endpoints.yml` without restarting the server. Clears the models cache and restarts the health checker.

Response format:
```json
{
  "success": true,
  "message": "Configuration reloaded successfully",
  "endpoints": 3,
  "models": 15
}
```

## How It Works

1. **Health Checking**: The proxy periodically checks each endpoint's `/v1/models` endpoint to verify availability
2. **Model Discovery**: When `/v1/models` is called, it fetches models from all healthy endpoints and combines them
3. **Request Routing**: When `/v1/chat/completions` is called, it checks which endpoint supports the requested model and routes the request there
4. **Streaming**: The proxy streams responses directly from the endpoint to the client without buffering
5. **Caching**: The model list is cached according to the configured TTL. TTL can be specified as milliseconds (`ttlMs`) or as a multiplier of the health check interval (`ttlMultiplier`). If both are specified, the smaller value is used.

## Requirements

Each underlying endpoint must:
- Respond to `GET /v1/models` with a list of available models
- Support `POST /v1/chat/completions` with the standard OpenAI API format
- Include a `model` field in the request body for routing

## AI
Primary vibe code

## License

MIT
