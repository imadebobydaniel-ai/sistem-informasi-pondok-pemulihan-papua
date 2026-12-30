param([switch]$ResumeAfterSecret)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$Candidate = $PSScriptRoot
$Workspace = Split-Path -Parent $Candidate
$R1Release = Join-Path $Workspace 'HOTFIX011-R1-ADMIN-20261229\staging\hotfix011-r1-admin-rc01'
$Project = 'sipapua-qr-stg-boby'
$ProjectNumber = '1058899168814'
$WebAppId = '1:1058899168814:web:fe1ce62b49b5378cc1d9bf'
$FirebaseSite = 'sipapua-qr-stg-boby'
$Channel = 'hotfix012-notifications-rc01'
$CfAccountId = '7d3c39111c18d8d7dc9aee57197a32ad'
$CfWorkersSubdomain = 'bobydaniel4'
$WorkerName = 'sipapua-notification-sender-stg'
$DatabaseName = 'sipapua-notifications-stg'
$PoolId = 'sipapua-push-stg'
$ProviderId = 'cf-hotfix012-stg'
$WifDisplayName = 'SIPAPUA-H12-STG-Sender'
$RoleId = 'sipapuaHotfix012PushSender'
$RoleResource = "projects/$Project/roles/$RoleId"
$ExpectedSiteKey = '6LdjqU4uAAAAAPogRnvksQ6GYot1EK65RmRvM2MR'
$WorkerUrl = "https://$WorkerName.$CfWorkersSubdomain.workers.dev"
$Wrangler = Join-Path $Workspace 'QR-BACKEND-WIF-R1\wrangler-cli\node_modules\.bin\wrangler.cmd'
$Firebase = (Get-Command firebase.cmd -CommandType Application -ErrorAction Stop).Source
$Gcloud = (Get-Command gcloud.cmd -CommandType Application -ErrorAction Stop).Source
$Node = (Get-Command node.exe -CommandType Application -ErrorAction Stop).Source
$TempRelease = Join-Path ([IO.Path]::GetTempPath()) ('sipapua-hotfix012-' + [guid]::NewGuid().ToString('N'))
$CreatedRelease = $false
$CfToken = $null
$OwnerAuthToken = $null
$CreatedCfTokenId = $null
$workerExists = $false

foreach ($entry in @(@('Worker name',$WorkerName,63),@('D1 name',$DatabaseName,63),@('WIF pool ID',$PoolId,32),@('WIF provider ID',$ProviderId,32),@('IAM role ID',$RoleId,64),@('Firebase channel',$Channel,30))) {
    if ($entry[1].Length -gt $entry[2]) { throw "$($entry[0]) exceeds its configured maximum length of $($entry[2])." }
}
if ($PoolId -cnotmatch '^[a-z0-9-]{4,32}$' -or $ProviderId -cnotmatch '^[a-z0-9-]{4,32}$') { throw 'WIF pool/provider IDs violate Google Cloud identifier syntax or length limits.' }
if ($WifDisplayName.Length -gt 32) { throw 'WIF display name exceeds the Google Cloud 32 character limit.' }

function Invoke-OwnerCli([string]$Exe, [string[]]$Arguments, [string]$Label) {
    $oldPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        $output = & $Exe @Arguments 2>&1
        $exit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $oldPreference
    }
    if ($exit -ne 0) {
        $diagnostic = (($output | ForEach-Object { [string]$_ }) -join [Environment]::NewLine).Trim()
        $diagnostic = [regex]::Replace($diagnostic,'(?i)\bBearer\s+[^\s"'']+','Bearer [REDACTED]')
        $diagnostic = [regex]::Replace($diagnostic,'(?i)\b(?:cfoat|cfat)_[A-Za-z0-9_-]+','[REDACTED]')
        $diagnostic = [regex]::Replace($diagnostic,'\bAIza[0-9A-Za-z_-]{30,}\b','[REDACTED]')
        $diagnostic = [regex]::Replace($diagnostic,'(?i)(token|secret|api[ _-]?key|authorization)\s*[:=]\s*[^\s,;]+','$1=[REDACTED]')
        if ($diagnostic.Length -gt 2000) { $diagnostic = $diagnostic.Substring(0,2000) + ' [TRUNCATED]' }
        if (-not $diagnostic) { $diagnostic = '(no CLI diagnostic text)' }
        throw "$Label failed; no later activation steps were run. Sanitized CLI diagnostic: $diagnostic"
    }
    return ($output -join [Environment]::NewLine)
}

function Convert-OwnerJson([string]$Text, [string]$Label) {
    $objectStart = $Text.IndexOf('{')
    $arrayStart = $Text.IndexOf('[')
    $starts = @(@($objectStart,$arrayStart) | Where-Object { $_ -ge 0 })
    if (-not $starts.Count) { throw "$Label returned no JSON metadata." }
    $first = ($starts | Measure-Object -Minimum).Minimum
    $last = [Math]::Max($Text.LastIndexOf('}'),$Text.LastIndexOf(']'))
    if ($last -lt $first) { throw "$Label returned incomplete JSON metadata." }
    try { return $Text.Substring($first, $last - $first + 1) | ConvertFrom-Json }
    catch { throw "$Label returned invalid JSON metadata." }
}

function Test-ApiProperty([object]$Object, [string]$Name) {
    if ($null -eq $Object) { return $false }
    return $null -ne $Object.PSObject.Properties[$Name]
}

function Get-ApiValue([object]$Object, [string]$Name) {
    if (-not (Test-ApiProperty $Object $Name)) { return $null }
    return $Object.PSObject.Properties[$Name].Value
}

function Get-WorkerBindingApiProjection([object]$Binding) {
    $id = Get-ApiValue $Binding 'id'
    if (-not $id) { $id = Get-ApiValue $Binding 'database_id' }
    $text = if ((Get-ApiValue $Binding 'type') -ceq 'plain_text') { [string](Get-ApiValue $Binding 'text') } else { '' }
    return [ordered]@{
        name = [string](Get-ApiValue $Binding 'name')
        type = [string](Get-ApiValue $Binding 'type')
        text = $text
        id = [string]$id
        provider = [string](Get-ApiValue $Binding 'provider')
        workload_identity_provider = [string](Get-ApiValue $Binding 'workload_identity_provider')
    }
}

function Test-CloudflareD1Uuid([string]$Uuid) {
    return $Uuid -cmatch '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
}

function Get-D1Inventory([string]$ConfigPath) {
    $text = Invoke-OwnerCli $Wrangler @('d1','list','--json','--config',$ConfigPath) 'Cloudflare D1 inventory read'
    $trimmed = $text.Trim()
    if (-not $trimmed) { throw 'Cloudflare D1 inventory was empty; refusing to infer that no database exists.' }
    if ($trimmed -ceq '[]') { return @() }

    $parsed = Convert-OwnerJson $trimmed 'Cloudflare D1 inventory read'
    if (Test-ApiProperty $parsed 'result') {
        if ((Get-ApiValue $parsed 'success') -ne $true) { throw 'Cloudflare D1 inventory response was unsuccessful or incomplete.' }
        $resultProperty = $parsed.PSObject.Properties['result']
        if ([object]::ReferenceEquals($resultProperty.Value,$null)) { throw 'Cloudflare D1 inventory response had a null result.' }
        $rows = @($resultProperty.Value)
    } else {
        $rows = @($parsed)
    }

    foreach ($row in $rows) {
        $name = [string](Get-ApiValue $row 'name')
        $uuid = [string](Get-ApiValue $row 'uuid')
        if (-not $name -or -not (Test-CloudflareD1Uuid $uuid)) {
            throw 'Cloudflare D1 inventory contained a row with missing name or malformed UUID; refusing to create or bind a database.'
        }
    }
    return $rows
}

function Find-TargetD1([object[]]$Inventory) {
    $matches = @($Inventory | Where-Object { (Get-ApiValue $_ 'name') -ceq $DatabaseName })
    if ($matches.Count -gt 1) { throw 'Multiple Cloudflare D1 databases share the staging name; refusing to select one.' }
    if ($matches.Count -eq 0) { return $null }
    $uuid = [string](Get-ApiValue $matches[0] 'uuid')
    if (-not (Test-CloudflareD1Uuid $uuid)) { throw 'Existing staging D1 UUID is invalid; refusing to modify or create a database.' }
    return $matches[0]
}

function Get-WorkerCheckpoint([string]$ConfigPath, [string]$DatabaseId, [string]$ApiBase, [hashtable]$Headers, [string]$BootstrapOrigin) {
    $workerRecord = Invoke-RestMethod -Method Get -Uri "$ApiBase/accounts/$CfAccountId/workers/workers/$WorkerName" -Headers $Headers -TimeoutSec 30
    $workerResult = Get-ApiValue $workerRecord 'result'
    $workerId = [string](Get-ApiValue $workerResult 'id')
    if (-not (Test-ApiProperty $workerRecord 'success') -or (Get-ApiValue $workerRecord 'success') -ne $true -or $workerId -notmatch '^[A-Za-z0-9_-]{8,128}$') { throw 'Existing Worker metadata did not provide a valid immutable Worker ID.' }
    $text = Invoke-OwnerCli $Wrangler @('deployments','list','--name',$WorkerName,'--json','--config',$ConfigPath) 'Existing staging Worker deployment inventory'
    $deploymentData = Convert-OwnerJson $text 'Existing staging Worker deployment inventory'
    $deployments = @($deploymentData)
    if (Test-ApiProperty $deploymentData 'result') { $deployments = @(Get-ApiValue $deploymentData 'result') }
    if (-not $deployments.Count) { throw 'Existing Worker has no deployment metadata; refusing to replace or bootstrap it.' }
    $latest = $deployments | Sort-Object { [string](Get-ApiValue $_ 'created_on') } | Select-Object -Last 1
    $versions = @(Get-ApiValue $latest 'versions')
    $active = @($versions | Where-Object { [double](Get-ApiValue $_ 'percentage') -eq 100 })
    if ($active.Count -ne 1) { throw 'Existing Worker does not have exactly one 100% active version; refusing to modify it.' }
    $versionId = [string](Get-ApiValue $active[0] 'version_id')
    if ($versionId -notmatch '^[0-9a-fA-F-]{36}$') { throw 'Existing Worker active version ID is malformed; refusing to modify it.' }
    $versionText = Invoke-OwnerCli $Wrangler @('versions','view',$versionId,'--name',$WorkerName,'--json','--config',$ConfigPath) 'Existing staging Worker active version read'
    $version = Convert-OwnerJson $versionText 'Existing staging Worker active version read'
    if (Test-ApiProperty $version 'result') { $version = Get-ApiValue $version 'result' }
    if ([string](Get-ApiValue $version 'id') -cne $versionId) { throw 'Wrangler versions view returned a version ID different from the active deployment version.' }
    $resources = Get-ApiValue $version 'resources'
    $bindings = @(Get-ApiValue $resources 'bindings')
    if (-not $bindings.Count) { throw 'Existing Worker version omitted bindings; refusing to infer checkpoint compatibility.' }
    $versionApiResponse = Invoke-RestMethod -Method Get -Uri "$ApiBase/accounts/$CfAccountId/workers/workers/$workerId/versions/$versionId" -Headers $Headers -TimeoutSec 30
    if (-not (Test-ApiProperty $versionApiResponse 'success') -or (Get-ApiValue $versionApiResponse 'success') -ne $true) { throw 'Cloudflare Worker Version API did not confirm a successful version read.' }
    $apiVersion = Get-ApiValue $versionApiResponse 'result'
    if ([string](Get-ApiValue $apiVersion 'id') -cne $versionId) { throw 'Cloudflare Worker Version API returned a version ID different from the active deployment version.' }
    # Normalize Cloudflare Worker Version API binding formats.
    $apiBindings = @(
        (Get-ApiValue $apiVersion 'bindings') |
        Where-Object { $null -ne $_ }
    )

    if ($apiBindings.Count -eq 0) {
        $apiEnv = Get-ApiValue $apiVersion 'env'

        if ($null -ne $apiEnv) {
            $apiBindings = @(
                foreach ($entry in $apiEnv.PSObject.Properties) {
                    if ($null -eq $entry.Value) {
                        throw 'Invalid Worker API environment binding.'
                    }

                    $binding = [ordered]@{
                        name = $entry.Name
                    }

                    foreach ($property in $entry.Value.PSObject.Properties) {
                        if ($property.Name -eq 'name') {
                            if ([string]$property.Value -cne $entry.Name) {
                                throw 'Worker API environment binding name mismatch.'
                            }
                        } else {
                            $binding[$property.Name] = $property.Value
                        }
                    }

                    [pscustomobject]$binding
                }
            )
        }
    }

    if ($apiBindings.Count -eq 0) {
        $apiResources = Get-ApiValue $apiVersion 'resources'

        $apiBindings = @(
            (Get-ApiValue $apiResources 'bindings') |
            Where-Object { $null -ne $_ }
        )
    }

    if ($apiBindings.Count -eq 0) {
        throw 'Cloudflare Worker Version API omitted bindings; refusing to infer checkpoint compatibility.'
    }

    foreach ($apiBinding in $apiBindings) {
        if (-not (Get-ApiValue $apiBinding 'name') -or
            -not (Get-ApiValue $apiBinding 'type')) {
            throw 'Cloudflare Worker API returned an invalid binding.'
        }
    }

    Write-Host "PASS: Worker API normalized $($apiBindings.Count) bindings"
    $apiBindingMismatches = [Collections.Generic.List[string]]::new()
    $bindingNames = @(@($bindings | ForEach-Object { [string](Get-ApiValue $_ 'name') }) + @($apiBindings | ForEach-Object { [string](Get-ApiValue $_ 'name') }) | Sort-Object -Unique)
    foreach ($bindingName in $bindingNames) {
        $wranglerRows = @($bindings | Where-Object { (Get-ApiValue $_ 'name') -ceq $bindingName })
        $apiRows = @($apiBindings | Where-Object { (Get-ApiValue $_ 'name') -ceq $bindingName })
        if ($wranglerRows.Count -ne $apiRows.Count) { $apiBindingMismatches.Add("$bindingName count Wrangler=$($wranglerRows.Count), API=$($apiRows.Count)"); continue }
        if ($wranglerRows.Count -eq 1) {
            $wranglerProjection = Get-WorkerBindingApiProjection $wranglerRows[0] | ConvertTo-Json -Depth 8 -Compress
            $apiProjection = Get-WorkerBindingApiProjection $apiRows[0] | ConvertTo-Json -Depth 8 -Compress
            if ($wranglerProjection -cne $apiProjection) { $apiBindingMismatches.Add("$bindingName metadata differs between Wrangler and Worker Version API") }
        }
    }
    if ($apiBindingMismatches.Count -gt 0) { throw ('Wrangler/Worker Version API binding mismatch: ' + ($apiBindingMismatches -join '; ') + '. Worker was not modified.') }
    $unexpectedBindings = @($bindings | Where-Object { (Get-ApiValue $_ 'name') -notin @('DEVICE_DB','FIREBASE_PROJECT_ID','FIREBASE_PROJECT_NUMBER','FIREBASE_WEB_APP_ID','ALLOWED_ORIGIN','GOOGLE_FCM','DEVICE_TOKEN_ENCRYPTION_KEY') })
    if ($unexpectedBindings.Count -gt 0) { throw 'Existing Worker contains bindings outside the approved HOTFIX-012 resource set; refusing to overwrite it.' }
    $d1 = @($bindings | Where-Object { (Get-ApiValue $_ 'type') -ceq 'd1' -and (Get-ApiValue $_ 'name') -ceq 'DEVICE_DB' })
    $boundDatabaseId = if ($d1.Count -eq 1) { Get-ApiValue $d1[0] 'id' } else { $null }
    if (-not $boundDatabaseId -and $d1.Count -eq 1) { $boundDatabaseId = Get-ApiValue $d1[0] 'database_id' }
    if ($d1.Count -ne 1 -or [string]$boundDatabaseId -cne $DatabaseId) { throw 'Existing Worker D1 binding does not exactly match the verified staging database UUID.' }
    $expectedText = [ordered]@{
        FIREBASE_PROJECT_ID = $Project
        FIREBASE_PROJECT_NUMBER = $ProjectNumber
        FIREBASE_WEB_APP_ID = $WebAppId
    }
    $bindingMismatches = [Collections.Generic.List[string]]::new()
    foreach ($name in $expectedText.Keys) {
        $rows = @($bindings | Where-Object { (Get-ApiValue $_ 'name') -ceq $name })
        if ($rows.Count -ne 1) { $bindingMismatches.Add("$name count=$($rows.Count), expected exactly one") ; continue }
        $actualType = [string](Get-ApiValue $rows[0] 'type')
        $actualText = Get-ApiValue $rows[0] 'text'
        if ($actualType -cne 'plain_text') { $bindingMismatches.Add("$name type='$actualType', expected 'plain_text'") }
        elseif ([string]$actualText -cne [string]$expectedText[$name]) { $bindingMismatches.Add("$name value='$actualText', expected='$($expectedText[$name])'") }
    }
    $originRows = @($bindings | Where-Object { (Get-ApiValue $_ 'name') -ceq 'ALLOWED_ORIGIN' })
    if ($originRows.Count -ne 1) { $bindingMismatches.Add("ALLOWED_ORIGIN count=$($originRows.Count), expected exactly one") }
    else {
        $originType = [string](Get-ApiValue $originRows[0] 'type')
        $originValue = [string](Get-ApiValue $originRows[0] 'text')
        $isBootstrapOrigin = $originValue -ceq $BootstrapOrigin
        $isExactChannelOrigin = $originValue -cmatch '^https://sipapua-qr-stg-boby--hotfix012-notifications-rc01(?:-[a-z0-9-]+)?\.web\.app$'
        if ($originType -cne 'plain_text') { $bindingMismatches.Add("ALLOWED_ORIGIN type='$originType', expected 'plain_text'") }
        elseif (-not ($isBootstrapOrigin -or $isExactChannelOrigin)) { $bindingMismatches.Add("ALLOWED_ORIGIN value='$originValue', expected bootstrap '$BootstrapOrigin' or an exact hotfix012-notifications-rc01 preview host") }
    }
    if ($bindingMismatches.Count -gt 0) { throw ('Existing Worker binding mismatch: ' + ($bindingMismatches -join '; ') + '. Worker was not modified.') }
    $federated = @($bindings | Where-Object { (Get-ApiValue $_ 'name') -ceq 'GOOGLE_FCM' })
    if ($federated.Count -gt 0 -and ($federated.Count -ne 1 -or (Get-ApiValue $federated[0] 'type') -cne 'federated_credential' -or (Get-ApiValue $federated[0] 'provider') -cne 'gcp' -or (Get-ApiValue $federated[0] 'workload_identity_provider') -cne "projects/$ProjectNumber/locations/global/workloadIdentityPools/$PoolId/providers/$ProviderId")) {
        throw 'Existing Worker has a mismatched FCM federation binding; refusing to overwrite it.'
    }
    $secrets = @($bindings | Where-Object { (Get-ApiValue $_ 'name') -ceq 'DEVICE_TOKEN_ENCRYPTION_KEY' })
    if ($secrets.Count -gt 0 -and ($secrets.Count -ne 1 -or (Get-ApiValue $secrets[0] 'type') -cne 'secret_text')) { throw 'Existing Worker token encryption binding has an unexpected type; refusing to replace it.' }
    return [pscustomobject]@{ Id = $workerId; VersionId = $versionId; Origin = [string](Get-ApiValue $originRows[0] 'text'); HasWif = ($federated.Count -eq 1); HasEncryptionKey = ($secrets.Count -eq 1) }
}

function Get-CloudflareSubscriptionInventory([hashtable]$Headers, [string]$ApiBase) {
    $allRows = [Collections.Generic.List[object]]::new()
    $page = 1
    $pageSize = 50
    $expectedTotal = $null
    $expectedPages = $null
    do {
        try {
            $response = Invoke-RestMethod -Method Get -Uri "$ApiBase/accounts/$CfAccountId/subscriptions?page=$page&per_page=$pageSize" -Headers $Headers -TimeoutSec 30
        } catch { throw 'Cloudflare Billing:Read verification failed; plan status could not be proven.' }

        $successValue = Get-ApiValue $response 'success'
        if (-not (Test-ApiProperty $response 'success') -or $successValue -ne $true) {
            throw 'Cloudflare subscription response was incomplete or unsuccessful; plan status could not be proven.'
        }
        $resultProperty = $response.PSObject.Properties['result']
        if ($null -eq $resultProperty) {
            throw 'Cloudflare subscription response omitted result; plan status could not be proven.'
        }
        $pageRowsValue = $resultProperty.Value
        if ([object]::ReferenceEquals($pageRowsValue,$null)) { throw 'Cloudflare subscription response contained a null result; plan status could not be proven.' }
        $pageRows = @($pageRowsValue)
        if ($pageRows.Count -gt $pageSize) { throw 'Cloudflare returned more subscription rows than requested; plan status could not be proven.' }

        $resultInfo = Get-ApiValue $response 'result_info'
        if ($null -ne $resultInfo) {
            if (Test-ApiProperty $resultInfo 'total_count') {
                $rawTotal = Get-ApiValue $resultInfo 'total_count'
                $parsedTotal = 0L
                if (-not [long]::TryParse([string]$rawTotal,[ref]$parsedTotal) -or $parsedTotal -lt 0) {
                    throw 'Cloudflare returned an invalid subscription total_count; plan status could not be proven.'
                }
                if ($null -ne $expectedTotal -and $expectedTotal -ne $parsedTotal) {
                    throw 'Cloudflare subscription total_count changed during pagination; plan status could not be proven.'
                }
                $expectedTotal = $parsedTotal
            }
            if (Test-ApiProperty $resultInfo 'total_pages') {
                $rawPages = Get-ApiValue $resultInfo 'total_pages'
                $parsedPages = 0
                if (-not [int]::TryParse([string]$rawPages,[ref]$parsedPages) -or $parsedPages -lt 0) {
                    throw 'Cloudflare returned an invalid subscription total_pages; plan status could not be proven.'
                }
                if ($null -ne $expectedPages -and $expectedPages -ne $parsedPages) {
                    throw 'Cloudflare subscription total_pages changed during pagination; plan status could not be proven.'
                }
                $expectedPages = $parsedPages
            }
        }

        foreach ($row in $pageRows) { $allRows.Add($row) }
        if ($null -ne $expectedTotal -and $allRows.Count -gt $expectedTotal) {
            throw 'Cloudflare returned more subscription rows than total_count; plan status could not be proven.'
        }
        if ($null -ne $expectedPages) {
            if ($expectedPages -eq 0) {
                if ($page -ne 1 -or $allRows.Count -ne 0) { throw 'Cloudflare returned inconsistent empty pagination metadata.' }
                $hasNextPage = $false
            } else {
                $hasNextPage = $page -lt $expectedPages
                if ($hasNextPage -and $pageRows.Count -eq 0) { throw 'Cloudflare omitted an expected subscription page; plan status could not be proven.' }
            }
        } elseif ($null -ne $expectedTotal) {
            $hasNextPage = $allRows.Count -lt $expectedTotal
            if ($hasNextPage -and $pageRows.Count -eq 0) { throw 'Cloudflare omitted subscription rows declared by total_count.' }
        } else {
            # APIs may omit all pagination metadata. A short page is the documented end marker;
            # a full page requires another request, and an empty/nonterminal page is rejected.
            $hasNextPage = $pageRows.Count -eq $pageSize
        }

        if ($hasNextPage) {
            $page++
            if ($page -gt 10000) { throw 'Cloudflare subscription pagination exceeded the safety limit; plan status could not be proven.' }
        }
    } while ($hasNextPage)

    if ($null -ne $expectedTotal -and $allRows.Count -ne $expectedTotal) {
        throw 'Cloudflare subscription pagination did not reach total_count; plan status could not be proven.'
    }
    if ($null -ne $expectedPages -and $page -ne [Math]::Max(1,$expectedPages)) {
        throw 'Cloudflare subscription pagination did not reach total_pages; plan status could not be proven.'
    }
    return $allRows.ToArray()
}


function Convert-GcloudNamedInventory([string]$Text, [string]$Label) {
    $trimmed = $Text.Trim()

    if ($trimmed -match '^\[\s*\]$') {
        return
    }

    if (-not $trimmed.StartsWith('[') -or
        -not $trimmed.EndsWith(']')) {
        throw "$Label returned an unexpected inventory format."
    }

    $parsed = Convert-OwnerJson $trimmed $Label

    if ($null -eq $parsed) {
        throw "$Label returned invalid non-empty inventory metadata."
    }

    foreach ($item in $parsed) {
        foreach ($row in @($item)) {
            if ($null -eq $row -or
                -not (Test-ApiProperty $row 'name') -or
                -not (Get-ApiValue $row 'name')) {
                throw "$Label contained a resource without a valid name."
            }

            $row
        }
    }
}

function Get-WifPoolList {
    $text = Invoke-OwnerCli $Gcloud @('iam','workload-identity-pools','list',"--project=$Project",'--location=global','--format=json','--verbosity=error') 'Google WIF pool inventory'
    Convert-GcloudNamedInventory $text 'Google WIF pool inventory'
}

function Get-WifProviderList {
    $text = Invoke-OwnerCli $Gcloud @('iam','workload-identity-pools','providers','list',"--workload-identity-pool=$PoolId","--project=$Project",'--location=global','--format=json','--verbosity=error') 'Google WIF provider inventory'
    Convert-GcloudNamedInventory $text 'Google WIF provider inventory'
}


function Assert-ExactFcmRole {
    $roleDetailText = Invoke-OwnerCli $Gcloud @(
        'iam','roles','describe',$RoleId,
        "--project=$Project",
        '--format=json',
        '--verbosity=error'
    ) 'Exact staging FCM role detail read'

    $roleDetail = Convert-OwnerJson $roleDetailText 'Exact staging FCM role detail read'

    $permissions = @(
        (Get-ApiValue $roleDetail 'includedPermissions') |
        Where-Object { $null -ne $_ }
    )

    if ((Get-ApiValue $roleDetail 'name') -cne $RoleResource -or
        (Get-ApiValue $roleDetail 'deleted') -eq $true -or
        $permissions.Count -ne 1 -or
        $permissions[0] -cne 'cloudmessaging.messages.create') {
        throw 'FCM role verification failed; refusing to grant broader permissions.'
    }

    Write-Host 'PASS: Exact FCM custom role permission verified'
}

function Get-ProjectRoleList {
    $text = Invoke-OwnerCli $Gcloud @('iam','roles','list',"--project=$Project",'--format=json','--verbosity=error') 'Google project role inventory'
    Convert-GcloudNamedInventory $text 'Google project role inventory'
}

function Get-ProjectPolicy {
    $text = Invoke-OwnerCli $Gcloud @('projects','get-iam-policy',$Project,'--format=json','--verbosity=error') 'Google project IAM policy read'
    return Convert-OwnerJson $text 'Google project IAM policy read'
}

function Publish-Preview([string]$FirebaseConfig) {
    $text = Invoke-OwnerCli $Firebase @('hosting:channel:deploy',$Channel,'--project',$Project,'--config',$FirebaseConfig,'--no-authorized-domains','--non-interactive','--json') 'Firebase Hosting preview deployment'
    $result = Convert-OwnerJson $text 'Firebase Hosting preview deployment'
    if ($result.status -ne 'success') { throw 'Firebase did not confirm the staging preview deployment.' }
    $url = [string]$result.result.$FirebaseSite.url
    $url = $url.TrimEnd('/')
    if ($url -cnotmatch '^https://sipapua-qr-stg-boby--hotfix012-notifications-rc01-[a-z0-9-]+\.web\.app$') {
        throw 'Firebase returned an unexpected preview origin; activation stopped.'
    }
    return $url
}

function Get-ManifestFiles([string]$PublicRoot) {
    $map = [ordered]@{}
    foreach ($file in Get-ChildItem -LiteralPath $PublicRoot -File -Recurse -Force) {
        if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'A symlink/reparse point is present in the Hosting package.' }
        $relative = $file.FullName.Substring($PublicRoot.Length + 1).Replace('\','/')
        $map[$relative] = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    return $map
}

try {
    if (-not (Test-Path -LiteralPath $Wrangler -PathType Leaf)) { throw 'Approved local Wrangler CLI was not found at QR-BACKEND-WIF-R1\wrangler-cli.' }
    if (-not (Test-Path -LiteralPath (Join-Path $R1Release 'verify-manifest.cjs') -PathType Leaf)) { throw 'Accepted HOTFIX-011-R1 staging package is missing.' }
    if (-not (Test-Path -LiteralPath (Join-Path $R1Release 'hotfix011-r1-staging-manifest.json') -PathType Leaf)) { throw 'Accepted HOTFIX-011-R1 staging manifest is missing.' }

    $git = (Get-Command git.exe -CommandType Application -ErrorAction Stop).Source
    $candidateCommit = (Invoke-OwnerCli $git @('-C',$Candidate,'rev-parse','HEAD') 'Candidate commit check').Trim()
    Invoke-OwnerCli $git @('-C',$Candidate,'merge-base','--is-ancestor','bda446d974a4cb2a0d3b4eca69ff2bc8106dbd85',$candidateCommit) 'Owner-verified HOTFIX-012 ancestry check' | Out-Null

    $r1Manifest = Get-Content -LiteralPath (Join-Path $R1Release 'hotfix011-r1-staging-manifest.json') -Raw | ConvertFrom-Json
    if ($r1Manifest.hostingSite -cne $FirebaseSite -or $r1Manifest.stagingProject -cne $Project -or
        $r1Manifest.publicDirectory -cne 'public' -or $r1Manifest.deploymentScope -cne 'hosting-preview-only' -or
        $r1Manifest.functionsIncluded -ne $false) { throw 'HOTFIX-011-R1 Hosting metadata does not match the approved staging-only target.' }
    Invoke-OwnerCli $Node @((Join-Path $R1Release 'verify-manifest.cjs')) 'Accepted HOTFIX-011-R1 manifest verification' | Out-Null

    # Read-only identity and billing gates run before any resource creation.
    Invoke-OwnerCli $Firebase @('login:list') 'Firebase CLI authentication check' | Out-Null
    $activeGcloud = (Invoke-OwnerCli $Gcloud @('auth','list','--filter=status:ACTIVE','--format=value(account)','--verbosity=error') 'Google CLI authentication check').Trim()
    if (-not $activeGcloud) { throw 'No active Owner Google account was found.' }
    $projectMetadata = Convert-OwnerJson (Invoke-OwnerCli $Gcloud @('projects','describe',$Project,'--format=json','--verbosity=error') 'Firebase staging project metadata read') 'Firebase staging project metadata read'
    if ([string]$projectMetadata.projectNumber -cne $ProjectNumber) { throw 'Firebase staging project number differs from the accepted R1 metadata.' }
    $billing = Convert-OwnerJson (Invoke-OwnerCli $Gcloud @('billing','projects','describe',$Project,'--format=json','--verbosity=error') 'Firebase billing status read') 'Firebase billing status read'
    if ($billing.billingEnabled -ne $false -or -not [string]::IsNullOrEmpty([string]$billing.billingAccountName)) {
        throw 'Firebase billing is enabled or linked. Staging activation stopped without changing billing.'
    }

    $firebaseApps = Convert-OwnerJson (Invoke-OwnerCli $Firebase @('apps:list','WEB','--project',$Project,'--json') 'Firebase Web App metadata read') 'Firebase Web App metadata read'
    $apps = @($firebaseApps.result | Where-Object { $_.appId -ceq $WebAppId })
    if ($firebaseApps.status -ne 'success' -or $apps.Count -ne 1) { throw 'The verified staging Firebase Web App ID was not found exactly once.' }
    $sites = Convert-OwnerJson (Invoke-OwnerCli $Firebase @('hosting:sites:list','--project',$Project,'--json') 'Firebase Hosting site metadata read') 'Firebase Hosting site metadata read'

$h12SiteRows = @($sites | ForEach-Object {
    $prop = $_.PSObject.Properties['result']
    if ($null -ne $prop) { $prop.Value } else { $_ }
} | ForEach-Object {
    $prop = $_.PSObject.Properties['sites']
    if ($null -ne $prop) { $prop.Value } else { $_ }
})

$siteIds = @($h12SiteRows | ForEach-Object {
    $id = [string]($_ | Select-Object -ExpandProperty siteId -ErrorAction SilentlyContinue)
    $name = [string]($_ | Select-Object -ExpandProperty name -ErrorAction SilentlyContinue)
    $legacy = [string]($_ | Select-Object -ExpandProperty site -ErrorAction SilentlyContinue)

    if ($id) { $id }
    elseif ($legacy) { $legacy }
    elseif ($name -match '^projects/[^/]+/sites/([^/]+)$') {
        $Matches[1]
    }
    elseif ($name) { $name }
})
    if ($sites.status -ne 'success' -or $siteIds -cnotcontains $FirebaseSite) { throw 'The accepted staging Hosting site is not present in the verified Firebase project.' }

    $wranglerIdentity = Invoke-OwnerCli $Wrangler @('whoami') 'Cloudflare Wrangler identity check'
    if ($wranglerIdentity -notmatch [regex]::Escape($CfAccountId)) { throw 'Wrangler is not authenticated to the verified staging Cloudflare account.' }

    # Reuse the already authenticated Wrangler OAuth session. Create an account-scoped,
    # short-lived read-only API token only if that session is authorized to create tokens.
    # Otherwise use Wrangler's supported auth token directly for GET-only verification calls.
    $wranglerAuth = Convert-OwnerJson (Invoke-OwnerCli $Wrangler @('auth','token','--json') 'Cloudflare Wrangler session token read') 'Cloudflare Wrangler session token read'
    if ($wranglerAuth.type -cnotin @('oauth','api_token') -or -not $wranglerAuth.token) {
        throw 'Wrangler must have an Owner OAuth/API-token session; API-key authentication is not used.'
    }
    $OwnerAuthToken = [string]$wranglerAuth.token
    $ownerHeaders = @{ Authorization = "Bearer $OwnerAuthToken" }
    $headers = $ownerHeaders
    $apiBase = 'https://api.cloudflare.com/client/v4'
    try {
        $permissionResponse = Invoke-RestMethod -Method Get -Uri "$apiBase/user/tokens/permission_groups" -Headers $ownerHeaders -TimeoutSec 30
        $permissionResultProperty = if (Test-ApiProperty $permissionResponse 'result') { $permissionResponse.PSObject.Properties['result'] } else { $null }
        $permissionRows = if ($null -ne $permissionResultProperty) { @($permissionResultProperty.Value) } else { @() }
        $permissionSuccess = Get-ApiValue $permissionResponse 'success'
        $billingPermission = $null
        $workerPermission = $null
        foreach ($permissionRow in $permissionRows) {
            $permissionName = [string](Get-ApiValue $permissionRow 'name')
            $permissionScopes = @(Get-ApiValue $permissionRow 'scopes')
            $permissionSelectable = Get-ApiValue $permissionRow 'is_selectable'
            if ($permissionSelectable -ne $true) { continue }
            if ($permissionScopes -cnotcontains 'com.cloudflare.api.account') { continue }
            if ($permissionName -ceq 'Billing Read') { $billingPermission = $permissionRow }
            if ($permissionName -ceq 'Workers Scripts Read') { $workerPermission = $permissionRow }
        }
        if ($permissionSuccess -eq $true -and $billingPermission -and $workerPermission) {
            $billingPermissionId = [string](Get-ApiValue $billingPermission 'id')
            $workerPermissionId = [string](Get-ApiValue $workerPermission 'id')
            if (-not $billingPermissionId -or -not $workerPermissionId) { throw 'Cloudflare permission metadata omitted a required permission ID.' }
            $tokenRequest = @{
                name = 'SIPAPUA HOTFIX-012 staging read-only preflight'
                policies = @(@{
                    effect = 'allow'
                    resources = @{ "com.cloudflare.api.account.$CfAccountId" = '*' }
                    permission_groups = @(@{ id = $billingPermissionId },@{ id = $workerPermissionId })
                })
                expires_on = [DateTime]::UtcNow.AddMinutes(30).ToString("yyyy-MM-ddTHH:mm:ssZ")
            }
            try {
                $createdToken = Invoke-RestMethod -Method Post -Uri "$apiBase/user/tokens" -Headers $ownerHeaders -ContentType 'application/json' -Body ($tokenRequest | ConvertTo-Json -Depth 12 -Compress) -TimeoutSec 30
                $createdTokenResult = Get-ApiValue $createdToken 'result'
                if ((Get-ApiValue $createdToken 'success') -eq $true -and $null -ne $createdTokenResult) {
                    $CreatedCfTokenId = [string](Get-ApiValue $createdTokenResult 'id')
                    $CfToken = [string](Get-ApiValue $createdTokenResult 'value')
                    if ($CreatedCfTokenId -and $CfToken) { $headers = @{ Authorization = "Bearer $CfToken" } }
                }
            } catch {
                # Existing Wrangler auth may be permitted to read but not mint API tokens.
                # The fallback below remains GET-only and keeps the billing check mandatory.
            }
        }
    } catch {
        # Token permission inventory is optional; read-only account verification below is not.
    }
    $subscriptions = @(Get-CloudflareSubscriptionInventory $headers $apiBase)
    foreach ($subscription in $subscriptions) {
        $ratePlan = Get-ApiValue $subscription 'rate_plan'
        $planId = [string](Get-ApiValue $ratePlan 'id')
        $subscriptionState = [string](Get-ApiValue $subscription 'state')
        if (-not $planId -or -not $subscriptionState) {
            throw 'Cloudflare returned an incomplete subscription row; plan status could not be proven.'
        }
    }
    $activeWorkersPaid = @($subscriptions | Where-Object {
        $ratePlan = Get-ApiValue $_ 'rate_plan'
        $planId = [string](Get-ApiValue $ratePlan 'id')
        $subscriptionState = [string](Get-ApiValue $_ 'state')
        $planId -ieq 'WORKERS_PAID' -and $subscriptionState -notin @('Cancelled','Expired')
    })
    if ($activeWorkersPaid.Count -gt 0) { throw 'Cloudflare reports an active Workers Paid subscription; no resource activation was performed.' }

    try {
        $existingWorker = Invoke-RestMethod -Method Get -Uri "$apiBase/accounts/$CfAccountId/workers/workers/$WorkerName" -Headers $headers -TimeoutSec 30
        if (-not (Test-ApiProperty $existingWorker 'success')) { throw 'Cloudflare Worker response omitted success; refusing to create or replace a Worker.' }
        if ((Get-ApiValue $existingWorker 'success') -eq $true) { $workerExists = $true }
        else { throw 'Cloudflare Worker lookup returned an unsuccessful response without an HTTP 404; refusing to create or replace a Worker.' }
    } catch {
        if ($_.Exception.Message -like '*omitted success*' -or $_.Exception.Message -like '*unsuccessful response*') { throw }
        $status = 0
        if ($_.Exception.Response -and $_.Exception.Response.StatusCode) { $status = [int]$_.Exception.Response.StatusCode }
        if ($status -ne 404) { throw 'Worker metadata check failed; refusing to create or replace a Worker.' }
    }
    $vapidKey = (Read-Host 'Verified staging FCM Web Push VAPID public key').Trim()
    if ($vapidKey -notmatch '^[A-Za-z0-9_-]{80,120}$') { throw 'The staging VAPID public key format was not valid; activation stopped before cloud writes.' }

    Write-Host "Preflight PASS | Firebase billing OFF | Firebase project $Project ($ProjectNumber) | Cloudflare Workers Free (no active WORKERS_PAID subscription) | account $CfAccountId"

    # Read the exact remote D1 checkpoint before any D1 or Worker mutation.
    $d1ExamplePath = Join-Path $Candidate 'workers\sipapua-push-sender\wrangler.staging.bootstrap.example.jsonc'
    $d1InventoryPath = Join-Path $Candidate 'workers\sipapua-push-sender\wrangler.staging.inventory.jsonc'
    $d1Inventory = Get-Content -LiteralPath $d1ExamplePath -Raw | ConvertFrom-Json
    $d1Inventory.PSObject.Properties.Remove('d1_databases')
    $d1Inventory | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $d1InventoryPath -Encoding utf8
    $d1Rows = @(Get-D1Inventory $d1InventoryPath)
    $existingD1 = Find-TargetD1 $d1Rows
    if ($workerExists -and $null -eq $existingD1) { throw 'Existing staging Worker has no matching named D1 in the remote inventory; refusing to create a replacement database.' }
    if ($ResumeAfterSecret -and (-not $workerExists -or $null -eq $existingD1)) {
        throw 'HOLD: Existing staging checkpoint missing'
    }

    # Verify the WIF pool, provider and role do not already contain a different trust/grant.
    $poolRows = @(Get-WifPoolList)
    $poolResource = "projects/$ProjectNumber/locations/global/workloadIdentityPools/$PoolId"
    $poolExists = @($poolRows | Where-Object { $_.name -ceq $poolResource }).Count -gt 0
    $providerResource = "$poolResource/providers/$ProviderId"
    if ($poolExists) {
        $providers = @(Get-WifProviderList)
        $provider = @($providers | Where-Object { $_.name -ceq $providerResource })
        if ($provider.Count -gt 0) { Write-Host 'WIF checkpoint | named provider exists; full trust and Worker subject verification is required before any update' }
    }
    $roles = @(Get-ProjectRoleList)
    $roleFullName = "projects/$Project/roles/$RoleId"
    $roleRows = @($roles | Where-Object { $_.name -ceq $roleFullName })
    if ($roleRows.Count -gt 1) { throw 'Duplicate custom IAM role metadata was returned.' }
    if ($roleRows.Count -eq 1) {
        Assert-ExactFcmRole
    }
    $preflightPolicy = Get-ProjectPolicy
    $preflightRoleBindings = @($preflightPolicy.bindings | Where-Object { $_.role -ceq $RoleResource })
    if ($preflightRoleBindings.Count -gt 1) { throw 'Duplicate custom FCM role bindings exist; refusing to alter IAM policy.' }

    # Stage-only API activation and isolated D1/Worker checkpoint recovery.
    $bootstrapPath = Join-Path $Candidate 'workers\sipapua-push-sender\wrangler.staging.bootstrap.jsonc'
    $finalPath = Join-Path $Candidate 'workers\sipapua-push-sender\wrangler.staging.jsonc'
    $bootstrap = Get-Content -LiteralPath (Join-Path $Candidate 'workers\sipapua-push-sender\wrangler.staging.bootstrap.example.jsonc') -Raw | ConvertFrom-Json
    $bootstrap.account_id = $CfAccountId
    $bootstrap.workers_dev = $true
    $bootstrap.vars.FIREBASE_PROJECT_NUMBER = $ProjectNumber
    $bootstrap.vars.FIREBASE_WEB_APP_ID = $WebAppId
    $bootstrap.vars.ALLOWED_ORIGIN = 'https://sipapua-qr-stg-boby--hotfix012-notifications-rc01-bootstrap.web.app'
    $bootstrap.d1_databases[0].database_id = 'OWNER_REPLACES_AFTER_CREATE'
    $bootstrap | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $bootstrapPath -Encoding utf8

    if ($null -ne $existingD1) {
        $databaseId = [string](Get-ApiValue $existingD1 'uuid')
        Write-Host "D1 recovery | reusing existing $DatabaseName | UUID validated from d1 list --json"
    } else {
        try {
            # Wrangler 4.177.0 does not define --json for d1 create. The subsequent
            # list --json response is the authoritative source for the assigned UUID.
            Invoke-OwnerCli $Wrangler @('d1','create',$DatabaseName,'--config',$d1InventoryPath) 'New staging D1 creation' | Out-Null
        } catch {
            # A prior interrupted or concurrent create may have completed. Never retry
            # the create until an authoritative inventory proves the exact name absent.
            $createFailure = $_.Exception.Message
            try { $d1Rows = @(Get-D1Inventory $d1InventoryPath) }
            catch { throw "$createFailure; D1 recovery inventory also failed: $($_.Exception.Message)" }
            $existingD1 = Find-TargetD1 $d1Rows
            if ($null -eq $existingD1) { throw $createFailure }
            Write-Host "D1 recovery | creation returned an error but the exact database now exists; reusing it"
        }
        if ($null -eq $existingD1) {
            $d1Rows = @(Get-D1Inventory $d1InventoryPath)
            $existingD1 = Find-TargetD1 $d1Rows
            if ($null -eq $existingD1) { throw 'D1 creation returned successfully but the exact database is missing from d1 list --json.' }
        }
        $databaseId = [string](Get-ApiValue $existingD1 'uuid')
    }
    if (-not (Test-CloudflareD1Uuid $databaseId)) { throw 'Cloudflare D1 list returned an invalid UUID for the staging database.' }
    $bootstrap.d1_databases[0].database_id = $databaseId
    $bootstrap | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $bootstrapPath -Encoding utf8
    $workerCheckpoint = $null
    if ($workerExists) {
        $workerCheckpoint = Get-WorkerCheckpoint $d1InventoryPath $databaseId $apiBase $headers $bootstrap.vars.ALLOWED_ORIGIN
        if ($ResumeAfterSecret -and -not $workerCheckpoint.HasEncryptionKey) {
            throw 'HOLD: Existing encryption binding missing'
        }
        $bootstrap.vars.ALLOWED_ORIGIN = $workerCheckpoint.Origin
        Write-Host "Worker recovery | reused exact Worker $($workerCheckpoint.Id) | active version $($workerCheckpoint.VersionId) | matching D1 and staging project/origin bindings"
    } else {
        Invoke-OwnerCli $Wrangler @('deploy','--config',$bootstrapPath) 'Isolated staging Worker bootstrap deployment' | Out-Null
    }

    $enabledApis = Invoke-OwnerCli $Gcloud @('services','list','--enabled',"--project=$Project",'--format=value(config.name)','--verbosity=error') 'Google API enablement status read'
    $requiredApis = @('iam.googleapis.com','sts.googleapis.com','fcm.googleapis.com')
    $missingApis = @($requiredApis | Where-Object { $enabledApis -notmatch [regex]::Escape($_) })
    if ($missingApis.Count -gt 0) { Invoke-OwnerCli $Gcloud (@('services','enable') + $missingApis + @("--project=$Project",'--quiet','--verbosity=error')) 'Staging IAM/FCM API enablement' | Out-Null }

    # Resolve the immutable new Worker ID after its first deployment, then pin WIF to that exact ID.
    try {
      if ($null -ne $workerCheckpoint) {
        $workerId = $workerCheckpoint.Id
      } else {
        $workerRecord = Invoke-RestMethod -Method Get -Uri "$apiBase/accounts/$CfAccountId/workers/workers/$WorkerName" -Headers $headers -TimeoutSec 30
        if (-not (Test-ApiProperty $workerRecord 'success') -or (Get-ApiValue $workerRecord 'success') -ne $true) { throw 'Cloudflare Worker ID response was incomplete or unsuccessful; IAM grant was not created.' }
        $workerResult = Get-ApiValue $workerRecord 'result'
        $workerId = [string](Get-ApiValue $workerResult 'id')
      }
    } catch { throw 'Could not resolve or verify the staging Worker ID; IAM grant was not created.' }
    if (-not $workerId -or $workerId -notmatch '^[A-Za-z0-9_-]{8,128}$') {
        throw 'Cloudflare Worker ID response was incomplete or unsuccessful; IAM grant was not created.'
    }
    $CfToken = $null
    $headers = $null
    $subject = "worker:$workerId"
    $principal = "principal://iam.googleapis.com/projects/$ProjectNumber/locations/global/workloadIdentityPools/$PoolId/subject/$subject"
    $attributeCondition = "assertion.sub == '$subject' && assertion.execution == 'deployed'"

    if (-not $poolExists) {
        Invoke-OwnerCli $Gcloud @('iam','workload-identity-pools','create',$PoolId,"--project=$Project",'--location=global',"--display-name=$WifDisplayName",'--quiet','--verbosity=error') 'Dedicated staging WIF pool creation' | Out-Null
    } else {
        $poolDetailText = Invoke-OwnerCli $Gcloud @('iam','workload-identity-pools','describe',$PoolId,"--project=$Project",'--location=global','--format=json','--verbosity=error') 'Existing staging WIF pool verification'
        $poolDetail = Convert-OwnerJson $poolDetailText 'Existing staging WIF pool verification'
        if ((Get-ApiValue $poolDetail 'name') -cne $poolResource) { throw 'Existing WIF pool resource name does not match the approved ID; refusing to modify it.' }
        if ((Get-ApiValue $poolDetail 'displayName') -cne $WifDisplayName) {
            Invoke-OwnerCli $Gcloud @('iam','workload-identity-pools','update',$PoolId,"--project=$Project",'--location=global',"--display-name=$WifDisplayName",'--quiet','--verbosity=error') 'Approved WIF pool display-name correction' | Out-Null
        }
    }
    $providers = @(Get-WifProviderList)
    $provider = @($providers | Where-Object { $_.name -ceq $providerResource })
    if ($provider.Count -eq 0) {
        Invoke-OwnerCli $Gcloud @('iam','workload-identity-pools','providers','create-oidc',$ProviderId,"--project=$Project",'--location=global',"--workload-identity-pool=$PoolId","--display-name=$WifDisplayName","--issuer-uri=https://oidc.cloudflare.com/accounts/$CfAccountId/federated",'--attribute-mapping=google.subject=assertion.sub',"--attribute-condition=$attributeCondition",'--quiet','--verbosity=error') 'Dedicated staging WIF provider creation' | Out-Null
    } elseif ($provider[0].attributeCondition -cne $attributeCondition -or
        $provider[0].oidc.issuerUri -cne "https://oidc.cloudflare.com/accounts/$CfAccountId/federated" -or
        $provider[0].attributeMapping.'google.subject' -cne 'assertion.sub') {
        throw 'The existing named WIF provider is not pinned exactly to this staging Worker; it was not modified.'
    } elseif ($provider[0].displayName -cne $WifDisplayName) {
        Invoke-OwnerCli $Gcloud @('iam','workload-identity-pools','providers','update-oidc',$ProviderId,"--project=$Project",'--location=global',"--workload-identity-pool=$PoolId","--display-name=$WifDisplayName",'--quiet','--verbosity=error') 'Approved WIF provider display-name correction' | Out-Null
    }

    if ($roleRows.Count -eq 0) {
        Invoke-OwnerCli $Gcloud @('iam','roles','create',$RoleId,"--project=$Project",'--title=SIPAPUA-HOTFIX-012-FCM-sender','--description=Send FCM messages only','--permissions=cloudmessaging.messages.create','--stage=GA','--quiet','--verbosity=error') 'Narrow FCM custom role creation' | Out-Null
    }
    Assert-ExactFcmRole
    $policy = Get-ProjectPolicy
    $roleBindings = @($policy.bindings | Where-Object { $_.role -ceq $RoleResource })
    foreach ($binding in $roleBindings) {
        $members = @($binding.members)
        if ($members | Where-Object { $_ -cne $principal }) { throw 'The FCM custom role is already bound to another principal; no IAM binding was changed.' }
    }
    if ($roleBindings.Count -eq 0) {
        Invoke-OwnerCli $Gcloud @('projects','add-iam-policy-binding',$Project,"--member=$principal","--role=$RoleResource",'--condition=None','--quiet','--verbosity=error') 'Exact staging Worker FCM IAM grant' | Out-Null
    }


    $verifiedPolicy = Get-ProjectPolicy

    $verifiedBindings = @(
        $verifiedPolicy.bindings |
        Where-Object {
            (Get-ApiValue $_ 'role') -ceq $RoleResource
        }
    )

    if ($verifiedBindings.Count -ne 1) {
        throw 'FCM IAM verification failed: unexpected binding count.'
    }

    $verifiedBinding = $verifiedBindings[0]
    $verifiedMembers = @(Get-ApiValue $verifiedBinding 'members')

    if ($verifiedMembers.Count -ne 1 -or
        $verifiedMembers[0] -cne $principal -or
        $null -ne (Get-ApiValue $verifiedBinding 'condition')) {
        throw 'FCM IAM verification failed: unexpected member or condition.'
    }

    Write-Host 'PASS: Exact staging Worker FCM IAM grant verified'

    # Initialize the new D1 database remotely (not Wrangler's local SQLite database).
    if ($ResumeAfterSecret) {
        Write-Host 'SKIP: D1 initialization already completed'
    } else {
    Invoke-OwnerCli $Wrangler @('d1','execute',$DatabaseName,'--remote','--file',(Join-Path $Candidate 'workers\sipapua-push-sender\schema.sql'),'--config',$bootstrapPath) 'Remote staging D1 schema initialization' | Out-Null
    }

    $final = Get-Content -LiteralPath (Join-Path $Candidate 'workers\sipapua-push-sender\wrangler.staging.example.jsonc') -Raw | ConvertFrom-Json
    $final.account_id = $CfAccountId
    $final.workers_dev = $true
    $final.vars.FIREBASE_PROJECT_NUMBER = $ProjectNumber
    $final.vars.FIREBASE_WEB_APP_ID = $WebAppId
    $final.vars.ALLOWED_ORIGIN = $bootstrap.vars.ALLOWED_ORIGIN
    $final.d1_databases[0].database_id = $databaseId
    $final.federated_credentials[0].workload_identity_provider = "projects/$ProjectNumber/locations/global/workloadIdentityPools/$PoolId/providers/$ProviderId"
    $final | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $finalPath -Encoding utf8

    $randomBytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($randomBytes) } finally { $rng.Dispose() }
    $key = [Convert]::ToBase64String($randomBytes)
    [Array]::Clear($randomBytes,0,$randomBytes.Length)
    $secretText = Invoke-OwnerCli $Wrangler @('secret','list','--name',$WorkerName,'--format','json','--config',$bootstrapPath) 'Existing staging Worker secret inventory'
    $secretRows = @(Convert-OwnerJson $secretText 'Existing staging Worker secret inventory')
    $hasEncryptionKey = @($secretRows | Where-Object { (Get-ApiValue $_ 'name') -ceq 'DEVICE_TOKEN_ENCRYPTION_KEY' }).Count -eq 1
    if ($ResumeAfterSecret -and -not $hasEncryptionKey) {
        throw 'HOLD: Secret checkpoint missing; rotation prohibited'
    }
    if ($hasEncryptionKey) {
        Write-Host 'REUSED: Existing DEVICE_TOKEN_ENCRYPTION_KEY'
    }
    try {
      if (-not $hasEncryptionKey) {
        $key | & $Wrangler secret put DEVICE_TOKEN_ENCRYPTION_KEY --config $finalPath 2>$null
        if ($LASTEXITCODE -ne 0) { throw 'Staging device token encryption secret upload failed.' }
      }
    } finally { $key = $null; Remove-Variable key -ErrorAction SilentlyContinue }
    Write-Host 'START: Trusted staging push Worker deployment'
    $previousPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        & $Wrangler deploy --config $finalPath
        $deployExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousPreference
    }
    if ($deployExit -ne 0) {
        throw 'HOLD: Worker deployment failed'
    }
    Write-Host 'PASS: Worker deployment completed'

    # Build an isolated Hosting package from the accepted R1 public baseline and only the HOTFIX-012 overlay.
    New-Item -ItemType Directory -Path $TempRelease | Out-Null
    $CreatedRelease = $true
    $publicRoot = Join-Path $TempRelease 'public'
    Copy-Item -LiteralPath (Join-Path $R1Release 'public') -Destination $publicRoot -Recurse -Force
    Copy-Item -LiteralPath (Join-Path $R1Release 'firebase.json') -Destination (Join-Path $TempRelease 'firebase.json') -Force
    $overlay = @('index.html','menu.html','portal-media.html','sipapua-app-check.js','firebase-messaging-sw.js','notification/push-client.js')
    foreach ($relative in $overlay) {
        $source = Join-Path $Candidate $relative
        if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "Missing HOTFIX-012 approved overlay: $relative" }
        $destination = Join-Path $publicRoot $relative
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null
        Copy-Item -LiteralPath $source -Destination $destination -Force
    }

    $publicFirebaseConfig = @"
/* Public Firebase client configuration for the isolated staging project. */
self.SIPAPUA_FIREBASE_CONFIG = Object.freeze({
  apiKey: 'AIzaSyA6_YU30GWzKH07HQeK387KwGcNeCSRkaM',
  authDomain: 'sipapua-qr-stg-boby.firebaseapp.com',
  projectId: 'sipapua-qr-stg-boby',
  storageBucket: 'sipapua-qr-stg-boby.firebasestorage.app',
  messagingSenderId: '1058899168814',
  appId: '1:1058899168814:web:fe1ce62b49b5378cc1d9bf'
});
self.SIPAPUA_APP_CHECK_CONFIG = Object.freeze({
  provider: 'recaptcha-enterprise',
  siteKey: '$ExpectedSiteKey'
});
self.SIPAPUA_PUSH_ENDPOINT = '$WorkerUrl';
self.SIPAPUA_PUSH_VAPID_KEY = '$vapidKey';
"@
    [IO.File]::WriteAllText((Join-Path $publicRoot 'sipapua-fcm-public-config.js'),$publicFirebaseConfig,[Text.UTF8Encoding]::new($false))

    # Staging-only member entry correction.
    $requiredMemberScripts = @(
        'sipapua-spark-member.js',
        'sipapua-member-session.js',
        'sipapua-login.js',
        'sipapua-settings.js',
        'sipapua-maintenance.js',
        'sipapua-member-card.js',
        'menu-ui.js'
    )

    foreach ($relative in $requiredMemberScripts) {
        $destination = Join-Path $publicRoot $relative

        if (-not (Test-Path -LiteralPath $destination -PathType Leaf)) {
            $source = Join-Path $Candidate $relative
            if (-not (Test-Path -LiteralPath $source -PathType Leaf)) {
                throw "Missing staging member dependency: $relative"
            }
            Copy-Item -LiteralPath $source -Destination $destination
        }
    }

    foreach ($asset in @('logo_pondok.png','asisten_virtual.png')) {
        $source = Join-Path $Candidate $asset
        $destination = Join-Path $publicRoot $asset

        if ((Test-Path -LiteralPath $source -PathType Leaf) -and
            -not (Test-Path -LiteralPath $destination)) {
            Copy-Item -LiteralPath $source -Destination $destination
        }
    }

    $firebasePattern = [regex]::new(
        '(?s)const firebaseConfig\s*=\s*(?:window\.SIPAPUA_FIREBASE_CONFIG\s*\|\|\s*)?\{[^}]*\};'
    )

    foreach ($page in @('index.html','menu.html','portal-media.html')) {
        $pagePath = Join-Path $publicRoot $page
        $html = [IO.File]::ReadAllText($pagePath)

        if ($firebasePattern.Matches($html).Count -ne 1) {
            throw "Unexpected Firebase config in $page"
        }

        $html = $firebasePattern.Replace($html,
            "const firebaseConfig = window.SIPAPUA_FIREBASE_CONFIG; if (!firebaseConfig || firebaseConfig.projectId !== 'sipapua-qr-stg-boby') { throw new Error('Staging Firebase configuration required'); }"
        )

        if ($page -ceq 'index.html') {
            $html = $html.Replace(
                '<script src="sipapua-app-check.js"></script>',
                '<script src="sipapua-fcm-public-config.js"></script>' +
                '<script src="sipapua-app-check.js"></script>'
            )
        }

        if ($page -ceq 'portal-media.html') {
            $html = [regex]::Replace($html,
                'https://www\.gstatic\.com/firebasejs/8\.10\.1/firebase-(app|auth|firestore|app-check)\.js',
                'https://www.gstatic.com/firebasejs/12.18.0/firebase-$1-compat.js'
            )
        }

        if ($html -notmatch 'sipapua-fcm-public-config\.js' -or
            $html -match 'boby-apps-project') {
            throw "HOLD: Unsafe staging Firebase configuration in $page"
        }

        [IO.File]::WriteAllText(
            $pagePath,$html,[Text.UTF8Encoding]::new($false)
        )
    }

    Write-Host 'PASS: Member login and staging dependencies prepared'
    $firebaseConfigPath = Join-Path $TempRelease 'firebase.json'
    $hostingConfig = Get-Content -LiteralPath $firebaseConfigPath -Raw | ConvertFrom-Json
    if (($hostingConfig.PSObject.Properties.Name -join ',') -cne 'hosting' -or $hostingConfig.hosting.site -cne $FirebaseSite -or $hostingConfig.hosting.public -cne 'public') {
        throw 'Isolated publication config must contain only the verified Hosting site and public directory.'
    }
    $cspHeader = @($hostingConfig.hosting.headers | ForEach-Object { $_.headers } | Where-Object { $_.key -ceq 'Content-Security-Policy' }) | Select-Object -First 1
    if (-not $cspHeader) { throw 'Accepted staging CSP header was not found.' }
    $directives = @($cspHeader.value -split ';' |
        ForEach-Object { $_.Trim() } |
        Where-Object { $_ })

    $connect = @(for ($i = 0; $i -lt $directives.Count; $i++) {
        if ($directives[$i] -match '^connect-src(?:\s|$)') { $i }
    })

    if ($connect.Count -gt 1) {
        throw 'HOLD: Duplicate connect-src'
    }

    if ($connect.Count -eq 1) {
        $i = $connect[0]
        $sources = @($directives[$i] -split '\s+' |
            Select-Object -Skip 1 |
            Where-Object { $_ -ne "'none'" })

        if ($sources -cnotcontains $WorkerUrl) {
            $sources += $WorkerUrl
        }
        if ($sources -cnotcontains 'https://fcmregistrations.googleapis.com') {
            $sources += 'https://fcmregistrations.googleapis.com'
        }
        $directives[$i] = (@('connect-src') + $sources) -join ' '
    } else {
        $defaults = @($directives |
            Where-Object { $_ -match '^default-src(?:\s|$)' })

        if ($defaults.Count -gt 1) {
            throw 'HOLD: Duplicate default-src'
        }

        if ($defaults.Count -eq 1) {
            $sources = @($defaults[0] -split '\s+' |
                Select-Object -Skip 1 |
                Where-Object { $_ -ne "'none'" })

            if ($sources -cnotcontains $WorkerUrl) {
                $sources += $WorkerUrl
            }
            if ($sources -cnotcontains 'https://fcmregistrations.googleapis.com') {
                $sources += 'https://fcmregistrations.googleapis.com'
            }
            $directives += ((@('connect-src') + $sources) -join ' ')
        }
    }

    $cspHeader.value = $directives -join '; '
    $hostingConfig | ConvertTo-Json -Depth 40 | Set-Content -LiteralPath $firebaseConfigPath -Encoding utf8

    $manifestFiles = Get-ManifestFiles $publicRoot
    $manifest = [ordered]@{
        release = 'HOTFIX-012-STAGING'
        candidate = $candidateCommit
        stagingProject = $Project
        hostingSite = $FirebaseSite
        previewChannel = $Channel
        deploymentScope = 'hosting-preview-only'
        functionsIncluded = $false
        firestoreRulesIncluded = $false
        publicFileCount = $manifestFiles.Count
        files = $manifestFiles
    }
    $manifestPath = Join-Path $TempRelease 'hotfix012-staging-manifest.json'
    [IO.File]::WriteAllText($manifestPath,($manifest | ConvertTo-Json -Depth 40),[Text.UTF8Encoding]::new($false))
    $manifestCheck = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    $checkFiles = Get-ManifestFiles $publicRoot
    if ($manifestCheck.publicFileCount -ne $checkFiles.Count) { throw 'HOTFIX-012 Hosting manifest count changed before deploy.' }
    foreach ($entry in $manifestFiles.GetEnumerator()) {
        if ($checkFiles[$entry.Key] -cne $entry.Value) { throw "HOTFIX-012 Hosting manifest hash mismatch: $($entry.Key)" }
    }
    Write-Host "Manifest verified | $($manifestFiles.Count) public assets | Hosting-only | $FirebaseSite | $Channel"

    # First preview gives Firebase's exact channel origin. The sender still rejects it until pinned below.
    $previewUrl = Publish-Preview $firebaseConfigPath
    $final.vars.ALLOWED_ORIGIN = $previewUrl
    $final | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $finalPath -Encoding utf8
    Write-Host 'START: Exact-origin staging Worker redeployment'
    $previousPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        & $Wrangler deploy --config $finalPath
        $deployExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousPreference
    }
    if ($deployExit -ne 0) {
        throw 'HOLD: Worker deployment failed'
    }
    Write-Host 'PASS: Worker deployment completed'
    $confirmedUrl = Publish-Preview $firebaseConfigPath
    if ($confirmedUrl -cne $previewUrl) { throw 'Firebase preview origin changed during final publication; sender origin policy needs Owner review.' }

    Write-Host "IAM principal: $principal"
    Write-Host "IAM role: $RoleResource (cloudmessaging.messages.create only)"
    Write-Host "Staging preview: $confirmedUrl"
    Write-Host 'Verified gates: Firebase billing OFF; Cloudflare Workers Free; R1 Hosting site; staging Firebase App ID; isolated Worker and D1 only.'
} finally {
    if ($CreatedCfTokenId -and $OwnerAuthToken) {
        try {
            $ownerHeaders = @{ Authorization = "Bearer $OwnerAuthToken" }
            Invoke-RestMethod -Method Delete -Uri "https://api.cloudflare.com/client/v4/user/tokens/$CreatedCfTokenId" -Headers $ownerHeaders -TimeoutSec 30 | Out-Null
        } catch { Write-Warning 'Temporary scoped Cloudflare read token could not be revoked automatically; revoke the token named SIPAPUA HOTFIX-012 staging read-only preflight in Cloudflare API Tokens.' }
    }
    $CfToken = $null
    $OwnerAuthToken = $null
    if ($CreatedRelease -and (Test-Path -LiteralPath $TempRelease)) {
        $resolvedTemp = (Resolve-Path -LiteralPath $TempRelease).ProviderPath
        $tempLeaf = Split-Path -Leaf $resolvedTemp
        if ($resolvedTemp -eq $TempRelease -and $tempLeaf -match '^sipapua-hotfix012-[0-9a-f]{32}$' -and
            -not ((Get-Item -LiteralPath $resolvedTemp).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            Remove-Item -LiteralPath $resolvedTemp -Recurse -Force
        }
    }
    $inventoryPath = Join-Path $Candidate 'workers\sipapua-push-sender\wrangler.staging.inventory.jsonc'
    if (Test-Path -LiteralPath $inventoryPath) { Remove-Item -LiteralPath $inventoryPath -Force }
}
