// =============================================================================
// tests/js/test_update_logic.js — 更新逻辑离线单测（无网络、无 Electron）
//
// 运行：
//   node tests/js/test_update_logic.js
// 由 app/scripts/selftest.ps1 自动调用（脚本在 tests/js/）；失败时退出码 1。
// =============================================================================
'use strict';

const assert = require('node:assert');
const path = require('node:path');

const mod = require(path.join(__dirname, '..', '..', 'app', 'desktop', 'update.js'));
const {
  compareVersions, isNewer, pickInstallerAsset, normalizeVersion,
  versionKey, shouldAutoCheck, isActionable, AUTO_CHECK_INTERVAL_MS,
} = mod;

let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('  [PASS] ' + name);
  } catch (error) {
    failures.push({ name, message: error && error.message });
    console.log('  [FAIL] ' + name + '：' + (error && error.message));
  }
}

console.log('===== 更新逻辑单测（版本比较 / 安装包选择） =====');

check('normalizeVersion 去掉 v 前缀与 build 元数据', () => {
  assert.deepStrictEqual(normalizeVersion('v0.4.0+build.7').core, [0, 4, 0]);
  assert.strictEqual(normalizeVersion('V1.2').core.length, 3);
});

check('compareVersions：相等', () => {
  assert.strictEqual(compareVersions('0.3.0', '0.3.0'), 0);
  assert.strictEqual(compareVersions('v0.4.0', '0.4.0'), 0);
});

check('compareVersions：按数值而非字符串比较', () => {
  assert.strictEqual(compareVersions('0.10.0', '0.9.9'), 1);
  assert.strictEqual(compareVersions('0.9.9', '0.10.0'), -1);
});

check('compareVersions：正式版 > 预发布版', () => {
  assert.strictEqual(compareVersions('1.0.0', '1.0.0-beta.1'), 1);
  assert.strictEqual(compareVersions('1.0.0-beta.1', '1.0.0'), -1);
});

check('isNewer：远端更新才为 true', () => {
  assert.strictEqual(isNewer('0.3.0', 'v0.3.1'), true);
  assert.strictEqual(isNewer('0.3.0', '0.3.0'), false);
  assert.strictEqual(isNewer('0.3.0', '0.2.9'), false);
  assert.strictEqual(isNewer('0.3.0', ''), false);
  assert.strictEqual(isNewer('0.3.0', null), false);
});

check('pickInstallerAsset：挑中 Setup.exe，而非 blockmap/yml/zip', () => {
  const asset = pickInstallerAsset([
    { name: 'latest.yml', size: 900, browser_download_url: 'https://x/latest.yml' },
    { name: 'OpinionLens-Setup-0.4.0.exe', size: 248_000_000, browser_download_url: 'https://x/setup.exe' },
    { name: 'OpinionLens-Setup-0.4.0.exe.blockmap', size: 1000, browser_download_url: 'https://x/bm' },
    { name: 'OpinionLens-portable-0.4.0.zip', size: 200_000_000, browser_download_url: 'https://x/portable.zip' },
  ], 'v0.4.0');
  assert.ok(asset, '应挑到安装包');
  assert.strictEqual(asset.name, 'OpinionLens-Setup-0.4.0.exe');
  assert.strictEqual(asset.url, 'https://x/setup.exe');
});

check('pickInstallerAsset：只有一个 exe 时也能选中；无 exe 返回 null', () => {
  const one = pickInstallerAsset([{ name: 'Some-0.4.0.exe', size: 10, browser_download_url: 'https://x/a.exe' }]);
  assert.strictEqual(one && one.name, 'Some-0.4.0.exe');
  assert.strictEqual(pickInstallerAsset([{ name: 'a.zip', browser_download_url: 'https://x/a.zip' }]), null);
  assert.strictEqual(pickInstallerAsset([]), null);
  assert.strictEqual(pickInstallerAsset(null), null);
});

/* ---------------------------------------------------------------------------
 * 自动检查 / 跳过版本（task-19 新增）
 * ------------------------------------------------------------------------- */
const DAY = 24 * 60 * 60 * 1000;

check('versionKey：v/V 前缀、build 元数据、大小写归一', () => {
  assert.strictEqual(versionKey('v0.7.1'), '0.7.1');
  assert.strictEqual(versionKey('V0.7.1+build.9'), '0.7.1');
  assert.strictEqual(versionKey('  0.7  '), '0.7.0');
  assert.strictEqual(versionKey('1.0.0-beta.1'), '1.0.0-beta.1');
  assert.strictEqual(versionKey(''), '');
  assert.strictEqual(versionKey(null), '');
  assert.strictEqual(versionKey('latest'), '');
});

check('shouldAutoCheck：从未检查过 → 要查', () => {
  assert.strictEqual(shouldAutoCheck({ lastCheckAt: 0, now: 1_700_000_000_000 }), true);
  assert.strictEqual(shouldAutoCheck({}), true);
  assert.strictEqual(shouldAutoCheck({ lastCheckAt: null }), true);
  assert.strictEqual(shouldAutoCheck(), true);
});

check('shouldAutoCheck：间隔未到 → 不查；满 24h → 查', () => {
  const now = 1_700_000_000_000;
  assert.strictEqual(shouldAutoCheck({ lastCheckAt: now - 1000, now }), false);
  assert.strictEqual(shouldAutoCheck({ lastCheckAt: now - DAY + 1000, now }), false);
  assert.strictEqual(shouldAutoCheck({ lastCheckAt: now - DAY, now }), true);
  assert.strictEqual(shouldAutoCheck({ lastCheckAt: now - 3 * DAY, now }), true);
});

check('shouldAutoCheck：跨天要检查（不依赖日历日期）', () => {
  const yesterday = new Date('2026-11-30T23:30:00+08:00').getTime();
  const today = new Date('2026-12-01T00:10:00+08:00').getTime();
  assert.strictEqual(shouldAutoCheck({ lastCheckAt: yesterday, now: today }), false, '跨天但未满 24h 不查');
  const todayLater = today + DAY;
  assert.strictEqual(shouldAutoCheck({ lastCheckAt: yesterday, now: todayLater }), true);
});

check('shouldAutoCheck：可关闭；自定义间隔生效', () => {
  const now = 1_700_000_000_000;
  assert.strictEqual(shouldAutoCheck({ enabled: false, lastCheckAt: 0, now }), false);
  assert.strictEqual(shouldAutoCheck({ enabled: false, lastCheckAt: now - 10 * DAY, now }), false);
  assert.strictEqual(shouldAutoCheck({ lastCheckAt: now - 60_000, now, intervalMs: 30_000 }), true);
  assert.strictEqual(shouldAutoCheck({ lastCheckAt: now - 10_000, now, intervalMs: 30_000 }), false);
  assert.strictEqual(AUTO_CHECK_INTERVAL_MS, DAY, '默认间隔应为 24h');
});

check('shouldAutoCheck：时钟回拨不卡死（now < lastCheckAt 也要查一次）', () => {
  const now = 1_700_000_000_000;
  assert.strictEqual(shouldAutoCheck({ lastCheckAt: now + 5 * DAY, now }), true);
});

check('isActionable：skipped 命中不算可操作', () => {
  assert.strictEqual(isActionable('v0.7.1', ''), true, '没跳过 → 可操作');
  assert.strictEqual(isActionable('v0.7.1', '0.7.1'), false);
  assert.strictEqual(isActionable('0.7.1', 'v0.7.1'), false);
  assert.strictEqual(isActionable('V0.7.1+build', 'v0.7.1'), false, '前缀/大小写/build 归一后相同');
  assert.strictEqual(isActionable('v0.7.1', '0.7.0'), true, '跳过的是旧版本 → 新版本仍可操作');
  assert.strictEqual(isActionable('', '0.7.1'), false, '无最新版本号 → 不可操作');
  assert.strictEqual(isActionable(null, null), false);
});

check('isNewer + isActionable：latest 与 current 相同不提示', () => {
  const current = '0.7.0';
  assert.strictEqual(isNewer(current, 'v0.7.0'), false);
  assert.strictEqual(isNewer(current, 'v0.7.0') && isActionable('v0.7.0', ''), false);
  assert.strictEqual(isNewer(current, 'v0.7.1') && isActionable('v0.7.1', ''), true);
  assert.strictEqual(isNewer(current, 'v0.7.1') && isActionable('v0.7.1', '0.7.1'), false);
});

console.log('----- 结果：PASS ' + passed + ' / FAIL ' + failures.length + ' -----');if (failures.length > 0) {
  failures.forEach((f) => console.log('  - FAIL: ' + f.name + ' -> ' + f.message));
  process.exit(1);
}
console.log('更新逻辑单测通过');
