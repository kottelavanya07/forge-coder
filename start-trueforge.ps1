# Starts TrueForge in local mode.
# Set SQLITE_PATH first to reuse an existing TrueForge database; otherwise a new empty one is created in this repo folder.
if (-not $env:SQLITE_PATH) { $env:SQLITE_PATH = "$PSScriptRoot\.trueforge-data\db.sqlite" }
$env:OUTBOUND_URL_ALLOWED_HOSTS = '["127.0.0.1","localhost"]'
npx @truefoundry/trueforge@latest
