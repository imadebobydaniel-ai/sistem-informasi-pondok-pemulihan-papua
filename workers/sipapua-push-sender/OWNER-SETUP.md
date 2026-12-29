# HOTFIX-012 Owner activation guide

This guide prepares a separate staging sender. It does not deploy anything by itself. The current candidate has no deployed sender, no device tokens, and no cloud IAM changes. Run commands only in an Owner-authenticated PowerShell session. Keep billing disabled; stop if a CLI asks to enable billing, change plans, or exceed free quotas.

## 1. Stage-only configuration

Open PowerShell in the HOTFIX-012 candidate directory and set values only after verifying them in the existing Firebase/Cloudflare accounts:

```powershell
$Project = 'sipapua-qr-stg-boby'
$ProjectNumber = 'REPLACE_WITH_FIREBASE_PROJECTS_DESCRIBE_RESULT'
$WebAppId = 'REPLACE_WITH_VERIFIED_STAGING_WEB_APP_ID'
$CloudflareAccountId = 'REPLACE_WITH_OWNER_CLOUDFLARE_ACCOUNT_ID'
$StagingOrigin = 'REPLACE_WITH_EXACT_FIREBASE_PREVIEW_ORIGIN'
$Config = 'workers/sipapua-push-sender/wrangler.staging.jsonc'
$Template = 'workers/sipapua-push-sender/wrangler.staging.example.jsonc'
$BootstrapConfig = 'workers/sipapua-push-sender/wrangler.staging.bootstrap.jsonc'
$BootstrapTemplate = 'workers/sipapua-push-sender/wrangler.staging.bootstrap.example.jsonc'
$env:CLOUDFLARE_ACCOUNT_ID = $CloudflareAccountId
Copy-Item $Template $Config -Force
Copy-Item $BootstrapTemplate $BootstrapConfig -Force
```

Create the local, ignored `wrangler.staging.jsonc` by replacing template values with the verified project number, app ID, preview origin, and D1 ID returned by the commands below. Do not put Cloudflare tokens, Google keys, or FCM tokens in this file. Firebase web API keys, App Check site keys, VAPID public keys, and Worker URLs are public client configuration, not sender credentials.

Deploy this isolated Worker once using the bootstrap config (which intentionally has no `federated_credentials` entry) so Cloudflare assigns its Worker ID. Keep `GOOGLE_FCM` unavailable during bootstrap; the code returns 503 until the binding exists. Add only this new worker's D1 binding and public variables. Never add a route or binding to an existing SIPAPUA Worker.

```powershell
npx wrangler d1 create sipapua-notifications-stg
npx wrangler deploy --config $BootstrapConfig
npx wrangler deployments status --name sipapua-notification-sender-stg
```

Read the Worker ID from Cloudflare Workers & Pages → `sipapua-notification-sender-stg` → Settings → General. Use that exact ID below. The new worker should have no route; use its `workers.dev` URL as the browser endpoint.

## 2. Least-privilege Google trust

Verify that the staging project is not billing-linked before continuing. These commands enable only IAM, STS, and FCM APIs; they do not create compute resources. If any command proposes billing activation, stop.

```powershell
gcloud projects describe $Project --format='value(projectNumber)'
gcloud beta billing projects describe $Project
gcloud services enable iam.googleapis.com sts.googleapis.com fcm.googleapis.com --project=$Project
gcloud iam workload-identity-pools create sipapua-push-stg --project=$Project --location=global --display-name='SIPAPUA HOTFIX-012 staging sender'
gcloud iam workload-identity-pools providers create-oidc cf-hotfix012-stg --project=$Project --location=global --workload-identity-pool=sipapua-push-stg --display-name='SIPAPUA HOTFIX-012 staging sender' --issuer-uri="https://oidc.cloudflare.com/accounts/$CloudflareAccountId/federated" --attribute-mapping='google.subject=assertion.sub' --attribute-condition="assertion.sub == 'worker:REPLACE_WITH_EXACT_STAGING_WORKER_ID' && assertion.execution == 'deployed'"
gcloud iam roles create sipapuaHotfix012PushSender --project=$Project --title='SIPAPUA HOTFIX-012 FCM sender' --description='Send FCM messages only' --permissions=cloudmessaging.messages.create --stage=GA
$ProjectNumber = (gcloud projects describe $Project --format='value(projectNumber)').Trim()
$Principal = "principal://iam.googleapis.com/projects/$ProjectNumber/locations/global/workloadIdentityPools/workers/subject/worker:REPLACE_WITH_EXACT_STAGING_WORKER_ID"
gcloud projects add-iam-policy-binding $Project --member=$Principal --role="projects/$Project/roles/sipapuaHotfix012PushSender"
```

This uses direct WIF access: no service account and no JSON credential. `cloudmessaging.messages.create` is the only granted permission. The WIF provider condition is restricted to the new deployed staging Worker ID. Do not use a broad `roles/editor`, `roles/firebase.admin`, or `roles/owner` grant. See Cloudflare's [Google Cloud federation guide](https://developers.cloudflare.com/workers/configuration/federated-credentials/google-cloud/) and Google's [FCM IAM permissions](https://docs.cloud.google.com/iam/docs/roles-permissions/firebasecloudmessaging).

Set the exact provider resource in `wrangler.staging.jsonc` to `projects/$ProjectNumber/locations/global/workloadIdentityPools/sipapua-push-stg/providers/cf-hotfix012-stg`, restore the documented `federated_credentials` entry with `provider: "gcp"` and that `workload_identity_provider`, then apply the encryption key without echoing it:

```powershell
$key = [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
$key | npx wrangler secret put DEVICE_TOKEN_ENCRYPTION_KEY --config $Config
Remove-Variable key
npx wrangler d1 execute sipapua-notifications-stg --config $Config --file workers/sipapua-push-sender/schema.sql
npx wrangler deploy --config $Config
```

## 3. Stage web client and Hosting preview

Copy `sipapua-fcm-public-config.staging.example.js` to `sipapua-fcm-public-config.js` in the isolated staging release checkout. Fill the verified staging Firebase web config, registered App Check Enterprise site key, FCM VAPID public key, and new staging Worker's `workers.dev` URL. Register only the exact preview origin in `$StagingOrigin`; the sender rejects all other origins. Do not copy any sender credential into the web file.

Use the already approved R1 staging Hosting target/configuration and keep its existing publish allowlist. Run Hosting-only preview publication; do not include Functions, Firestore Rules, or Worker deployment in this command:

```powershell
firebase hosting:channel:deploy hotfix012-notifications-rc01 --project sipapua-qr-stg-boby --only REPLACE_WITH_VERIFIED_EXISTING_STAGING_HOSTING_TARGET
```

Replace the target placeholder with the exact existing R1 staging Hosting target from the approved release evidence; this repository snapshot has no `.firebaserc` or Hosting target, so it must not be guessed. `--only` here names a Hosting target (not the word `hosting`). Record the returned preview URL, update `$StagingOrigin` and the Worker variable, deploy only the new staging Worker, then republish the same Hosting preview with the completed public config. Confirm the App Check token audience is the staging Web App ID before accepting requests.

## 4. Candidate GitHub push (Owner-authenticated)

Restore the committed production-default `sipapua-fcm-public-config.js` before staging or pushing source. Then:

```powershell
git remote set-url origin https://github.com/imadebobydaniel-ai/sistem-informasi-pondok-pemulihan-papua.git
git push -u origin hotfix/012-integrated-notifications-20261229
gh pr create --base main --head hotfix/012-integrated-notifications-20261229 --title 'HOTFIX-012 integrated Inbox notifications' --body 'Adds opt-in web FCM client, isolated trusted sender, and mocked sender tests. Staging and mobile delivery remain pending Owner verification.'
```

No production deployment is authorized by this guide. Do not create a production sender/IAM grant or send a production broadcast without separate Owner authorization.
