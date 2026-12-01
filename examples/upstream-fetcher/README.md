# Reference fetch service

A small HTTP service that speaks the `http_fetcher` upstream contract. It is a starting point that shows the contract, not a hardened product: it fetches the target URL with a plain HTTP client, follows redirects, and returns the original bytes. Node built-ins only, nothing to install.

The contract itself is published as a JSON Schema: `website/static/schemas/upstream-http-fetcher.schema.json` (`$defs.request`, `$defs.response`, `$defs.error`).

## Run it

```bash
UPSTREAM_TOKEN=change-me PORT=8080 node examples/upstream-fetcher/server.js
```

- `PORT` - port to listen on, default `8080`.
- `UPSTREAM_TOKEN` - bearer token. When it is set, `POST /fetch` requires `Authorization: Bearer <token>` and answers `401` otherwise. Without it the service refuses to start.
- `UPSTREAM_ALLOW_NO_TOKEN` - set to `1` to start without a token. The service then accepts every caller, so only run it that way on a closed network.

Endpoints:

- `POST /fetch` - the contract. The answer always carries the body as base64 with `engine` set to `node-fetch`. A target answering with any HTTP status is reported as data in `status`. Errors: `400` for an invalid request, `401` for a wrong token, `413` when the target body exceeds the size limit (10 MiB by default), `502` when the fetch itself failed.
- `GET /health` - `200 {"ok":true}`, no authentication. This is the URL the PullMD status check probes.

`wait_for`, `wait_timeout_ms` and `mobile` are accepted and ignored: they only mean something to a service that drives a real browser.

## Attach it to PullMD

Put an entry in the upstreams file (see the upstreams documentation) and keep the token in the environment, not in the file:

```json
{
  "upstreams": [
    {
      "name": "my-fetcher",
      "type": "http_fetcher",
      "endpoint": "http://fetcher.example.internal:8080/fetch",
      "secret_env": "MY_FETCHER_TOKEN"
    }
  ]
}
```

Set `MY_FETCHER_TOKEN` to the same value as `UPSTREAM_TOKEN` on the service.

## Before you run it

- The service performs no address checks of its own. It fetches whatever URL it is asked for, including addresses inside your network. Run it in a network segment that has no access to internal networks, and keep it reachable only from the PullMD host.
- Whoever runs the service is responsible for the terms of use of the sites it fetches and for the applicable law.
- It does nothing a plain HTTP client does not do. Anything beyond that (a browser, a different egress address, a proxy) is yours to add.
