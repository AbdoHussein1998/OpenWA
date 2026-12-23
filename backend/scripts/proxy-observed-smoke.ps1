# No host networking, live profiles, API keys or production configuration.
param(
    [string]$ObserverImage = 'python:3.12-alpine',
    [string]$BraveImage = 'openwa-al-hakim-api',
    [string]$ChromiumImage = 'openwa-chromium-check:local',
    [ValidateSet('brave', 'chromium')][string[]]$Browsers = @('brave', 'chromium'),
    [switch]$Ice
)
$ErrorActionPreference = 'Stop'
$observer = Join-Path $PSScriptRoot 'proxy-loopback-observer.py'
$fixture = Join-Path $PSScriptRoot 'proxy-transport-smoke.cjs'
$extra = @()
if ($Ice) { $extra += '--ice' }
foreach ($browser in $Browsers) {
    $image = if ($browser -eq 'brave') { $BraveImage } else { $ChromiumImage }
    $id = docker run -d --no-healthcheck --network none --user root --cap-drop ALL --cap-add NET_RAW --read-only `
        --mount "type=bind,source=$observer,target=/observer.py,readonly" `
        --entrypoint python3 $ObserverImage -B /observer.py
    if ($LASTEXITCODE -ne 0 -or !$id) { throw 'Observer startup failed' }
    try {
        for ($i = 0; $i -lt 30; $i++) {
            if ((docker logs $id) -contains 'READY') { break }
            if ((docker inspect --format '{{.State.Running}}' $id) -ne 'true') { break }
            Start-Sleep -Milliseconds 300
        }
        if ((docker logs $id) -notcontains 'READY') { throw 'Observer calibration failed' }
        # The API image normally polls localhost:2785. The fixture runs no API.
        docker run --rm --init --no-healthcheck --network "container:$id" --cap-drop ALL --user node -e HOME=/tmp `
            --mount "type=bind,source=$fixture,target=/app/scripts/proxy-transport-smoke.cjs,readonly" `
            --entrypoint node $image scripts/proxy-transport-smoke.cjs $browser @extra
        $clientResult = $LASTEXITCODE
        docker kill --signal USR1 $id | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Observer unavailable' }
        $result = docker wait $id
        docker logs $id
        if ($clientResult -ne 0) { throw "$browser transport test failed" }
        if ($result -ne '0') { throw "$browser traffic verification failed" }
    } finally {
        docker rm -f $id | Out-Null
    }
}
