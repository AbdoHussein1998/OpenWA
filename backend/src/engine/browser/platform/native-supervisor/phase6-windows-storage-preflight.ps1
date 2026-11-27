# Read-only diagnostic, not an ACL provisioner or production attestation.
# Run under the same Windows account as the native Node.js backend.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$SpoolRoot,
    [Parameter(Mandatory=$true)][string]$PackageRoot
)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Run on native Windows, not in a Linux container.' }
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
try { $sid = $identity.User.Value } finally { $identity.Dispose() }
$trusted = @($sid, 'S-1-5-18', 'S-1-5-32-544')
function Inspect-Root([string]$Root, [string]$Kind) {
    $findings = New-Object 'System.Collections.Generic.List[string]'
    $ancestors = New-Object 'System.Collections.Generic.List[object]'
    # Avoid UNC, device, relative and alternate data stream paths.
    if ($Root -notmatch '^[A-Za-z]:\\[^:]+$') { throw "$Kind requires an absolute local drive path." }
    $full = [System.IO.Path]::GetFullPath($Root)
    if ($full.TrimEnd('\') -ne $Root.TrimEnd('\')) { throw "$Kind requires a normalized path." }
    $drive = New-Object System.IO.DriveInfo([System.IO.Path]::GetPathRoot($full))
    if ($drive.DriveType -ne [System.IO.DriveType]::Fixed -or $drive.DriveFormat -ne 'NTFS') {
        $findings.Add('WINDOWS_LOCAL_NTFS_REQUIRED')
    }
    # Walk from drive root to target before reading the target ACL; do not traverse a reparse point.
    $chain = New-Object 'System.Collections.Generic.List[string]'
    $cursor = $full
    while ($cursor) {
        $chain.Add($cursor)
        $cursor = [System.IO.Path]::GetDirectoryName($cursor)
    }
    $chain.Reverse()
    foreach ($entry in $chain) {
        try {
            $item = Get-Item -LiteralPath $entry -Force
            if (-not $item.PSIsContainer -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
                $findings.Add('WINDOWS_PATH_REPARSE_OR_NOT_DIRECTORY'); break
            }
            $acl = Get-Acl -LiteralPath $entry
            $rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
            $owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
            $ancestors.Add([pscustomobject]@{
                path = $entry; ownerSid = $owner; inheritanceProtected = $acl.AreAccessRulesProtected
                rules = @($rules | ForEach-Object { [pscustomobject]@{
                    sid = $_.IdentityReference.Value; type = $_.AccessControlType.ToString()
                    rights = $_.FileSystemRights.ToString(); inherited = $_.IsInherited
                    inheritance = $_.InheritanceFlags.ToString(); propagation = $_.PropagationFlags.ToString()
                } })
            })
            if ($entry -eq $full) {
                if (-not $acl.AreAccessRulesProtected) { $findings.Add('WINDOWS_ROOT_INHERITANCE_NOT_PROTECTED') }
                if ($trusted -notcontains $owner) { $findings.Add('WINDOWS_ROOT_OWNER_UNEXPECTED') }
                # Deliberately conservative diagnostic: even read-only access by
                # another SID is a finding, and deny/complex rules need manual review.
                foreach ($rule in $rules) {
                    if ($rule.AccessControlType -ne 'Allow' -or $trusted -notcontains $rule.IdentityReference.Value -or $rule.IsInherited) {
                        $findings.Add('WINDOWS_ROOT_ACL_REVIEW_REQUIRED'); break
                    }
                }
                $fullControl = [System.Security.AccessControl.FileSystemRights]::FullControl
                $inheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
                $ownerRule = @($rules | Where-Object { $_.IdentityReference.Value -eq $sid -and $_.AccessControlType -eq 'Allow' -and
                    ($_.FileSystemRights -band $fullControl) -eq $fullControl -and ($_.InheritanceFlags -band $inheritance) -eq $inheritance -and
                    $_.PropagationFlags -eq [System.Security.AccessControl.PropagationFlags]::None })
                if ($ownerRule.Count -eq 0) { $findings.Add('WINDOWS_RUNTIME_ACCOUNT_FULL_CONTROL_UNVERIFIED') }
            }
        } catch { $findings.Add('WINDOWS_PATH_OR_ACL_UNREADABLE'); break }
    }
    [pscustomobject]@{ kind = $Kind; root = $full; findings = @($findings.ToArray()); ancestors = @($ancestors.ToArray()) }
}
$spool = Inspect-Root $SpoolRoot 'upload-spool'
$store = Inspect-Root $PackageRoot 'package-store'
# Even a clean result is NOT a certificate: ancestor effective rights, existing
# children, integrity labels, races and crash-durability require native tests.
[pscustomobject]@{
    runtimeAccountSid = $sid; platform = 'win32'; powershellVersion = $PSVersionTable.PSVersion.ToString()
    certified = $false; diagnosticOnly = $true; roots = @($spool, $store)
    remainingChecks = @('ancestor-effective-rights', 'child-acl-inheritance-and-existing-children', 'reparse-and-hardlink-races', 'durable-file-publication', 'restricted-browser-token', 'protected-cdp', 'network-enforcement')
} | ConvertTo-Json -Depth 10
