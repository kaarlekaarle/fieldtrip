<?php
declare(strict_types=1);

/*
 * FieldTrip gallery sync
 * ----------------------
 * Reads a Google Drive folder and publishes it as a web gallery:
 *
 *   Drive folder --(service account, read-only)--> download originals
 *     --> two WebP copies per photo (phone 1200px, desk 2560px wide)
 *     --> <output_dir>/photos/<driveId>-<checksum>-<size>.webp
 *     --> <output_dir>/manifest.json   (the site reads this)
 *
 * It is the PHP counterpart of scripts/sync-images.js in the Aleksi and Tuukka
 * sites, because this hosting has no Node. Same rules:
 *   - File names contain the Drive ID and the file's checksum, so a name always
 *     means one exact picture; replacing a photo in Drive makes new copies under
 *     new names and no cache can show the old one.
 *   - Copies that already exist are skipped, so a normal run downloads nothing.
 *   - A photo that fails never takes the gallery down: its previous copies stay
 *     in the manifest. The manifest is replaced atomically, only when it changes.
 *   - Never enlarges: a photo narrower than the target keeps its own width.
 *   - Camera orientation is applied, colours are converted to sRGB, and all
 *     metadata (including GPS) is stripped.
 *
 * Order in the gallery: files named with a 1-3 digit prefix ("01_sauna.jpg",
 * "2 lake.jpg") come first by that number, then everything else alphabetically.
 * The prefix and the extension are dropped from the display name. (Prefixes of
 * 4+ digits are NOT order numbers, so names starting with a year are left alone.)
 *
 * Usage:
 *   php sync.php --config=/abs/path/config.json [--dry-run] [--allow-empty]
 *   php sync.php --config=... --source-dir=/abs/path/to/folder   (local test, no Drive)
 *
 * Exit code: 0 = ok (even if nothing changed), 1 = an error or a failed photo.
 */

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}

const MANIFEST_VERSION = 1;
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const IMAGE_MIMES = ['image/jpeg' => true, 'image/png' => true, 'image/webp' => true];
const SRGB_PROFILE_CANDIDATES = [
    '/usr/share/ghostscript/iccprofiles/srgb.icc',
    '/usr/share/color/icc/colord/sRGB.icc',
    '/usr/share/color/icc/sRGB.icc',
    '/System/Library/ColorSync/Profiles/sRGB Profile.icc',
];

function logmsg(string $level, string $msg): void
{
    fwrite(STDOUT, gmdate('Y-m-d\TH:i:s\Z') . " [$level] $msg\n");
}

/** Peak resident memory of this process incl. ImageMagick's, as " Peak memory: N MB." (Linux only). */
function peakMemory(): string
{
    $s = @file_get_contents('/proc/self/status');
    if ($s !== false && preg_match('/VmHWM:\s+(\d+)\s+kB/', $s, $m) === 1) {
        return ' Peak memory: ' . (int) round(((int) $m[1]) / 1024) . ' MB.';
    }
    return '';
}

function usage(): void
{
    fwrite(STDOUT, "Usage: php sync.php --config=/abs/path/config.json [--dry-run] [--allow-empty] [--source-dir=/abs/dir]\n");
}

// ---------------------------------------------------------------- config ----

function loadConfig(string $path): array
{
    $real = realpath($path);
    if ($real === false) {
        throw new RuntimeException("Config file not found: $path");
    }
    $cfg = json_decode((string) file_get_contents($real), true);
    if (!is_array($cfg)) {
        throw new RuntimeException("Config is not valid JSON: $real");
    }
    $cfg += [
        'public_base'      => '/gallery',
        'sizes'            => ['phone' => 1200, 'desk' => 2560],
        'quality'          => 75,
        'prune_after_days' => 7,
        'max_download_mb'  => 100,
        'api_base'         => 'https://www.googleapis.com/drive/v3',
        'work_dir'         => dirname($real) . '/work',
        'srgb_profile'     => null,
    ];
    $cfg['_dir'] = dirname($real);

    if (!isset($cfg['output_dir']) || !is_string($cfg['output_dir']) || $cfg['output_dir'][0] !== '/') {
        throw new RuntimeException('Config "output_dir" must be an absolute path.');
    }
    $cfg['output_dir'] = rtrim($cfg['output_dir'], '/');
    $cfg['public_base'] = '/' . trim((string) $cfg['public_base'], '/');
    if (!is_array($cfg['sizes']) || !$cfg['sizes']) {
        throw new RuntimeException('Config "sizes" must be a non-empty object like {"phone":1200}.');
    }
    foreach ($cfg['sizes'] as $label => $w) {
        if (!preg_match('/^[a-z0-9]{1,12}$/', (string) $label) || !is_int($w) || $w < 100 || $w > 8000) {
            throw new RuntimeException("Config size \"$label\" is invalid (name a-z0-9, width 100-8000).");
        }
    }
    arsort($cfg['sizes']); // largest first: each smaller copy is made from the previous one
    if (!is_int($cfg['quality']) || $cfg['quality'] < 1 || $cfg['quality'] > 100) {
        throw new RuntimeException('Config "quality" must be 1-100.');
    }
    return $cfg;
}

function ensureDir(string $dir, int $mode = 0755): void
{
    if (!is_dir($dir) && !@mkdir($dir, $mode, true) && !is_dir($dir)) {
        throw new RuntimeException("Cannot create folder: $dir");
    }
    @chmod($dir, $mode);
}

function writeAtomic(string $path, string $data): void
{
    $tmp = $path . '.tmp-' . getmypid();
    if (file_put_contents($tmp, $data) === false) {
        throw new RuntimeException("Cannot write $tmp");
    }
    @chmod($tmp, 0644);
    if (!rename($tmp, $path)) {
        @unlink($tmp);
        throw new RuntimeException("Cannot move $tmp into place");
    }
}

// ---------------------------------------------------------------- sources ---

interface Source
{
    /** Verifies the source can be read; returns a human-readable name. */
    public function check(): string;

    /** @return array<int,array{id:string,name:string,md5:string,size:int}> */
    public function listImages(): array;

    public function download(array $item, string $dest): void;
}

/** A plain folder on disk. For testing the pipeline without Drive. */
final class LocalSource implements Source
{
    public function __construct(private string $dir)
    {
    }

    public function check(): string
    {
        if (!is_dir($this->dir)) {
            throw new RuntimeException("Source folder not found: {$this->dir}");
        }
        return 'local folder ' . $this->dir;
    }

    public function listImages(): array
    {
        $items = [];
        foreach (scandir($this->dir) ?: [] as $f) {
            $p = $this->dir . '/' . $f;
            if (!is_file($p) || !preg_match('/\.(jpe?g|png|webp)$/i', $f)) {
                continue;
            }
            $items[] = ['id' => md5($f), 'name' => $f, 'md5' => (string) md5_file($p), 'size' => (int) filesize($p)];
        }
        return $items;
    }

    public function download(array $item, string $dest): void
    {
        if (!copy($this->dir . '/' . $item['name'], $dest)) {
            throw new RuntimeException("Cannot copy {$item['name']}");
        }
    }
}

/** A Google Drive folder, read through a service account (drive.readonly). */
final class DriveSource implements Source
{
    private ?string $token = null;
    private int $tokenExpires = 0;

    private function __construct(private array $sa, private string $folderId, private string $apiBase)
    {
    }

    public static function fromConfig(array $cfg): self
    {
        $folderId = (string) ($cfg['drive_folder_id'] ?? '');
        if (!preg_match('/^[A-Za-z0-9_-]{10,}$/', $folderId)) {
            throw new RuntimeException('Config "drive_folder_id" is missing or malformed.');
        }
        $keyPath = (string) ($cfg['service_account_key'] ?? '');
        $real = $keyPath !== '' ? realpath($keyPath) : false;
        if ($real === false) {
            throw new RuntimeException("Service account key not found: $keyPath");
        }
        // The key must never sit where the web server could hand it out.
        if (str_contains($real . '/', '/public_html/') || str_starts_with($real, $cfg['output_dir'] . '/')) {
            throw new RuntimeException("Refusing to use a key stored inside the public web folder: $real");
        }
        if ((fileperms($real) & 0077) !== 0) {
            logmsg('WARN', "Key file is readable by other users; run: chmod 600 $real");
        }
        $sa = json_decode((string) file_get_contents($real), true);
        if (!is_array($sa) || ($sa['type'] ?? '') !== 'service_account' || empty($sa['client_email']) || empty($sa['private_key'])) {
            throw new RuntimeException('The key file is not a Google service account JSON key.');
        }
        return new self($sa, $folderId, rtrim((string) $cfg['api_base'], '/'));
    }

    public function check(): string
    {
        try {
            $f = $this->getJson('/files/' . rawurlencode($this->folderId), [
                'fields' => 'id,name,mimeType,trashed',
                'supportsAllDrives' => 'true',
            ]);
        } catch (RuntimeException $e) {
            // Drive answers "not found" both for a wrong ID and for a folder that is not shared
            // with this account. Say which fix to try. (Other failures, such as a rejected
            // login, are not about sharing and are passed on as they are.)
            if (preg_match('/^Drive API HTTP (403|404)\b/', $e->getMessage()) === 1) {
                throw new RuntimeException(
                    $e->getMessage() . " -- Is the folder shared with {$this->sa['client_email']} (Viewer)?"
                );
            }
            throw $e;
        }
        if (($f['mimeType'] ?? '') !== FOLDER_MIME) {
            throw new RuntimeException('The configured Drive ID is not a folder.');
        }
        if (!empty($f['trashed'])) {
            throw new RuntimeException('The Drive folder is in the trash.');
        }
        return 'Drive folder "' . ($f['name'] ?? '?') . '"';
    }

    public function listImages(): array
    {
        $items = [];
        $skipped = [];
        $page = null;
        do {
            $params = [
                'q' => "'{$this->folderId}' in parents and trashed = false",
                'fields' => 'nextPageToken,files(id,name,mimeType,md5Checksum,size)',
                'pageSize' => '1000',
                'supportsAllDrives' => 'true',
                'includeItemsFromAllDrives' => 'true',
            ];
            if ($page !== null) {
                $params['pageToken'] = $page;
            }
            $r = $this->getJson('/files', $params);
            foreach ($r['files'] ?? [] as $f) {
                $ok = isset(IMAGE_MIMES[$f['mimeType'] ?? '']);
                if (!$ok || empty($f['md5Checksum']) || !preg_match('/^[A-Za-z0-9_-]{6,}$/', (string) $f['id'])) {
                    $skipped[] = ($f['name'] ?? '?') . ' (' . ($f['mimeType'] ?? '?') . ')';
                    continue;
                }
                $items[] = [
                    'id' => (string) $f['id'],
                    'name' => (string) $f['name'],
                    'md5' => strtolower((string) $f['md5Checksum']),
                    'size' => (int) ($f['size'] ?? 0),
                ];
            }
            $page = $r['nextPageToken'] ?? null;
        } while ($page !== null);

        if ($skipped) {
            logmsg('INFO', 'Ignored ' . count($skipped) . ' item(s) that are not JPEG/PNG/WebP photos: ' . implode(', ', array_slice($skipped, 0, 8)) . (count($skipped) > 8 ? ', ...' : ''));
        }
        return $items;
    }

    public function download(array $item, string $dest): void
    {
        $this->http($this->apiBase . '/files/' . rawurlencode($item['id']) . '?' . http_build_query(['alt' => 'media', 'supportsAllDrives' => 'true'], '', '&', PHP_QUERY_RFC3986), $dest);
    }

    // ---- plumbing

    private function getJson(string $path, array $params): array
    {
        $url = $this->apiBase . $path . '?' . http_build_query($params, '', '&', PHP_QUERY_RFC3986);
        $body = $this->http($url, null);
        $j = json_decode($body, true);
        if (!is_array($j)) {
            throw new RuntimeException('Drive returned something that is not JSON.');
        }
        return $j;
    }

    private static function b64url(string $s): string
    {
        return rtrim(strtr(base64_encode($s), '+/', '-_'), '=');
    }

    private function token(): string
    {
        if ($this->token !== null && time() < $this->tokenExpires - 60) {
            return $this->token;
        }
        $tokenUri = (string) ($this->sa['token_uri'] ?? 'https://oauth2.googleapis.com/token');
        $now = time();
        $head = self::b64url((string) json_encode(['alg' => 'RS256', 'typ' => 'JWT']));
        $claims = self::b64url((string) json_encode([
            'iss' => $this->sa['client_email'],
            'scope' => 'https://www.googleapis.com/auth/drive.readonly',
            'aud' => $tokenUri,
            'iat' => $now,
            'exp' => $now + 3600,
        ]));
        $sig = '';
        if (!openssl_sign("$head.$claims", $sig, (string) $this->sa['private_key'], OPENSSL_ALGO_SHA256)) {
            throw new RuntimeException('Could not sign the Google login request; is the private key intact?');
        }
        $ch = curl_init($tokenUri);
        curl_setopt_array($ch, [
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => http_build_query([
                'grant_type' => 'urn:ietf:params:oauth:grant-type:jwt-bearer',
                'assertion' => "$head.$claims." . self::b64url($sig),
            ]),
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_CONNECTTIMEOUT => 15,
            CURLOPT_TIMEOUT => 60,
        ]);
        $body = curl_exec($ch);
        $code = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        $err = curl_error($ch);
        curl_close($ch);
        $j = is_string($body) ? json_decode($body, true) : null;
        if ($code !== 200 || !is_array($j) || empty($j['access_token'])) {
            $why = is_array($j) ? (($j['error_description'] ?? $j['error'] ?? '')) : $err;
            throw new RuntimeException("Google login failed (HTTP $code): $why");
        }
        $this->token = (string) $j['access_token'];
        $this->tokenExpires = $now + (int) ($j['expires_in'] ?? 3600);
        return $this->token;
    }

    /** GET with retries. Returns the body, or '' when streamed to $dest. */
    private function http(string $url, ?string $dest): string
    {
        $attempt = 0;
        while (true) {
            $attempt++;
            $ch = curl_init($url);
            $fh = null;
            $opts = [
                CURLOPT_HTTPHEADER => ['Authorization: Bearer ' . $this->token(), 'Accept: application/json'],
                CURLOPT_CONNECTTIMEOUT => 15,
                CURLOPT_TIMEOUT => $dest === null ? 60 : 900,
                CURLOPT_FOLLOWLOCATION => true,
                CURLOPT_MAXREDIRS => 3,
            ];
            if ($dest !== null) {
                $fh = fopen($dest, 'wb');
                if ($fh === false) {
                    throw new RuntimeException("Cannot write $dest");
                }
                $opts[CURLOPT_FILE] = $fh;
            } else {
                $opts[CURLOPT_RETURNTRANSFER] = true;
            }
            curl_setopt_array($ch, $opts);
            $ok = curl_exec($ch);
            $code = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
            $err = curl_error($ch);
            curl_close($ch);
            if ($fh !== null) {
                fclose($fh);
            }

            $success = $ok !== false && $code >= 200 && $code < 300;
            if ($success) {
                return $dest === null ? (string) $ok : '';
            }

            // An error body is small JSON; with a streamed download it landed in $dest.
            $errBody = $dest === null ? (string) $ok : (string) @file_get_contents($dest, false, null, 0, 8192);
            if ($dest !== null) {
                @unlink($dest);
            }
            $j = json_decode($errBody, true);
            $msg = is_array($j) ? (string) ($j['error']['message'] ?? $errBody) : ($err !== '' ? $err : trim(substr($errBody, 0, 200)));

            $rateLimited = $code === 403 && str_contains($errBody, 'ateLimit');
            if ($code === 401 && $attempt === 1) {
                $this->token = null; // expired or revoked: log in once more
                continue;
            }
            if (($ok === false || $code === 429 || $code >= 500 || $rateLimited) && $attempt < 4) {
                $wait = 2 ** $attempt;
                logmsg('WARN', "Drive hiccup (HTTP $code $msg); retrying in {$wait}s");
                sleep($wait);
                continue;
            }
            throw new RuntimeException("Drive API HTTP $code: $msg");
        }
    }
}

// ---------------------------------------------------------------- naming ----

/** @return array{0:?int,1:string} [order number or null, display name] */
function parseName(string $filename): array
{
    $base = pathinfo($filename, PATHINFO_FILENAME);
    if (preg_match('/^(\d{1,3})[_\-. ]+(.+)$/su', $base, $m)) {
        return [(int) $m[1], $m[2]];
    }
    return [null, $base];
}

function sortItems(array $items): array
{
    foreach ($items as &$it) {
        [$it['order'], $it['label']] = parseName($it['name']);
    }
    unset($it);
    usort($items, static function (array $a, array $b): int {
        if ($a['order'] !== null && $b['order'] !== null && $a['order'] !== $b['order']) {
            return $a['order'] <=> $b['order'];
        }
        if ($a['order'] !== null && $b['order'] === null) {
            return -1;
        }
        if ($a['order'] === null && $b['order'] !== null) {
            return 1;
        }
        return strnatcasecmp($a['name'], $b['name']);
    });
    return $items;
}

// ---------------------------------------------------------------- imaging ---

function findSrgbProfile(array $cfg): ?string
{
    $candidates = $cfg['srgb_profile'] ? [(string) $cfg['srgb_profile']] : SRGB_PROFILE_CANDIDATES;
    foreach ($candidates as $p) {
        if (is_file($p)) {
            return (string) file_get_contents($p);
        }
    }
    return null;
}

/**
 * Reads $src once and writes one WebP per entry of $sizes (largest first) to $targets[label].
 * Each smaller copy is made from the previous, already reduced one, so only one picture
 * is ever held in memory.
 */
function makeCopies(string $src, array $sizes, array $targets, int $quality, ?string $srgb, string $name): void
{
    $im = new Imagick();
    try {
        $im->readImage($src . '[0]'); // first frame only
    } catch (ImagickException $e) {
        // ImageMagick's own message quotes server paths and source lines; keep just the reason.
        $why = trim(preg_replace('~[`\'][^`\']*[`\']|@ error/\S+~', '', $e->getMessage()) ?? '');
        throw new RuntimeException('not a readable image (' . ($why !== '' ? $why : 'decode failed') . ')');
    }
    $im->autoOrient();

    $icc = $im->getImageProfiles('icc', true);
    if (!empty($icc['icc'])) {
        $desc = (string) $im->getImageProperty('icc:description');
        // "sRGB" as its own word. A plain substring test would also accept "esRGB" (extended
        // gamut) and similar look-alikes and leave their colours unconverted.
        if (preg_match('/(?<![a-z])sRGB(?![a-z])/i', $desc) !== 1) {
            if ($srgb !== null) {
                $im->profileImage('icc', $srgb);
                logmsg('INFO', "  $name: converted colours from \"$desc\" to sRGB");
            } else {
                logmsg('WARN', "  $name has colour profile \"$desc\" but no sRGB profile was found; colours may look off.");
            }
        }
    } elseif ($im->getImageColorspace() === Imagick::COLORSPACE_CMYK) {
        $im->transformImageColorspace(Imagick::COLORSPACE_SRGB);
    }
    $im->stripImage(); // drops EXIF (incl. GPS) and profiles

    foreach ($sizes as $label => $maxW) {
        $w = $im->getImageWidth();
        $h = $im->getImageHeight();
        if ($w > $maxW) {
            $im->resizeImage($maxW, max(1, (int) round($h * $maxW / $w)), Imagick::FILTER_LANCZOS, 1.0);
        }
        $im->setImageFormat('webp');
        $im->setImageCompressionQuality($quality);
        $tmp = $targets[$label] . '.tmp-' . getmypid();
        if (file_put_contents($tmp, $im->getImageBlob()) === false) {
            throw new RuntimeException("Cannot write $tmp");
        }
        @chmod($tmp, 0644);
        if (!rename($tmp, $targets[$label])) {
            @unlink($tmp);
            throw new RuntimeException("Cannot move {$targets[$label]} into place");
        }
    }
    $im->clear();
}

// ---------------------------------------------------------------- manifest --

function readManifest(string $path): ?array
{
    if (!is_file($path)) {
        return null;
    }
    $j = json_decode((string) file_get_contents($path), true);
    return is_array($j) && isset($j['images']) && is_array($j['images']) ? $j : null;
}

function buildEntry(array $it, string $rev, array $sizes, array $targets, string $base): array
{
    $e = ['id' => $it['id'], 'name' => $it['label'], 'rev' => $rev];
    foreach ($sizes as $label => $_) {
        $info = @getimagesize($targets[$label]);
        if ($info === false) {
            throw new RuntimeException('Cannot read the finished copy ' . basename($targets[$label]));
        }
        $e[$label] = ['src' => $base . '/photos/' . basename($targets[$label]), 'width' => $info[0], 'height' => $info[1]];
    }
    return $e;
}

/** File names of an already-published entry's copies, or null if the entry is malformed. */
function previousFiles(array $entry, array $sizes): ?array
{
    $files = [];
    foreach ($sizes as $label => $_) {
        $src = $entry[$label]['src'] ?? null;
        if (!is_string($src) || basename($src) === '') {
            return null;
        }
        $files[] = basename($src);
    }
    return $files;
}

function allExist(array $files, string $dir): bool
{
    foreach ($files as $f) {
        if (!is_file($dir . '/' . $f)) {
            return false;
        }
    }
    return true;
}

/** Removes finished copies the manifest no longer lists (after a grace period) and stale temp files. */
function prune(string $photosDir, array $keep, int $days): int
{
    $copyCut = time() - $days * 86400;
    $tmpCut = time() - 86400;
    $n = 0;
    foreach (glob($photosDir . '/*') ?: [] as $f) {
        $b = basename($f);
        $isCopy = preg_match('/^[A-Za-z0-9_-]+-[0-9a-f]{10}-[a-z0-9]+\.webp$/', $b) === 1;
        $isTmp = preg_match('/\.tmp-\d+$/', $b) === 1;
        if (!$isCopy && !$isTmp) {
            continue; // not ours
        }
        if ($isCopy && isset($keep[$b])) {
            continue;
        }
        $mtime = (int) @filemtime($f);
        if ($mtime > ($isTmp ? $tmpCut : $copyCut)) {
            continue;
        }
        if (@unlink($f)) {
            $n++;
        }
    }
    return $n;
}

// ---------------------------------------------------------------- main ------

function run(array $opts): int
{
    @ini_set('memory_limit', '512M');
    @set_time_limit(0);

    $cfg = loadConfig((string) $opts['config']);
    $dry = isset($opts['dry-run']);
    $allowEmpty = isset($opts['allow-empty']);

    // One run at a time: a slow run must not be trampled by the next cron tick.
    $lock = fopen($cfg['_dir'] . '/sync.lock', 'c');
    if ($lock === false || !flock($lock, LOCK_EX | LOCK_NB)) {
        logmsg('INFO', 'Another sync is still running; exiting.');
        return 0;
    }

    $source = isset($opts['source-dir']) ? new LocalSource((string) $opts['source-dir']) : DriveSource::fromConfig($cfg);
    logmsg('INFO', 'Reading ' . $source->check());
    $items = sortItems($source->listImages());
    logmsg('INFO', count($items) . ' photo(s) found' . ($dry ? ' (dry run: nothing will be written)' : ''));

    $out = $cfg['output_dir'];
    $photosDir = $out . '/photos';
    $manifestPath = $out . '/manifest.json';
    $prev = readManifest($manifestPath);
    $prevCount = $prev ? count($prev['images']) : 0;

    // Empty-result guard. Drive reports an unshared or emptied folder as "0 files", not as an
    // error, so an accidental un-share would otherwise blank the live gallery.
    if (!$items && $prevCount > 0 && !$allowEmpty) {
        logmsg('ERROR', "The folder has 0 photos but the live gallery has $prevCount. Refusing to empty the gallery. If that is intended, run once with --allow-empty.");
        return 1;
    }

    $srgb = null;
    if (!$dry) {
        if (!class_exists('Imagick') || !in_array('WEBP', Imagick::queryFormats('WEBP'), true)) {
            throw new RuntimeException('PHP Imagick with WebP support is required.');
        }
        ensureDir($out);
        ensureDir($photosDir);
        ensureDir($cfg['work_dir'], 0700);
        putenv('MAGICK_TEMPORARY_PATH=' . $cfg['work_dir']);
        // Keep ImageMagick's memory modest; it spills to disk beyond these limits.
        foreach ([[Imagick::RESOURCETYPE_MEMORY, 256], [Imagick::RESOURCETYPE_MAP, 512]] as [$type, $mb]) {
            try {
                Imagick::setResourceLimit($type, $mb * 1048576);
            } catch (Throwable $e) {
            }
        }
        $srgb = findSrgbProfile($cfg);
        if ($srgb === null) {
            logmsg('WARN', 'No sRGB colour profile found on this server; photos with other profiles will not be converted.');
        }
    }

    $prevById = [];
    foreach ($prev['images'] ?? [] as $e) {
        if (isset($e['id'])) {
            $prevById[(string) $e['id']] = $e;
        }
    }

    $entries = [];
    $keep = [];
    $made = $skipped = $failed = 0;
    $maxBytes = (int) $cfg['max_download_mb'] * 1048576;

    foreach ($items as $it) {
        $rev = substr($it['md5'], 0, 10);
        $targets = [];
        foreach ($cfg['sizes'] as $label => $_) {
            $targets[$label] = "$photosDir/{$it['id']}-$rev-$label.webp";
        }
        $have = true;
        foreach ($targets as $t) {
            $have = $have && is_file($t);
        }

        $srcTmp = $cfg['work_dir'] . '/' . $it['id'] . '.src';
        try {
            if (!$have) {
                if ($it['size'] > $maxBytes) {
                    throw new RuntimeException('file is larger than ' . $cfg['max_download_mb'] . ' MB');
                }
                if ($dry) {
                    logmsg('INFO', "  would make copies: {$it['name']}");
                    $made++;
                    continue;
                }
                $source->download($it, $srcTmp);
                if (!hash_equals($it['md5'], (string) md5_file($srcTmp))) {
                    throw new RuntimeException('download is corrupt (checksum mismatch)');
                }
                makeCopies($srcTmp, $cfg['sizes'], $targets, $cfg['quality'], $srgb, $it['name']);
                $made++;
                logmsg('INFO', "  made copies: {$it['name']}");
            } else {
                $skipped++;
            }
            $entries[] = buildEntry($it, $rev, $cfg['sizes'], $targets, $cfg['public_base']);
            foreach ($targets as $t) {
                $keep[basename($t)] = true;
            }
        } catch (Throwable $e) {
            $failed++;
            logmsg('WARN', "  {$it['name']}: {$e->getMessage()}");
            // Keep serving whatever version of this same Drive file is already live (for example
            // when a good photo was replaced by a broken upload), as long as its files are still there.
            $old = $prevById[$it['id']] ?? null;
            $oldFiles = $old !== null && !$dry ? previousFiles($old, $cfg['sizes']) : null;
            if ($oldFiles !== null && allExist($oldFiles, $photosDir)) {
                $entries[] = $old;
                foreach ($oldFiles as $f) {
                    $keep[$f] = true;
                }
                logmsg('WARN', '    keeping the version of this photo that is already published');
            }
        } finally {
            if (!$dry && is_file($srcTmp)) {
                @unlink($srcTmp);
            }
        }
    }

    $madeWord = $dry ? 'would be made' : 'made';
    logmsg('INFO', "Copies: $made $madeWord, $skipped already there, $failed failed." . peakMemory());

    if ($dry) {
        return $failed ? 1 : 0;
    }

    $changed = ($prev['images'] ?? null) !== $entries;
    if ($changed) {
        $manifest = ['version' => MANIFEST_VERSION, 'updatedAt' => gmdate('Y-m-d\TH:i:s\Z'), 'images' => $entries];
        writeAtomic($manifestPath, json_encode($manifest, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) . "\n");
        logmsg('INFO', 'Manifest updated: ' . count($entries) . ' photo(s) published.');
    } else {
        logmsg('INFO', 'Manifest unchanged.');
    }

    $pruned = prune($photosDir, $keep, (int) $cfg['prune_after_days']);
    if ($pruned > 0) {
        logmsg('INFO', "Removed $pruned old copy file(s).");
    }

    return $failed ? 1 : 0;
}

function main(array $argv): int
{
    $opts = getopt('', ['config:', 'source-dir:', 'dry-run', 'allow-empty', 'help']);
    if (isset($opts['help'])) {
        usage();
        return 0;
    }
    if (!isset($opts['config']) || !is_string($opts['config'])) {
        usage();
        return 2;
    }
    try {
        return run($opts);
    } catch (Throwable $e) {
        logmsg('ERROR', $e->getMessage());
        return 1;
    }
}

exit(main($argv));
