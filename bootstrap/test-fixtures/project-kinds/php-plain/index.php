<?php
$pdo = new PDO('sqlite:/app/data/visits.db');
$pdo->exec('CREATE TABLE IF NOT EXISTS visits (at TEXT)');
$pdo->exec("INSERT INTO visits VALUES (datetime())");
if (!extension_loaded('mysqli') || !extension_loaded('pdo_pgsql')) {
    http_response_code(500);
}
echo "sample php-plain works\n";
