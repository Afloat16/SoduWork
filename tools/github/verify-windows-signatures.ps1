param([Parameter(Mandatory, Position=0, ValueFromRemainingArguments)][string[]]$Files)
$ErrorActionPreference = 'Stop'
$publisher = $null
foreach ($file in $Files) {
    $signature = Get-AuthenticodeSignature -LiteralPath $file
    if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode' -or !$signature.TimeStamperCertificate) {
        throw "Invalid or untimestamped signature on $file ($($signature.Status)): $($signature.StatusMessage)"
    }
    $thumbprint = $signature.SignerCertificate.Thumbprint
    if ($publisher -and $publisher -ne $thumbprint) { throw "Unexpected signing certificate on $file ($thumbprint)" }
    $publisher = $thumbprint
    Write-Output "Verified $file | $($signature.SignerCertificate.Subject) | $thumbprint | timestamped"
}
