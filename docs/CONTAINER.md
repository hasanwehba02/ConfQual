# Running ConfQual in a container

Tested on linux/arm64. Build from the repository root:

```sh
docker build -t confqual .
```

PDF reports use Chromium's own sandbox, which needs a seccomp profile that permits it. Use the
[Playwright v1.58.2 profile](https://raw.githubusercontent.com/microsoft/playwright/v1.58.2/utils/docker/seccomp_profile.json)
with SHA-256 `cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849`.

```sh
docker run -d --restart unless-stopped --stop-timeout 15 --memory 1g --shm-size 256m \
  --read-only --tmpfs /tmp:nosuid,nodev,noexec,size=512m,mode=1777 \
  --cap-drop ALL --cap-add SYS_CHROOT --security-opt no-new-privileges \
  --security-opt seccomp=/path/to/profile.json --env-file /path/to/runtime.env confqual
```

Without the profile, or with every capability dropped, PDF reports fail with HTTP 500.
Chromium writes its settings to `XDG_CONFIG_HOME` and `XDG_CACHE_HOME`, which the image points at `/tmp`,
because it does not start when they are read-only.
`SYS_CHROOT` only lets the profile allow the sandbox: the app itself holds no capability.

## Settings

- `DATABASE_URL`, `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` are required.
- `DB_SSL_CA_PATH` names a mounted CA file when the database provider's CA is not public. Leave
  `DB_SSL` and `DB_SSL_REJECT_UNAUTHORIZED` unset on a hosted database, because `false` turns off
  TLS or certificate checks.
- `CONFQUAL_TRUST_PROXY=loopback` trusts only a proxy on the same network namespace. For a proxy in
  its own container, set that proxy's address or its Docker network, such as `172.18.0.0/16`.
  Without it, all users share one request limit. Any container in that range can forge a client
  address, so use a network that holds only the proxy and the app. A list, a hostname, or a range
  wider than /8 (IPv6: /16) is ignored with a warning, and no proxy is trusted.
- `SENTIMENT_ANALYSIS_MODE=rules` runs without the model.

## Operation

- The image does not change the database schema. Run `database/migrate.sh` from a checkout of the
  same revision before you deploy. See the [README](../README.md#2-database-setup).
- Allow at least 640 MB of memory; 1 GB is recommended.
- The app keeps idle connections open for 95 seconds. Keep the reverse proxy's idle time for connections to the app below that (Traefik uses 90 seconds).
- On SIGTERM the app finishes accepted requests for up to 8 seconds, so keep the stop timeout above
  that. An import that is still running is rolled back, and its history can show it as running for
  up to 90 seconds.
- The image's own health check shows only that the server answers. For monitoring, `GET /health`
  needs no sign-in and answers `ok` (200) or `unavailable` (503) depending on the database. The
  answer can be up to 5 seconds old. It says nothing about sign-in. Do not restart the container on
  a 503: that does not repair a database.
- To roll back, redeploy the previous image and leave the new tables in place. Never restore a
  database as part of a code rollback.
