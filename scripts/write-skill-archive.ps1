param([string]$Stage, [string]$Archive, [string]$Dist)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archiveFile = [System.IO.Compression.ZipFile]::Open($Archive, 'Create')
try {
  foreach ($file in [IO.Directory]::EnumerateFiles($Stage, '*', 'AllDirectories')) {
    $entry = $file.Substring($Stage.Length + 1).Replace('\','/')
    [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archiveFile, $file, $entry, 'Optimal')
  }
} finally { $archiveFile.Dispose() }

function Get-StreamDigest($stream) {
  $hash = [Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($hash.ComputeHash($stream)) } finally { $hash.Dispose() }
}
$expected = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal)
foreach ($file in [IO.Directory]::EnumerateFiles($Dist, '*', 'AllDirectories')) {
  $entry = 'payload/dist/' + $file.Substring($Dist.Length + 1).Replace('\','/')
  $stream = [IO.File]::OpenRead($file)
  try { $expected.Add($entry,(Get-StreamDigest $stream)) } finally { $stream.Dispose() }
}
$archiveFile = [System.IO.Compression.ZipFile]::OpenRead($Archive)
try {
  foreach ($entry in $archiveFile.Entries) {
    $name = $entry.FullName
    if ($name.Contains('\') -or $name -match '(^|/)(chrome|chromium|msedge|(?:chrome[-_])?headless[-_]shell)(\.exe)?$') {
      throw "Forbidden archive entry $name"
    }
    if ($name.StartsWith('payload/dist/')) {
      $stream = $entry.Open()
      try { $actual = Get-StreamDigest $stream } finally { $stream.Dispose() }
      if ($expected[$name] -ne $actual) { throw "Unexpected or changed entry $name" }
      [void]$expected.Remove($name)
    }
  }
  if ($expected.Count) { throw "Missing dist entries: $($expected.Keys)" }
  $archiveFile.Entries.Count
} finally { $archiveFile.Dispose() }
