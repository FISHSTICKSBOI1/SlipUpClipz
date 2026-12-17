# Push the pinned probe image using the existing GHCR publisher DPAPI record. Run with -File (no inline quoting).
$ErrorActionPreference = 'Stop'
$repo = [IO.Path]::GetFullPath([IO.Path]::Combine($PSScriptRoot, '..', '..'))
$record = [IO.Path]::Combine([Environment]::GetFolderPath('LocalApplicationData'), 'SlipUpClipzDev', 'ghcr-salad-pilot-publisher.dpapi')
$layout = 'D:\SlipUpClipz-GPU-Validation\salad-identity-probe-oci'
$script = [IO.Path]::Combine($repo, 'tools', 'gpu-smoke', 'push_oci_layout.py')
$python = & node ([IO.Path]::Combine($PSScriptRoot, '..', 'python-preflight.cjs'))
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Host 'Uploading the pinned probe image (about 7.5 GB). Blobs already in the registry are skipped.'
& $python -I -B $script $layout --publisher-dpapi $record
$code = $LASTEXITCODE
Write-Host ('Push finished with exit code {0}. Press Enter to close this window.' -f $code)
try { $null = [Console]::ReadLine() } catch { }
exit $code
