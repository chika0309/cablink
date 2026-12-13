<?php
declare(strict_types=1);

/**
 * CabLink をサブドメイン（例：cablink.taxi-memo.com）に置いているときの、親のサイト（例：https://taxi-memo.com）。
 * 親のサイトにある運行ナビなどが、CabLink を画面の中に埋め込んだり、未読の件数を確かめたりできるようにするために使う。
 * サブドメインでないとき（taxi-memo.com/cablink/ など）や、IPアドレス・localhost のときは null。
 */
function parent_site_origin(): ?string
{
    $host = strtolower(preg_replace('/:\d+$/', '', (string) ($_SERVER['HTTP_HOST'] ?? '')));
    if ($host === '' || !preg_match('/^[a-z0-9-]+(\.[a-z0-9-]+)+$/', $host) || preg_match('/^\d+(\.\d+){3}$/', $host)) {
        return null;
    }
    $labels = explode('.', $host);
    // 「example.co.jp」のような2文字の2段目（co・or・ne など）は、親を3段で数える
    $minLabels = (count($labels) >= 3 && strlen($labels[count($labels) - 2]) <= 2) ? 4 : 3;
    if (count($labels) < $minLabels) {
        return null;
    }
    return 'https://' . implode('.', array_slice($labels, 1));
}

/**
 * CabLink を画面の中に埋め込める・未読の件数を確かめられる、ほかのサイト。
 * 親のサイト（例：https://taxi-memo.com）と、同じ親の下の運行ナビ（例：https://navi.taxi-memo.com）。
 */
function embed_site_origins(): array
{
    $parent = parent_site_origin();
    if ($parent === null) {
        return [];
    }
    return [$parent, 'https://navi.' . substr($parent, strlen('https://'))];
}
