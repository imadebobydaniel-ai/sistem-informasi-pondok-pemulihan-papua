# HOTFIX-012 staging activation

Run the single staging activation script from the HOTFIX-012 candidate directory in an Owner-authenticated PowerShell session:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Activate-HOTFIX012-Staging.ps1
```

The script verifies the candidate descends from the pushed `bda446d` revision and validates the accepted R1 Hosting manifest. It reads live Firebase project, app, Hosting, and billing metadata and Cloudflare account, Worker, and subscription metadata before making changes. It stops if Firebase billing is enabled or linked, if Cloudflare reports an active `WORKERS_PAID` subscription, or if any identity/resource check is inconclusive. The workspace sandbox could not read the Owner Firebase/gcloud credentials, so live billing and plan status have not been asserted here; the script performs those Owner-side checks before any resource creation.

## Verified staging identities

| Service | Verified value |
| --- | --- |
| Firebase project and Hosting site | `sipapua-qr-stg-boby` |
| Firebase project number | `1058899168814` |
| Firebase Web App ID | `1:1058899168814:web:fe1ce62b49b5378cc1d9bf` |
| Cloudflare account ID | `7d3c39111c18d8d7dc9aee57197a32ad` |
| Cloudflare Workers subdomain | `bobydaniel4` |
| WIF pool | `sipapua-push-stg` |
| WIF provider | `cf-hotfix012-stg` |
| New Worker | `sipapua-notification-sender-stg` |
| New D1 database | `sipapua-notifications-stg` |
| Hosting preview channel | `hotfix012-notifications-rc01` |

The script uses only the existing Firebase staging Hosting site and its accepted R1 Hosting package as the base, overlays the HOTFIX-012 frontend files, and publishes a Hosting preview. It creates no production resources, does not deploy Firebase Functions or Firestore Rules, and does not change existing Cloudflare Workers or IAM grants. D1 schema initialization uses Wrangler `d1 execute --remote`.

## Exact IAM grant

The script creates one project custom role with only `cloudmessaging.messages.create`, then binds it only to the new Worker principal after checking the exact Worker ID and checking that this role has no existing bindings:

```text
Principal: principal://iam.googleapis.com/projects/1058899168814/locations/global/workloadIdentityPools/sipapua-push-stg/subject/worker:<new-staging-worker-id>
Role:      projects/sipapua-qr-stg-boby/roles/sipapuaHotfix012PushSender
Permission: cloudmessaging.messages.create
```

The WIF provider condition pins the same immutable Worker subject and requires `assertion.execution == 'deployed'`. No service account key or broad predefined role is used.

## Owner inputs

The script uses Wrangler’s existing authenticated OAuth/API-token session through the supported `wrangler auth token --json` command; it does not request a Global API Key or print the returned credential. If the session can create API tokens, the script creates an account-scoped token that expires after 30 minutes with only `Billing Read` and `Workers Scripts Read`, uses it for read-only checks, and revokes it during cleanup. If token creation is not authorized, it uses the existing Wrangler session for those same GET-only checks. Any failed or inconclusive billing check stops activation before resource creation. The script also prompts for the staging Firebase Web Push VAPID public key. Generated local Wrangler configuration is ignored by Git.

If a preflight check fails, the script stops and reports the check. Do not override its billing, resource-collision, manifest, identity, or IAM guards. Re-running after a partial cloud error may require Owner review because already-created staging resources are intentionally not overwritten or deleted.
