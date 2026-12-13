<?php
/**
 * B 站视频解析 API（PHP 7.4+，需要 curl 扩展）
 *
 * 兼容 https://api.xingzhige.com/API/b_parse/ 的返回结构：
 *   GET /?url=https://www.bilibili.com/video/BV1GJ411x7h7&p=1
 *
 * 部署：
 *   1. 把本文件放到 Web 根目录（或 /API/b_parse/index.php）。
 *   2. 如果需要完全兼容原路径 /API/b_parse/，用 rewrite 把所有请求交给本文件。
 *   3. 可选：填写下面的 $BILI_COOKIE（建议包含 buvid3），降低 412 概率。
 *
 * 注意：
 * - 解析出的 url 是 B 站 CDN 直链，下载时必须带 Referer: https://www.bilibili.com/
 * - 大会员/付费/充电专属视频不保证可用
 */

declare(strict_types=1);

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
    . '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// 可选：自己的 B 站 Cookie，例如 'SESSDATA=xxx; bili_jct=xxx; buvid3=xxx'
$BILI_COOKIE = '';

header('Content-Type: application/json; charset=utf-8');
header('Access-Control-Allow-Origin: *');
header('Access-Control-Allow-Methods: GET, OPTIONS');
header('Access-Control-Allow-Headers: *');
header('Cache-Control: public, max-age=300');

if (($_SERVER['REQUEST_METHOD'] ?? 'GET') === 'OPTIONS') {
    http_response_code(204);
    exit;
}

$rawUrl = trim((string)($_GET['url'] ?? ''));
if ($rawUrl === '') {
    respond(['code' => -400, 'msg' => 'url参数为空！']);
}

$pageParam = (int)($_GET['p'] ?? 0);
$target = resolve_target($rawUrl, $pageParam);
if ($target === null) {
    respond(['code' => -400, 'msg' => '解析失败，可能还未支持']);
}

$data = parse_video($target);
if ($data === null) {
    respond(failure());
}

respond(['code' => 0, 'msg' => 'video', 'data' => $data]);

function respond(array $body): void
{
    echo json_encode($body, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function failure(): array
{
    return [
        'code' => 0,
        'msg' => 'video',
        'data' => ['message' => '数据获取失败', 'type' => 'video'],
    ];
}

/**
 * 单次 HTTP GET，不自动跟随跳转，方便读取 b23.tv 的 Location
 *
 * @return array{status:int, headers:array<string,string>, body:string}
 */
function http_get(string $url, string $cookie = ''): array
{
    $ch = curl_init($url);
    if ($ch === false) {
        return ['status' => 0, 'headers' => [], 'body' => ''];
    }

    $requestHeaders = [
        'User-Agent: ' . DEFAULT_UA,
        'Referer: https://www.bilibili.com/',
        'Origin: https://www.bilibili.com',
        'Accept: application/json, text/plain, */*',
        'Accept-Language: zh-CN,zh;q=0.9',
    ];
    if ($cookie !== '') {
        $requestHeaders[] = 'Cookie: ' . $cookie;
    }

    $responseHeaders = [];

    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_FOLLOWLOCATION => false,
        CURLOPT_CONNECTTIMEOUT => 8,
        CURLOPT_TIMEOUT => 15,
        CURLOPT_HTTPHEADER => $requestHeaders,
        CURLOPT_ENCODING => '',
        CURLOPT_HEADERFUNCTION => function ($curl, string $line) use (&$responseHeaders): int {
            $parts = explode(':', $line, 2);
            if (count($parts) === 2) {
                $responseHeaders[strtolower(trim($parts[0]))] = trim($parts[1]);
            }
            return strlen($line);
        },
    ]);

    $body = curl_exec($ch);
    $status = (int)curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
    curl_close($ch);

    return [
        'status' => $status,
        'headers' => $responseHeaders,
        'body' => is_string($body) ? $body : '',
    ];
}

/**
 * 解析输入 URL，返回 {bvid|aid, page}
 *
 * @return array{bvid?:string, aid?:string, page:int}|null
 */
function resolve_target(string $rawUrl, int $page): ?array
{
    $current = trim($rawUrl);

    if (!preg_match('~^https?://~i', $current)) {
        if (preg_match('~^(BV1[0-9A-Za-z]{9}|av\d+)$~i', $current, $match)) {
            $current = 'https://www.bilibili.com/video/' . $match[1];
        } else {
            return null;
        }
    }

    for ($hop = 0; $hop < 4; $hop++) {
        $parts = parse_url($current);
        if ($parts === false || empty($parts['host'])) {
            return null;
        }

        $host = strtolower($parts['host']);

        if (preg_match('~(^|\.)(b23\.tv|bili2233\.cn|bili22\.cn|bili23\.cn|bili33\.cn)$~', $host)) {
            $response = http_get($current);
            $location = $response['headers']['location'] ?? '';

            if ($location === '') {
                if (!preg_match('~https?://[^"\'<\s]+~i', $response['body'], $match)) {
                    return null;
                }
                $location = $match[0];
            }

            $current = absolutize($location, $current);
            continue;
        }

        if (!preg_match('~(^|\.)bilibili\.com$~', $host)) {
            return null;
        }

        if (!preg_match('~/video/(BV1[0-9A-Za-z]{9}|av\d+)~i', $parts['path'] ?? '', $match)) {
            return null;
        }

        if ($page <= 0 && !empty($parts['query'])) {
            $query = [];
            parse_str($parts['query'], $query);
            $page = (int)($query['p'] ?? $query['page'] ?? 0);
        }
        if ($page <= 0) {
            $page = 1;
        }

        $id = $match[1];
        if (stripos($id, 'av') === 0) {
            return ['aid' => substr($id, 2), 'page' => $page];
        }
        return ['bvid' => 'BV' . substr($id, 2), 'page' => $page];
    }

    return null;
}

function absolutize(string $location, string $base): string
{
    if (preg_match('~^https?://~i', $location)) {
        return $location;
    }

    $parts = parse_url($base);
    $scheme = $parts['scheme'] ?? 'https';
    $host = $parts['host'] ?? '';

    if (substr($location, 0, 2) === '//') {
        return $scheme . ':' . $location;
    }
    if (substr($location, 0, 1) === '/') {
        return $scheme . '://' . $host . $location;
    }

    $path = $parts['path'] ?? '/';
    $dir = substr($path, 0, (int)strrpos($path, '/') + 1);
    return $scheme . '://' . $host . $dir . $location;
}

/**
 * 获取 buvid3；B 站接口不带 Cookie 会直接 412
 */
function get_buvid(bool $force = false): string
{
    global $BILI_COOKIE;

    if ($BILI_COOKIE !== '' && strpos($BILI_COOKIE, 'buvid3=') !== false) {
        return '';
    }

    $cacheFile = sys_get_temp_dir() . '/bili_buvid_' . md5(__FILE__) . '.json';

    if (!$force && is_file($cacheFile)) {
        $cached = json_decode((string)file_get_contents($cacheFile), true);
        if (is_array($cached)
            && ($cached['expire'] ?? 0) > time()
            && !empty($cached['cookie'])
        ) {
            return (string)$cached['cookie'];
        }
    }

    $response = http_get('https://api.bilibili.com/x/frontend/finger/spi');
    $payload = json_decode($response['body'], true);

    $b3 = is_array($payload) ? ($payload['data']['b_3'] ?? '') : '';
    $b4 = is_array($payload) ? ($payload['data']['b_4'] ?? '') : '';

    $cookie = [];
    if ($b3 !== '') {
        $cookie[] = 'buvid3=' . $b3;
    }
    if ($b4 !== '') {
        $cookie[] = 'buvid4=' . $b4;
    }
    $value = implode('; ', $cookie);

    if ($value !== '') {
        @file_put_contents(
            $cacheFile,
            json_encode(['cookie' => $value, 'expire' => time() + 6 * 3600]),
            LOCK_EX
        );
    }

    return $value;
}

function get_cookie(bool $force = false): string
{
    global $BILI_COOKIE;

    $buvid = get_buvid($force);
    if ($BILI_COOKIE === '') {
        return $buvid;
    }
    if ($buvid === '') {
        return $BILI_COOKIE;
    }
    return $BILI_COOKIE . '; ' . $buvid;
}

/**
 * @return array<string,mixed>|null
 */
function bili_get(string $url): ?array
{
    for ($attempt = 0; $attempt < 2; $attempt++) {
        $response = http_get($url, get_cookie($attempt > 0));

        if ($response['status'] === 412 || strpos($response['body'], '-412') !== false) {
            continue;
        }

        $payload = json_decode($response['body'], true);
        return is_array($payload) ? $payload : null;
    }

    return null;
}

/**
 * @param array{bvid?:string, aid?:string, page:int} $target
 * @return array<string,mixed>|null
 */
function parse_video(array $target): ?array
{
    $viewUrl = isset($target['bvid'])
        ? 'https://api.bilibili.com/x/web-interface/view?bvid=' . rawurlencode($target['bvid'])
        : 'https://api.bilibili.com/x/web-interface/view?aid=' . rawurlencode($target['aid']);

    $view = bili_get($viewUrl);
    if ($view === null || ($view['code'] ?? -1) !== 0 || empty($view['data'])) {
        return null;
    }

    $video = $view['data'];
    $pages = !empty($video['pages']) && is_array($video['pages'])
        ? $video['pages']
        : [['cid' => $video['cid'] ?? 0]];

    $page = max(1, min((int)$target['page'], count($pages)));
    $cid = $pages[$page - 1]['cid'] ?? ($video['cid'] ?? 0);
    if (!$cid) {
        return null;
    }

    $playUrl = 'https://api.bilibili.com/x/player/playurl'
        . '?bvid=' . rawurlencode((string)$video['bvid'])
        . '&cid=' . rawurlencode((string)$cid)
        . '&qn=64&fnval=1&fnver=0&fourk=1&platform=html5&high_quality=1';

    $play = bili_get($playUrl);
    $directUrl = $play['data']['durl'][0]['url'] ?? '';
    if ($directUrl === '') {
        return null;
    }

    $stat = $video['stat'] ?? [];
    $owner = $video['owner'] ?? [];

    return [
        'bvid' => $video['bvid'] ?? '',
        'aid' => (int)($video['aid'] ?? 0),
        'cid' => (int)$cid,
        'video' => [
            'title' => $video['title'] ?? '',
            'fm' => to_https((string)($video['pic'] ?? '')),
            'lx' => '',
            'desc' => $video['desc'] ?? '',
            'max_qxd' => $play['data']['accept_description'][0] ?? '高清 720P',
            'url' => to_https((string)$directUrl),
        ],
        'owner' => [
            'name' => $owner['name'] ?? '',
            'mid' => (int)($owner['mid'] ?? 0),
            'face' => to_https((string)($owner['face'] ?? '')),
        ],
        'stat' => [
            'view' => (int)($stat['view'] ?? 0),
            'reply' => (int)($stat['reply'] ?? 0),
            'favorite' => (int)($stat['favorite'] ?? 0),
            'like' => (int)($stat['like'] ?? 0),
            'coin' => (int)($stat['coin'] ?? 0),
            'share' => (int)($stat['share'] ?? 0),
            'danmuku' => (int)($stat['danmaku'] ?? 0),
            'ctime' => (int)($video['ctime'] ?? 0),
            'time' => format_date((int)($video['pubdate'] ?? $video['ctime'] ?? 0)),
        ],
        'type' => 'video',
    ];
}

function to_https(string $url): string
{
    return preg_replace('~^http:~i', 'https:', $url) ?? $url;
}

function format_date(int $timestamp): string
{
    if ($timestamp <= 0) {
        return '';
    }
    return gmdate('Y-m-d', $timestamp + 8 * 3600);
}
