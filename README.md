# oakestra-openai-api

Run your own LLMs on your [Oakestra](https://oakestra.io) nodes and serve them behind one
OpenAI-compatible endpoint.

Pick a model, drag it onto a node in the dashboard, and the addon deploys the engine (vLLM by
default) through Oakestra, waits until it answers and routes traffic to it. Any OpenAI client works
against it with an API key.

![Placement page: models on worker nodes, routed from the OpenAI API gateway](docs/images/placement.png)

## Features

- Chat, completions, embeddings and model listing under `/v1`, streaming included, plus vLLM's
  structured decision endpoints.
- You choose the node for each model. The UI shows the download and startup as they happen.
- Models come from a catalog of ModelPack builds with their memory and GPU needs, or from your own
  OCI reference.
- `"model": "auto"` lets a scheduler strategy choose among the models you marked eligible. You can
  write your own strategy.
- API keys, access control and token quotas per dashboard user, with a usage page and a playground.

## Quick start

The demo runs against a fake Oakestra with simulated nodes and engines that echo canned text, so
nothing is downloaded. You need Docker with Compose, a checkout of
[dashboard-v2](https://github.com/oakestra/dashboard-v2) next to this repository, and a GitHub token
with `read:packages` (`gh auth token` works).

```sh
(cd ../dashboard-v2 && docker compose -f compose.dev.yml up -d --build)
NODE_AUTH_TOKEN=$(gh auth token) docker compose up -d --build
```

Open <http://localhost:8080>, log in as `Admin` / `Admin` and go to **OpenAI API**:

1. **Models**: add a model, for example `demo-small` with any reference and 4096 MB of memory.
2. **Placement**: drag it onto a node and press **Apply**.
3. **API keys**: create a key and copy it.

```sh
curl http://localhost:8095/v1/chat/completions \
  -H "Authorization: Bearer sk-ooa-..." -H "Content-Type: application/json" \
  -d '{"model":"demo-small","messages":[{"role":"user","content":"Hello"}]}'
```

Stop it with `docker compose down -v` here and in `../dashboard-v2`.

## Documentation

| | |
|---|---|
| [Architecture](docs/architecture.md) | How the backend, the deploy loop and the gateway fit together |
| [Using the API](docs/api.md) | Routes, routing, errors and usage records |
| [Models](docs/models.md) | The model dialog, engine commands, sizing and decision models |
| [Deployments](docs/deployments.md) | Deployment states, download progress, Retry and Remove |
| [Dashboard pages](docs/dashboard.md) | Overview, Placement, Playground and Usage |
| [Access and quotas](docs/access.md) | Who may use the API, and token limits |
| [Configuration](docs/configuration.md) | Every environment variable |
| [Running on a real Oakestra](docs/production.md) | Installing the addon, preparing worker nodes, known limitations |
| [Running in a p2p network](docs/p2p.md) | What differs without a root orchestrator |
| [Custom scheduler strategies](docs/scheduler.md) | Writing your own strategy for `auto` |
| [Development](docs/development.md) | Building, testing and working on the UI |
