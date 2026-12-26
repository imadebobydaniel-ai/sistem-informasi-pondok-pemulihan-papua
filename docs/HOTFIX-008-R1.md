# HOTFIX-008-R1 release runbook

Candidate base is 712e38101a4ba1da199f547dc42fe5c9e83d6dcc. Production is on hold. No live checks, writes, deployment or Billing changes were made. Existing synthetic results are accepted.

## Scope and evidence

The explicit Git list below is the complete inventory. Ship only the three HTML and three JS files through the existing web release process. Apply rules separately. Keep tests and this note out of web artifacts. Exclude HOTFIX-008-R1.patch, family-photos/test.png, logs, temporary files and browser profiles. Preserve tracked family-reference/directory.json and family-photos/owner-i-made-boby.jpg unchanged.

Only the rules delta was reviewed. Registration create, NIJ allocation, activation and audit predicates are unchanged. The new users delete condition requires clearance of a matching grant in the same commit. The administrator batches two profiles. In a focused demo-family replay the base accepted the audited delete without projection cleanup. The candidate returned 403 and the 1000-expression diagnostic on that deliberately incomplete commit (users delete L529, audit create L569 and overlapping L1262). The complete two-profile audited removal returned 200 and removed the cards and originals. The diagnostic remains reproducible on the denial. This identifies the reproduced case, without claiming all requests fit the limit. Grant-only removal returned 403. Atomic withdrawal and retry both succeeded.

Run node tests/family-browser.cjs from the repository root with Chrome installed or CHROME pointing to its executable. It uses a temporary local document, blocked network content, fake Firestore, real registration child generation and input handler, and the two family scripts. Chrome passed selection by internal substring for spouse and two of three dynamic children, independent manual values, parent input isolation, shared reads and suppression after withdrawal. The managed Windows GPU process failed on normal launch. The passing local-only run used a one-off Chrome sandbox override with host resolution blocked. The checked-in runner retains normal sandboxing. This fixture does not exercise full page layout, actual parent search, Auth or production Firestore.

Before web cutover use an isolated preview with synthetic data and no production endpoints. In a clean browser open registrasi.html, select married, search Nama Suami/Istri by a middle fragment, check name, NIJ, region and photo, select and overwrite manually. Generate three Nama Anak fields, select in first and last, keep middle manual, resize and verify retained values and one result panel per field. Exercise Data Orang Tua father and mother search, selection and clearing against the existing parent fixture. Compare with base and confirm no family-directory reads from parent typing. Check network for no users reads by family lookup. Record browser, revision and results. Do not submit a registration.

## Read budget

Only published cards count. With 41 private members and just the owner published, a cold miss costs 1 card read and a hit costs 2 reads. An empty query result costs at least 1 read. With 41 published, pages are 10+10+10+10+1. A cold miss costs 41, one match 42, ten matches 20 to 51 depending on early stopping. Three concurrent one-match searches measured 41+3=44 in the fixture. Five one-match searches within a warm minute cost 46 total from cold, versus 210 without reuse. At 100 such sessions daily that is 4,600 reads or 600 with only the owner. These are lookup estimates excluding other traffic, retries and admin rule reads. A full admin reconciliation adds 41 grant query reads plus 82 transactional reads at 41 grants, before dependencies and writes. Avoid routine reconciliation for single-profile changes.

The 350 ms debounce and two-character minimum precede normalized substring matching. Pages share in-flight reads for 60 seconds per tab. Every matching original is server checked. New or edited cards can lag one minute. Delivered content cannot be recalled. Public pagination permits enumeration. Never treat the ten-result cap as consent or a daily quota. Monitor existing Spark usage and halt rollout on unexpected growth. No new service is required.

## Production gates and owner continuity

1. Confirm the production project and database against the deployed configuration. Save the active rules source, release identifier, timestamp and current web revision outside the worktree. Freeze concurrent rules edits. Compare the active export with git show 712e38101a4ba1da199f547dc42fe5c9e83d6dcc:firestore.rules. Use git diff 712e38101a4ba1da199f547dc42fe5c9e83d6dcc -- firestore.rules for the candidate delta. Merge only the new reference helpers, matches and users delete guard into the active source. Preserve production-only changes. Resolve any overlapping allow, role or audit differences before proceeding. Verify both new collections start empty or account for every existing grant, card and image privately. Stop on orphaned or unauthorized data.
2. Compile the merged source in a disposable demo emulator. Recheck only affected authorization and audited deletion paths if the merge differs. Verify the active release identifier again. After separate release authorization publish only reviewed rules through the existing rules console and compare the active source. Keep the old public reader in place. Stage the updated Administrator editor and member service together in the controlled Administrator workflow before switching public scripts.
3. Sign in as an active Master or Super Admin. Locate I MADE BOBY in Database Jemaat by NIJ-PPP-ABE-001-2026, ABEPURA. Open the existing editor for that single record. Verify unique identity, active status, document ID equal to uid, matching allocation uid and NIJ, authorized spouse and child purposes and consent for the exact stored name, region and photo. Compare with the tracked owner portrait. The projection requires an existing JPEG, PNG or WebP data URL up to 850000 characters. A static path alone is insufficient. Stop on any mismatch. Do not edit the member, allocate another NIJ, use the static reference UUID as uid or bulk publish.
4. Only after approval choose Terbitkan referensi publik once and confirm. Do not click Save or Activate. Reconciliation refreshes existing grants only. Verify one private grant for the correct profile, one minimal card and its original. In a fresh signed-out preview confirm BOBY resolves once for both purposes and unrelated profiles remain absent. Keep the old reader until this passes. Then release the customer-facing files together and refresh cached assets.
5. For withdrawal use Cabut referensi publik first, before any separate deactivation. Verify absence in a fresh query and a missing original. A failed commit can leave the prior publication intact. Treat any failure as open, retry withdrawal, and suspend public directory reads through approved emergency rules if unresolved. Never rely on refresh for revocation. Reconciliation reports failed NIJs. A privileged write outside the workflow can bypass rules. Also remove any separately hosted copy and invalidate caches if consent is withdrawn.

## Rollback

Freeze publishing and retain audit evidence. Withdraw new grants using the manager editor while the candidate rules are available, verify absence and preserve all member, allocation and audit records. If withdrawal fails, close public list and image access immediately and check overlapping rules. Restore the captured web revision only if its static owner authorization remains valid. Otherwise keep the directory offline. Restore the captured rules after reconciling intervening changes and confirming both projection paths deny public access. Verify the authorized owner fallback, manual entry, parent isolation and absence of new public cards. Never restore removed grants automatically.

## Manual Git commands

Run in PowerShell on hotfix/family-reference-r1-20261226. Stop on any error, unexpected staged file or different branch. Confirm the remote branch does not trigger production deployment before pushing.

```powershell
git branch --show-current
git status --short
$release = @(
  'database-jemaat.html'
  'edit-jemaat-administrator.html'
  'firestore.rules'
  'registrasi.html'
  'sipapua-family-directory.js'
  'sipapua-family-reference-ui.js'
  'sipapua-spark-member.js'
  'tests/family-browser.cjs'
  'tests/family-projection.cjs'
  'docs/HOTFIX-008-R1.md'
)
git add -- $release
git diff --cached --check
git diff --cached --name-only
git diff --cached --stat
git commit --only -m "HOTFIX-008-R1: guard authorized family references and audited withdrawal" -- $release
git push -u origin HEAD:refs/heads/hotfix/family-reference-r1-20261226
```
