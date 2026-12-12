<p align="center">
  <img src="icon.png" alt="nokeep-bridge icon: a cat standing on a bridge" width="128">
</p>

<h1 align="center">nokeep-bridge</h1>

An unofficial, local OpenAI-compatible chat bridge for the [nokeep.ai](https://nokeep.ai) web application. It translates requests from clients such as OpenCode and OmniRoute to nokeep's web chat endpoint and converts the response back to the OpenAI chat format.

> This is not affiliated with nokeep and does not use an official public API. The web interface and its private endpoints may change or stop working. Check the service's terms before use. Prompts and conversation data are sent to nokeep.

## Features and limitations

- Chat completions, including streaming and aggregated non-streaming responses.
- Session-token authentication, or anonymous access when enabled. Session fallback is reported in logs and `x-bridge-mode`.
- Emulated function calls for agent clients. The upstream does not provide native OpenAI tool calling; calls may fail or be omitted. Review agent permissions before enabling tools.
- System instructions are folded into the conversation by default because the upstream has been observed to discard system messages.
- `auto` and discovered model aliases are exposed for compatibility. Tests found that upstream routing can ignore the requested model name; a returned alias does **not** guarantee a specific model.
- Image generation, image editing, embeddings, audio and other media endpoints are **not implemented**. Image inputs are not supported by the tool transcript emulation.
- This is a partial compatibility layer, not a complete OpenAI API implementation. Upstream behavior, quotas and routing may change.

## Requirements

- Node.js 20 or newer (Node 22 recommended).
- Network access to nokeep.ai and access to its chat service; anonymous availability and quotas depend on upstream.
- A nokeep session token is optional if anonymous access is enabled.

There are no runtime dependencies and **no build step**. Run the source directly; `npm install` is not required.

## Quick start

```bash
git clone <your-repository-url>
cd nokeep-bridge
cp .env.example .env
npm start
```

Replace the clone URL with your repository's actual URL. The example configuration listens on `127.0.0.1:8787` and sets the bridge key to `local`. Change `BRIDGE_KEY` to a strong secret, especially if the bridge is exposed beyond your machine.

In another terminal:

```bash
curl -s http://127.0.0.1:8787/healthz \
  -H 'Authorization: Bearer local'

curl -s http://127.0.0.1:8787/v1/models \
  -H 'Authorization: Bearer local'

curl -s http://127.0.0.1:8787/v1/chat/completions \
  -H 'Authorization: Bearer local' \
  -H 'Content-Type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Hello!"}],"stream":false}'
```

Use your configured key in place of `local`. Stop the server with Ctrl-C. For development, `npm run dev` starts Node's watch mode.

### Using a nokeep session

1. Log in at `https://nokeep.ai/chat`.
2. In browser developer tools, open Application → Local Storage for `https://nokeep.ai` and copy the value of `innervale:token`.
3. Set `NOKEEP_TOKEN` in `.env`, or place the token alone in `data/token.txt` (create the directory if needed). An environment token takes precedence. The token file is re-read when its modification time changes.
4. Run `npm run whoami` to check the configured account, then start or restart the bridge.

Treat the token like a password. Never commit `.env`, `data/`, browser captures or tokens. Process environment variables take precedence over `.env`.

Without a token, the bridge uses anonymous mode if `ALLOW_ANONYMOUS=1`. If a token is rejected, it falls back to anonymous only when allowed and logs a warning. Set `ALLOW_ANONYMOUS=0` to require a token. Check response headers and `/healthz`; availability and account entitlements are determined by nokeep.

## Docker

With Docker and Docker Compose available, copy the configuration and start the bridge:

```bash
cp .env.example .env
# Edit .env: set a strong BRIDGE_KEY and, optionally, NOKEEP_TOKEN.
docker compose up -d --build
docker compose ps
docker compose logs -f nokeep-bridge
```

This builds a Node 22 image without runtime dependencies and runs as a non-root user. Compose publishes port 8787 on host loopback only and stores anonymous identity state in the `bridge-data` named volume. It uses `NOKEEP_TOKEN` from `.env`; a host `data/token.txt` is not automatically mounted or copied. The existing host identity pool is separate from the container's volume. Set `BRIDGE_PORT` in `.env` or the Compose environment to change the host port; `PORT` and `HOST` inside the container remain fixed at `8787` and `0.0.0.0`.

```bash
curl -s http://127.0.0.1:8787/healthz -H 'Authorization: Bearer local'
docker compose down
```

Use your configured `BRIDGE_KEY` instead of `local`. The image health check uses the same key. `docker compose down` keeps the named volume; removing the volume deletes the container's saved identity state. The image does not contain `.env` or local data, but environment variables may still be visible to users with Docker access. Choose a host port that is not already used by a local bridge.

## OpenCode

For OpenCode V2, merge the following provider into your existing `opencode.json` or `opencode.jsonc` configuration (do not replace unrelated settings):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "nokeep": {
      "name": "nokeep bridge",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:8787/v1",
        "apiKey": "{env:NOKEEP_BRIDGE_KEY}"
      },
      "models": {
        "auto": {
          "name": "nokeep auto",
          "capabilities": { "tools": true }
        }
      }
    }
  }
}
```

Set `NOKEEP_BRIDGE_KEY` in the environment of the OpenCode server to the same value as `BRIDGE_KEY`, start the bridge, then select `nokeep/auto` using `/models`. See the [OpenCode custom provider documentation](https://opencode.ai/docs/providers#custom) for configuration locations and updates. Tool calling is emulated; explicit user approval and normal client permission rules remain important.

## OmniRoute and other clients

Add an **OpenAI Compatible** provider in OmniRoute with base URL `http://127.0.0.1:8787/v1`, API key equal to `BRIDGE_KEY`, models path `/models`, and chat path `/chat/completions`. Select `auto` or an advertised alias. Other compatible clients can use the same base URL and key.

If a client runs in a container, its `127.0.0.1` is not the host. Configure appropriate host networking and access controls; setting `HOST=0.0.0.0` exposes the bridge to other network interfaces. Use a strong key and a trusted network or authenticated reverse proxy with TLS. The bridge itself has no TLS and enables CORS for all origins.

## Endpoints

All routes except `OPTIONS` require the configured bridge key when `BRIDGE_KEY` is nonempty. Send it as a Bearer token or `x-api-key`.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/healthz` or `/` | Mode, upstream status, identity and capability information |
| GET | `/v1/models` | List `auto` and discovered aliases |
| GET | `/v1/models/{id}` | Inspect an advertised alias |
| POST | `/v1/chat/completions` | Chat and emulated tool calls |
| POST | `/v1/completions` | Legacy prompt mapped to chat; returns chat-shaped output |
| GET | `/v1/usage` | Upstream account data; requires a session token |
| GET, POST | `/v1/identities` | Inspect or manage anonymous identity pool (`rotate`, `grow`, `reset`) |

Unsupported `/v1/*` routes return 501. `POST /v1/chat/completions` supports `stream`; omitting it defaults to streaming in this bridge. The nokeep-specific `webSearch` field enables search per request. Other OpenAI options are not necessarily forwarded.

## Tool-calling behavior

The bridge describes available functions in-band and parses model output into OpenAI-shaped `tool_calls`. It does not execute the tools; the client does that. Badly formed calls are rejected rather than executed. The bridge can retry malformed output, but successful formatting or correct tool selection is not guaranteed. An incomplete wrapper may still be accepted if the contained call is complete and valid.

Tool-enabled streams are buffered until parsing finishes; retries can delay the first output and consume extra quota. Plain chat streams normally. In non-streaming mode, the configured retry also covers certain textual claims that tools or internet access are unavailable. In streaming mode it retries malformed calls, not those textual refusals. `tool_choice: "none"` or `TOOL_MODE=off` disables emulation for the request or server respectively. Search is not automatically enabled based on conversation text.

## Configuration

Copy `.env.example` for an annotated template. Defaults below are code defaults; the template sets `BRIDGE_KEY=local`.

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` / `PORT` | `127.0.0.1` / `8787` | Listening address and port |
| `BRIDGE_KEY` | empty | Local API key; empty disables bridge authentication |
| `NOKEEP_ORIGIN` | `https://nokeep.ai` | Upstream origin |
| `NOKEEP_TOKEN` | empty | Session token; otherwise read `data/token.txt` |
| `NOKEEP_VISITOR` | generated | Visitor identifier, 16–48 alphanumeric characters |
| `ALLOW_ANONYMOUS` | `1` | Allow anonymous mode and fallback |
| `NOKEEP_DEFAULT_MODEL` | `auto` | Alias when no model is supplied |
| `NOKEEP_WEB_SEARCH` | `0` | Enable upstream web search by default |
| `REASONING` | `keep` | Set `drop` to omit reasoning deltas |
| `TOOL_MODE` | `on` | Set `off` to disable emulated tool calls |
| `TOOL_RETRY` | `1` | Number of corrective tool-output retries |
| `FOLD_SYSTEM` | `1` | Fold system messages into the user transcript |
| `MAX_CONCURRENCY` | `2` | Maximum concurrent upstream chat requests |
| `RETRY` | `3` | Retry count for network errors and 502/503 |
| `DEBUG` | `0` | Enable debug logging |
| `ANON_ROTATE` | `1` | Enable anonymous identity rotation |
| `ANON_POOL_MAX` | `20` | Maximum automatically managed identity pool size |
| `ANON_ROTATE_ON_402` | `1` | Rotate after an anonymous 402 |
| `ANON_ROTATE_ON_429` | `0` | Rotate after an anonymous 429 |
| `ANON_COOLDOWN_MS` | `0` | Reserved; currently parsed but not applied |

Anonymous identities are persisted in `data/state.json`; rotating can replay requests and may be subject to upstream service restrictions. Disable rotation if it is not appropriate for your use. Identity management can change or reset local state; back it up first if needed. Do not rely on rotating identities to guarantee access or quota.

## Testing and development

```bash
npm run test:retry   # deterministic local mock; no nokeep chat requests
npm test             # smoke suite; includes live upstream requests
npm run test:edges   # parser and live tool-calling edge cases
npm run test:all     # retry, smoke, and edge suites
npm run probe-tools  # diagnostic live upstream requests
```

Live tests can consume free quota or account credits, modify local identity state, and fail due to upstream routing, availability or probabilistic model output. The smoke and edge suites bind ports `8799` and `8798`; run them only when those ports are free. They read the project's `.env` and may use its configured token. Avoid running live tests if you do not want to use the account or quota.

```text
src/server.mjs      HTTP routes, streaming, request handling
src/openai.mjs      OpenAI request/response translation
src/toolshim.mjs    In-band tool-call prompt and parser
src/upstream.mjs    nokeep HTTP requests and verification
src/identities.mjs  Anonymous identity persistence
src/config.mjs      Environment and token configuration
src/models.mjs      Model alias discovery
scripts/            Account and upstream diagnostics
test/               Mock, smoke and edge-case tests
```

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| `invalid_api_key` | The client key must match `BRIDGE_KEY`. |
| `nokeep_token_missing` | Configure a token or allow anonymous mode. |
| Token rejected or unexpected free route | Refresh the session token; check logs and `/healthz`. Anonymous fallback may be active. |
| 402 / `nokeep_quota_exhausted` | Upstream quota or verification failed; inspect the error and account. |
| 429 / `rate_limited` | Reduce concurrency and wait for the upstream limit. |
| Invalid tool call or model answers without a tool | Tool calling is emulated and probabilistic; retry or use a provider with native tool support. |
| No output immediately for an agent request | Tool-enabled streams are buffered and retries add latency. |
| Port already in use | Change `PORT` in `.env` and update the client base URL. |

## Security and privacy

Keep the bridge bound to loopback whenever possible. A client with the bridge key can send requests through the configured nokeep session and access bridge endpoints, including identity controls. The key is not a substitute for TLS or network isolation. The bridge passes prompts, tool descriptions, tool results and conversation content to the upstream service; do not send information you cannot share with it. Review the actual files staged with `git status` and `git diff --cached` before publishing.

## License

No license has been specified. Add a license chosen by the repository owner before distributing or accepting contributions under particular terms.
