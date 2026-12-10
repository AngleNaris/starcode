param([string]$Out = '', [string]$Node = '')
$ErrorActionPreference = 'Stop'
$taskArgs = @((Join-Path $PSScriptRoot 'pack-skill.mjs'))
if ($Out) { $taskArgs += @('--out', $Out) }
if ($Node) { $taskArgs += @('--node', $Node) }
& node @taskArgs
exit $LASTEXITCODE
