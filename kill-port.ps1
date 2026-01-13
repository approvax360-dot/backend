# Kill process on port 3001 (avoids $PID conflict)
param([int]$Port = 3001)

$connection = Get-NetTCPConnection -LocalPort $Port -ErrorAction SilentlyContinue
if ($connection) {
    $processId = $connection.OwningProcess
    Write-Host "Found process $processId on port $Port"
    taskkill /F /PID $processId
    Write-Host "Killed process $processId"
} else {
    Write-Host "No process found on port $Port"
}
