# ConfQual production and standby implementation roadmap

**Status:** Proposed for roadmap approval. Architecture approved. Implementation, infrastructure changes, and production cutover are pending.

## Target architecture

- **Primary:** Oracle Always Free Ampere A1 Flex, 2 OCPUs, 12 GB RAM, approximately 194 GB storage, Ubuntu 22.04. Coolify routes HTTPS to one full-featured ConfQual Docker instance on internal port 3000. ConfQual retains its existing primary UI, APIs, imports, PDFs, sentiment, and administrative workflows.
- **Standby:** AWS Amplify Gen 3 Basic, hosting only. GitHub Actions packages a prebuilt Express artifact from the same tested commit as the Docker image. Amplify serves a writable standby at a separate HTTPS hostname after an operator promotes it. Oracle is the active writer during normal operation.
- **Data and access:** Both hosts use the same PostgreSQL service and Supabase Auth project, with distinct database logins and the existing workspace isolation, MFA, and trusted-setup controls. PostgreSQL enforces which host can write. If operators cannot verify that authority has safely transferred, show service status and keep saves unavailable.
- **Routing and budget:** Cloudflare DNS and a static status page support manual failover. The owner requires existing capacity and free-tier allowances only, with no paid-plan upgrades or billable resources. Check provider usage, GitHub Actions, registry storage, logging, backup storage and database egress before provisioning. If a gate needs a paid feature or would exceed an allowance, pause that gate. The standby covers application-host failure. PostgreSQL and Supabase remain shared dependencies.

## Phase 0 — Establish the release baseline

1. Inventory current app revision, schema through the applicable migrations, Supabase login and recovery configuration, PostgreSQL TLS and network restrictions, DNS, operators and existing backups. Inventory the primary UI and workflows for parity checks.
2. Prepare isolated staging with synthetic workbooks, reviews, accounts and at least two workspaces. Use separate PostgreSQL credentials and database, a separate Supabase test project with test MFA, and isolated email delivery. Set fixture and test build retention. Keep production secrets out of CI, staging, previews and image layers.
3. Assign operators for release, DNS, backups and recovery. Agree on recovery time for standby access and full service, maximum tolerable data loss, and restore drill frequency. Use the existing [backup and recovery runbook](docs/PHASE_1_BACKUP_RECOVERY.md) as the starting procedure.

**Acceptance:** Inventory and test matrix are recorded. Staging cannot reach production data or email. The operator, recovery targets and cost baseline are recorded.

## Phase 1 — Prove Amplify connectivity before building emergency mode

Deploy a disposable hosting-only Gen 3 prebuilt probe. Use a synthetic database endpoint with the same TLS, firewall and network restrictions as production. From the actual Amplify runtime and intended region, verify DNS, TCP and certificate validation, a bounded authenticated SQL read, connection reuse and timeout behavior. Verify Supabase HTTPS reachability. Confirm the production endpoint permits the same access path under its unchanged policy. If an exact endpoint check is necessary, use an explicitly authorized short-lived diagnostic login that can run a constant query such as `SELECT 1` and cannot read conference tables. Return only health status and remove the probe and credentials afterward.

Basic lacks private VPC connectivity. Treat any private-network or fixed-source-IP requirement that Basic cannot satisfy as a stop for live-data standby. Use the static status page while reviewing alternatives. [Amplify pricing and plan features](https://docs.aws.amazon.com/amplify/latest/userguide/pricing.html) · [Prebuilt deployment](https://docs.aws.amazon.com/amplify/latest/userguide/manual-deploys.html)

**Acceptance:** Evidence from the deployed runtime proves verified TLS and a working SQL round trip under the required policy. Pool usage and timeout are recorded. There are no broader firewall rules or weaker TLS settings. Proceed to emergency mode only after this gate passes.

The existing probe result recorded successful DNS, TCP, and Supabase HTTPS checks. PostgreSQL TLS verification failed, and staging SQL credentials were absent. The next probe must verify the certificate chain and hostname and then exercise an authenticated transaction on an isolated synthetic database, including a committed write and read-back.

## Phase 2 — Build portable artifacts

- Add a root-context Dockerfile and `.dockerignore`. Use a pinned Node.js 24 Debian/glibc base and install production dependencies from the lockfile on each target architecture, retaining optional dependencies and install scripts. Include browser assets, `IMPORT_FORMATS.md`, and the bundled quantized model. Run Node directly as a non-root user with an init process where needed for browser child reaping. Keep writable temporary storage and size shared memory for Chromium.
- Package and verify a matching native browser on both architectures, including its libraries, fonts and sandbox. The locked Puppeteer line supports Chrome for Testing versions with Linux ARM64 builds. A tested Debian Chromium build is a fallback. Leave the legacy `DYNO` switch unset. Verify ONNX Runtime CPU and Sharp/libvips loading on each target. Run genuine local inference and verify the selected mode and fallback behavior. Choose the primary sentiment mode using the workload baseline, preserving the existing selectable behavior. [Chrome for Testing platforms](https://github.com/GoogleChromeLabs/chrome-for-testing#supported-platforms) · [Puppeteer sandbox guidance](https://pptr.dev/troubleshooting) · [ONNX Runtime platform support](https://onnxruntime.ai/docs/get-started/with-javascript/node.html)
- Extend existing CI to build and smoke-test `linux/arm64` and `linux/amd64`. Produce one multi-architecture image and a separate Gen 3 prebuilt artifact from the same revision. Record digests and keep a known-good release. Use GitHub-hosted builders so the Oracle host keeps its capacity for production. [GitHub-hosted runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) · [Amplify GitHub Actions](https://docs.aws.amazon.com/amplify/latest/userguide/build-with-amplifygen3-github-actions.html)

**Acceptance:** Both native images start as non-root and pass import, PDF and sentiment smoke tests. The ARM64 build runs on the target VM class. The prebuilt artifact serves on Amplify in staging. Artifact metadata identifies the same commit and no build includes secrets.

The Debian Chromium package needs a container seccomp profile that permits its
namespace sandbox. For the staging smoke, use the
[Playwright v1.58.2 profile](https://raw.githubusercontent.com/microsoft/playwright/v1.58.2/utils/docker/seccomp_profile.json)
with SHA-256 `cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849`,
`--security-opt seccomp=/path/to/profile.json`, and `--shm-size=256m`.
Verify PDF generation under that profile on the actual host before accepting
the Coolify deployment.

## Phase 3 — Stage and release the full Coolify primary

- Configure HTTPS, a lightweight health check, trusted proxy handling, and runtime secrets. Set `NODE_ENV`, `PORT`, `DATABASE_URL`, `SUPABASE_URL`, and `SUPABASE_PUBLISHABLE_KEY`. Use verified PostgreSQL TLS and a trusted CA mount if required. Keep the Supabase admin secret outside the deployment. Verify client IP rate limiting through the real proxy and reject spoofed forwarding headers. Keep port 3000 internal. Restrict management access through OCI firewall rules and isolate other projects with their own networks, secrets and resource limits.
- Verify production schema compatibility before deploy. Run any approved schema operation separately from app startup. In staging, exercise full UI and API parity, login, trusted setup, MFA and recovery, roles and cross-workspace denials, uploads near the 25 MiB limit, analytics, support auditing, PDFs and sentiment. Use a synthetic concurrent workload to measure CPU, RAM, disk and DB connection headroom before sharing capacity with further projects.
- Add a bounded drain for deploys or use a controlled maintenance window with no active imports. Test termination during a job. Gate production deploys on successful CI and serialize releases. Keep the previous image digest and test rollback with the current schema. A code rollback must never trigger an automatic database restore. [Coolify health checks](https://coolify.io/docs/applications/configuration/health-checks) · [Coolify deployments](https://coolify.io/docs/applications/deployments/automatic-deployments)

**Acceptance:** The primary passes the parity, security and workload matrix. Upgrade and rollback are rehearsed on staging. Production cutover also requires the off-server recovery drill in Phase 5 to pass.

## Phase 4 — Add the writable standby

- Give each origin a distinct runtime database login. Use one database-controlled writer record, bound to those logins, and an operator identity that alone can transfer ownership. A mutation checks authority inside its transaction and holds the database lock through commit. Promotion takes the corresponding exclusive lock, waits for or aborts in-flight writes within a bounded deadline, and then changes ownership. Include old pooled connections, background tasks, and GET endpoints with side effects. DNS and deployment variables cannot grant write authority.
- Start with authenticated notes, decisions, and Action Queue edits, subject to existing workspace roles, trusted setup, and MFA. Show whether Amplify can accept saves and give an explicit response when write authority is unavailable. Enable imports, sentiment jobs, settings, administration, and support mutations once each has a passing runtime and retry test. Route PDFs according to the verified runtime capabilities. Keep private responses out of shared caches.
- Give each eligible write a stable operation ID. Store its outcome in the same database transaction as the mutation, scoped to the actor and workspace. A retry after an interrupted response checks the recorded outcome and returns it without applying another write. A reused ID with different content must be rejected. The client shows success after commit and gives the user a way to check an uncertain save.

**Acceptance:** Test writes through both origins before and after takeover. Keep Oracle reachable during a simulated partition and verify its stale sessions, queued tasks, and direct mutation attempts are denied after promotion. Cover in-flight commits, a dropped response after commit, duplicate retries, mismatched payloads, insufficient MFA, cross-workspace access, and both Amplify hostnames. Verify the standby within the selected plan's runtime and usage limits. Deploy the tested artifact with server-side secrets.

A disposable PostgreSQL prototype verified the locking approach with two
runtime logins under the same application role. An in-flight Oracle write
committed before promotion finished. Its existing session was denied on the
next write, Amplify committed a save after takeover, and failback fenced
Amplify. Both committed records remained present. Application integration,
retry reconciliation, and the hosted drill remain open.

## Phase 5 — Back up and rehearse recovery

For stakeholder write access, prove zero loss of acknowledged saves for each
covered failure. Include Oracle loss, interruption after a write commits
but before the client sees the result, and database loss. Oracle and Amplify
share PostgreSQL, so their failover drill covers app-host loss. For database
loss, periodic encrypted snapshots provide an independent restore point.
The zero-loss drill also requires a durable copy that survives the agreed
database failure before a save is acknowledged. Verify this within the
selected plan before granting stakeholder write access.

In each drill, reconcile the submitted operations against the recovered
records, including ambiguous saves and retries. Exercise an operator notice
when data integrity is uncertain and a follow-up after reconciliation.

- Follow the existing runbook for PostgreSQL exports or provider backups. Verify coverage of every workspace and document recovery of role grants and RLS. Back up Coolify configuration, the exact artifact references and recovery instructions. Inventory Supabase configuration and confirm its identity and MFA recovery path separately. A ConfQual DB dump cannot restore Supabase identities.
- Encrypt before transfer to independent off-server storage, with recovery keys and Coolify's `APP_KEY` stored separately from the archive and accessible to authorized operators without Oracle. Verify ciphertext integrity and monitor backup freshness. Retain dated generations within the approved storage budget. Keep temporary uploads and browser files out of backups.
- Rehearse from a clean host with a synthetic backup and isolated PostgreSQL and Supabase test endpoints. Restore configuration and data, verify counts and grants, deploy the known-good image, and test MFA and workspace isolation. Record elapsed time, backup age and restore evidence. [ConfQual recovery runbook](docs/PHASE_1_BACKUP_RECOVERY.md) · [Coolify instance backup](https://coolify.io/docs/core/backup-and-recovery/instance-backup)

**Acceptance:** An operator can retrieve, decrypt and restore an off-server backup with Oracle unavailable. The rehearsal meets the agreed recovery targets. Production cutover remains pending if restore evidence or cost coverage is missing.

## Phase 6 — Drill manual failover and failback

1. Preconfigure both HTTPS hostnames and the independent status page. Classify the outage. When PostgreSQL and Supabase are healthy, verify standby auth, transfer write authority in PostgreSQL, confirm Oracle is denied, and commit a synthetic standby write before switching the public link. If a shared dependency is unavailable, use the status page.
2. Simulate Oracle loss while saving and during a synthetic import. Reconcile committed operations before retrying and verify that Amplify can accept eligible edits. Recover interrupted imports and sentiment jobs through their verified retry paths. Communicate the status of uncertain saves.
3. Before failback, verify Oracle health, revision, TLS, MFA, and job state. Drain or abort in-flight Amplify writes, transfer authority back through PostgreSQL, and verify Amplify now declines writes. Confirm all acknowledged standby saves on Oracle before restoring the primary link. Record access recovery time, full recovery time, and quota usage.

**Acceptance:** The drill covers an Oracle-only outage and a shared-dependency failure. Operators demonstrate switch, rollback and failback without replaying writes or exposing data. Normal operation keeps standby checks lightweight and uses synthetic data for release testing.

## Phase 7 — Decide whether to automate

Compare the manual drill with the approved recovery targets. If automation is justified, pilot an external Cloudflare probe with multiple failure observations, independent standby readiness, alerts, a narrowly scoped DNS-write credential and an operator override. Test both origins' TLS and Host routing before a same-hostname DNS switch. Start with manual failback. Keep a documented fallback to the separate standby and status URLs. Cloudflare managed Load Balancing is a paid add-on. [Cloudflare DNS API](https://developers.cloudflare.com/api/dns/records/methods/edit/) · [Cloudflare Workers limits](https://developers.cloudflare.com/workers/platform/limits/) · [Cloudflare billing](https://developers.cloudflare.com/billing/understand/how-billing-works/)

**Acceptance:** Either the measured manual process meets the target, or staging proves the proposed automation handles repeated outages, a failed standby, shared-dependency failure, and rollback within free quotas before approval for production.

## Operating limits

Amplify Basic's seven-day idle pause applies to the managed backend, which this plan leaves disabled. Hosting still has compute, request and transfer limits. Record actual usage after drills and monitor separate CloudWatch and GitHub costs. If the free standby is exhausted, publish status and focus on restoring the primary. Oracle can reclaim idle Always Free instances, so keep the recovery materials usable independently of that VM. [AWS pricing and spend limits](https://docs.aws.amazon.com/amplify/latest/userguide/pricing.html) · [Amplify backend inactivity](https://docs.aws.amazon.com/amplify/latest/userguide/deploy-backend.html) · [Oracle Always Free policy](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm)
