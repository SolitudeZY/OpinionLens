// =============================================================================
// 舆见 OpinionLens — Electron 主进程（M1 desktop shell）
// -----------------------------------------------------------------------------
// 职责（对齐 app/CONTRACT.md §4.1）：
//   1. 生成随机 token / sidecar 自选随机端口（--port 0）
//   2. spawn Python sidecar：python app/sidecar/main.py --port 0 --token <t> --data-dir <abs>
//   3. 解析 stdout 的 ##SIDECAR_READY##{"port":N}，/health 通过后创建 1400×900 窗口
//   4. IPC：app:info / app:openPath / app:showItemInFolder / app:openExternal
//   5. 退出时杀掉 sidecar 进程树；sidecar 启动失败时窗口内显示可读错误（绝不白屏）
//   6. 开发辅助：--screenshot <out.png>（加载后 2.5s 截图退出）、--no-sidecar（仅 UI）
//
// 安全基线：contextIsolation=true、nodeIntegration=false、sandbox=true；
//          禁止 window.open / 外部导航；token 不写日志。
// =============================================================================

'use strict';

const { app, BrowserWindow, Menu, dialog, ipcMain, shell, net, Tray, nativeImage } = require('electron');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { isNewer, pickInstallerAsset, shouldAutoCheck, isActionable, versionKey, AUTO_CHECK_INTERVAL_MS } = require('./update');

// -----------------------------------------------------------------------------
// 路径与常量
// -----------------------------------------------------------------------------
const DESKTOP_DIR = __dirname;                                  // <project>/app/desktop（打包后为 app.asar 内）
const APP_DIR = path.resolve(DESKTOP_DIR, '..');                // <project>/app
const PROJECT_DIR = path.resolve(APP_DIR, '..');                // <project>
const IS_PACKAGED = app.isPackaged;
const RES_DIR = IS_PACKAGED ? process.resourcesPath : PROJECT_DIR;
// 打包版默认数据目录（用户可写、卸载保留）：%APPDATA%\OpinionLens
// 用户数据目录可在「设置 → 关于 → 数据存储」里改到其他盘；改动的**位置记录**必须放在固定路径，
// 不能跟着 DATA_DIR 走（否则换个盘就找不到自己的配置了）。
const BOOTSTRAP_DIR = path.join(process.env.APPDATA || app.getPath('appData'), 'OpinionLens');
const USER_CONFIG_PATH = path.join(BOOTSTRAP_DIR, 'user-config.json');
const DEFAULT_DATA_DIR = IS_PACKAGED ? BOOTSTRAP_DIR : path.join(APP_DIR, 'data');

function readUserConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(USER_CONFIG_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) {
    return {};
  }
}

const USER_CONFIG = readUserConfig();
const CUSTOM_DATA_DIR = typeof USER_CONFIG.dataDir === 'string' && USER_CONFIG.dataDir.trim()
  ? path.resolve(USER_CONFIG.dataDir)
  : '';
const DATA_DIR = CUSTOM_DATA_DIR || DEFAULT_DATA_DIR;
// 迁移数据目录时跳过的大目录/机器相关标记（Chromium 缓存、兼容回退标记）
const DATA_MIGRATE_SKIP = new Set(['electron', 'compat-no-sandbox.flag']);
const LOG_DIR = path.join(DATA_DIR, 'logs');
const SIDECAR_LOG = path.join(LOG_DIR, 'sidecar.log');
const MAIN_LOG = path.join(LOG_DIR, 'main.log');
const RENDERER_INDEX = path.join(DESKTOP_DIR, 'renderer', 'index.html');
const PRELOAD_PATH = path.join(DESKTOP_DIR, 'preload.js');
const APP_ICON_PATH = path.join(DESKTOP_DIR, 'renderer', 'assets', 'app-icon.ico');

const MC_PYTHON = process.env.MC_PYTHON
  ? path.resolve(process.env.MC_PYTHON)
  : (IS_PACKAGED
    ? path.join(RES_DIR, 'runtime', 'python', 'python.exe')
    : path.join(PROJECT_DIR, 'MediaCrawler', '.venv', 'Scripts', 'python.exe'));
const SIDECAR_ENTRY = process.env.SIDECAR_ENTRY
  ? path.resolve(process.env.SIDECAR_ENTRY)
  : (IS_PACKAGED
    ? path.join(RES_DIR, 'sidecar', 'main.py')
    : path.join(APP_DIR, 'sidecar', 'main.py'));
const MC_ROOT = process.env.MC_ROOT
  ? path.resolve(process.env.MC_ROOT)
  : (IS_PACKAGED ? path.join(RES_DIR, 'MediaCrawler') : path.join(PROJECT_DIR, 'MediaCrawler'));
const REPORT_PIPELINE_DIR = process.env.FS_REPORT_PIPELINE_DIR
  ? path.resolve(process.env.FS_REPORT_PIPELINE_DIR)
  : (IS_PACKAGED
    ? path.join(RES_DIR, 'report_pipeline')
    : path.join(APP_DIR, 'report_pipeline'));

const SIDECAR_READY_TIMEOUT_MS = 25_000;    // 契约要求：25s 内完成 ready + /health
const HEALTH_TIMEOUT_MS = 10_000;           // ready 之后额外等待 /health（已计入总 deadline）
const SIDECAR_READY_RE = /##SIDECAR_READY##(\{.*\})\s*$/;
const SCREENSHOT_DELAY_MS = Number(process.env.SCREENSHOT_DELAY_MS || 2500);
const APP_TITLE = '舆见 OpinionLens';
const APP_ID = 'com.opinionlens.desktop';

// -----------------------------------------------------------------------------
// 命令行参数（Electron 会把未知参数透传给应用）
// -----------------------------------------------------------------------------
function parseCli(argv) {
  const args = argv.slice(1);
  const opts = {
    screenshotPath: null,
    noSidecar: false,
    tray: false,
    dev: false,
    rawNoSandbox: false,
    demoLogin: false,
    demoPage: null,
    demoTab: null,
    sidecarEntryOverride: process.env.SIDECAR_ENTRY || null,
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--demo-login') {
      // 验收/演示辅助：UI 就绪后自动点「扫码登录」，配合 --screenshot 截取应用内二维码
      opts.demoLogin = true;
    } else if (arg === '--demo-page') {
      // 验收/演示辅助：切到指定页面（accounts|tasks|settings）后再截图
      opts.demoPage = args[i + 1] || null;
      i += 1;
    } else if (arg === '--demo-tab') {
      // 验收/演示辅助：设置页切到指定 tab（model|notify|pool|about）后再截图
      opts.demoTab = args[i + 1] || null;
      i += 1;
    } else if (arg === '--screenshot' || arg === '-s') {
      opts.screenshotPath = args[i + 1] ? path.resolve(args[i + 1]) : null;
      i += 1;
    } else if (arg.startsWith('--screenshot=')) {
      opts.screenshotPath = path.resolve(arg.slice('--screenshot='.length));
    } else if (arg === '--no-sidecar') {
      opts.noSidecar = true;
    } else if (arg === '--sidecar-start-fail') {
      // 仅用于验证「sidecar 起不来时窗口不白屏」：强制注入一个不存在的入口
      opts.forceSidecarEntry = path.join(APP_DIR, 'sidecar', '__not_exists__.py');
    } else if (arg === '--no-sandbox') {
      opts.rawNoSandbox = true;
    } else if (arg === '--tray') {
      // 后台常驻：只起 sidecar + 托盘图标，不创建主窗口（开机自启 / 定时采集靠这个模式）
      opts.tray = true;
    } else if (arg === '--dev') {
      opts.dev = true;
    }
  }
  return opts;
}

const CLI = parseCli(process.argv);

// --tray 与 --screenshot 撞车时让 --tray 退位：selftest / 安装包验收都靠 --screenshot 拿真窗口画面，
// 托盘模式不建窗口会让截图永远等不到渲染完成。这样既有的截图与 e2e 入口行为保持一字不变。
const TRAY_MODE = Boolean(CLI.tray) && !CLI.screenshotPath;

// 受限运行环境（CI / 沙箱 / 本机 DSH 会话）中，Chromium 渲染进程可能直接 launch-failed
// （render-process-gone: launch-failed, exitCode 18），窗口会白屏。
// 处理：调试模式（--screenshot / --dev / --no-sidecar）默认关闭 Chromium 沙箱以保证可验证；
//       正式运行（npm start / 打包后）保持沙箱开启；可用 FS_ELECTRON_SANDBOX=1 强制开启。
const DEBUG_MODE = Boolean(CLI.screenshotPath || CLI.dev || CLI.noSidecar);
const FORCE_SANDBOX_ON = process.env.FS_ELECTRON_SANDBOX === '1';
const DEBUG_SANDBOX_OFF = DEBUG_MODE && !FORCE_SANDBOX_ON;
const EFFECTIVE_NO_SANDBOX = DEBUG_SANDBOX_OFF || CLI.rawNoSandbox;
if (EFFECTIVE_NO_SANDBOX) {
  app.commandLine.appendSwitch('no-sandbox');
}

// -----------------------------------------------------------------------------
// Chromium 子进程沙箱兼容（受限网络 / 远程桌面 / EDR 拦截环境常见）
// 现象：GPU process launch failed error_code=18 → FATAL "GPU process isn't usable. Goodbye."
//       或 renderer launch-failed(exitCode 18) → 白屏。
// 策略：
//   1) Windows 默认加 --disable-gpu-sandbox，先避免 GPU 进程 FATAL（否则回退逻辑来不及执行）；
//   2) 曾成功回退过（compat 标记文件存在）或 FS_ELECTRON_COMPAT=1 → 启动即用 --no-sandbox + 关硬件加速；
//   3) 运行中仍遇到 renderer/GPU launch-failed → 写标记 + 自动以 --no-sandbox 重启一次。
// 恢复默认安全模式：删除 app/data/compat-no-sandbox.flag 并设置 FS_ELECTRON_SANDBOX=1。
// -----------------------------------------------------------------------------
const COMPAT_MARKER = path.join(DATA_DIR, 'compat-no-sandbox.flag');
let COMPAT_MARKER_EXISTED = false;
try {
  COMPAT_MARKER_EXISTED = fs.existsSync(COMPAT_MARKER);
} catch (_) {
  /* ignore */
}
const FORCE_COMPAT = process.env.FS_ELECTRON_COMPAT === '1';
const COMPAT_NO_SANDBOX_ACTIVE = EFFECTIVE_NO_SANDBOX || (!FORCE_SANDBOX_ON && (COMPAT_MARKER_EXISTED || FORCE_COMPAT));
if (process.platform === 'win32') {
  // GPU 沙箱在受限环境下最容易先崩（error_code=18），单独关掉它不降低 renderer 隔离
  app.commandLine.appendSwitch('disable-gpu-sandbox');
}
if (COMPAT_NO_SANDBOX_ACTIVE) {
  if (!EFFECTIVE_NO_SANDBOX) app.commandLine.appendSwitch('no-sandbox');
  try {
    app.disableHardwareAcceleration();
  } catch (_) {
    /* ignore */
  }
}

// Electron 自身缓存/崩溃目录落到 app/data/electron，避免污染 %APPDATA% 与文件锁冲突
try {
  app.setPath('userData', path.join(DATA_DIR, 'electron'));
} catch (_) {
  /* 忽略：路径不可写时使用默认 userData */
}

// -----------------------------------------------------------------------------
// 运行状态（app:info 暴露给 preload；不含 token 日志）
// -----------------------------------------------------------------------------
const STATE = {
  token: crypto.randomBytes(32).toString('hex'), // 每次启动随机，不落日志
  baseUrl: null,
  port: null,
  sidecar: {
    ok: false,
    skipped: false,
    starting: true,
    error: null,
    entry: CLI.forceSidecarEntry || SIDECAR_ENTRY,
    python: MC_PYTHON,
  },
};

let mainWindow = null;
let sidecarChild = null;
let sidecarKilled = false;
let isQuitting = false;
let sidecarLogStream = null;

// -----------------------------------------------------------------------------
// 日志（token 一律脱敏；sidecar stdout 落 app/data/logs/sidecar.log）
// -----------------------------------------------------------------------------
function ensureLogDir() {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
  } catch (_) {
    /* 日志目录不可写时不影响主流程 */
  }
}

function redact(text) {
  const str = String(text == null ? '' : text);
  return STATE.token ? str.split(STATE.token).join('***') : str;
}

function appendMainLog(text) {
  try {
    ensureLogDir();
    fs.appendFileSync(MAIN_LOG, `[${new Date().toISOString()}] ${redact(text)}\n`, 'utf8');
  } catch (_) {
    /* ignore */
  }
}

function appendSidecarLog(text) {
  try {
    if (!sidecarLogStream) {
      ensureLogDir();
      sidecarLogStream = fs.createWriteStream(SIDECAR_LOG, { flags: 'a', encoding: 'utf8' });
    }
    sidecarLogStream.write(`[${new Date().toISOString()}] ${redact(text)}\n`);
  } catch (_) {
    /* ignore */
  }
}

function writeSidecarLogHeader() {
  try {
    ensureLogDir();
    const header = [
      '',
      '='.repeat(78),
      `[${new Date().toISOString()}] sidecar launch`,
      `  python : ${MC_PYTHON}`,
      `  entry  : ${STATE.sidecar.entry}`,
      `  data   : ${DATA_DIR}`,
      `  token  : ***（不记录）`,
      '='.repeat(78),
    ].join('\n');
    fs.appendFileSync(SIDECAR_LOG, redact(header) + '\n', 'utf8');
  } catch (_) {
    /* ignore */
  }
}

// -----------------------------------------------------------------------------
// sidecar 启动：spawn → 读 ##SIDECAR_READY## → /health
// -----------------------------------------------------------------------------
class SidecarStartError extends Error {
  constructor(message, { kind = 'startup', tail = [] } = {}) {
    super(message);
    this.name = 'SidecarStartError';
    this.kind = kind;
    this.tail = tail;
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHealth(baseUrl, token, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'unknown';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(2000),
      });
      if (res.ok) return true;
      lastError = `HTTP ${res.status}`;
    } catch (error) {
      lastError = error && error.message ? error.message : String(error);
    }
    await delay(300);
  }
  throw new SidecarStartError(`/health 检查超时（${timeoutMs}ms）：${lastError}`, { kind: 'health' });
}

/**
 * 启动 sidecar 并等待就绪；失败时抛 SidecarStartError（窗口仍会创建并展示错误）。
 * @returns {Promise<{port:number, baseUrl:string, pid:number}>}
 */
async function startSidecar() {
  if (CLI.noSidecar) {
    STATE.sidecar = { ...STATE.sidecar, ok: false, skipped: true, starting: false, error: null };
    appendMainLog('--no-sidecar：跳过 sidecar 启动（仅调试 UI）');
    return null;
  }

  const entry = CLI.forceSidecarEntry || SIDECAR_ENTRY;
  STATE.sidecar.entry = entry;
  STATE.sidecar.starting = true;

  // sidecar 需要写入 <project>/app/data（日志/数据库/导出），启动前确保目录存在
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.mkdirSync(LOG_DIR, { recursive: true });
  } catch (error) {
    appendMainLog(`创建数据目录失败：${error.message}`);
  }

  const problems = [];
  if (!fs.existsSync(MC_PYTHON)) problems.push(`Python 解释器不存在：${MC_PYTHON}`);
  if (!fs.existsSync(entry)) problems.push(`sidecar 入口不存在：${entry}`);
  if (problems.length > 0) {
    const error = new SidecarStartError(`${problems.join('；')}`, { kind: 'precheck' });
    STATE.sidecar = { ...STATE.sidecar, ok: false, starting: false, error: error.message };
    appendMainLog(`sidecar 启动前置检查失败：${error.message}`);
    throw error;
  }

  const deadline = Date.now() + SIDECAR_READY_TIMEOUT_MS;
  const args = [entry, '--port', '0', '--token', STATE.token, '--data-dir', DATA_DIR];

  writeSidecarLogHeader();
  appendMainLog(`spawn sidecar: ${MC_PYTHON} ${path.basename(entry)} --port 0 --token *** --data-dir ${DATA_DIR}`);

  // 模型 API（OpenAI 兼容 / DeepSeek / Anthropic）由用户在「设置 → 模型 API」中配置，
  // 密钥 DPAPI 加密存 app.db；未配置时报告自动使用本地模板（degraded），无需注入任何环境变量。
  const env = {
    ...process.env,
    PYTHONUNBUFFERED: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONNOUSERSITE: '1',
    MC_ROOT,
    MC_PYTHON,
    FS_REPORT_PIPELINE_DIR: REPORT_PIPELINE_DIR,
    FS_APP_VERSION: app.getVersion(),
  };
  // 本机 DSH 环境会注入 ELECTRON_RUN_AS_NODE，子进程不需要，清掉避免副作用
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;

  const child = spawn(MC_PYTHON, args, {
    cwd: IS_PACKAGED ? RES_DIR : PROJECT_DIR,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  sidecarChild = child;
  sidecarKilled = false;

  const tail = [];
  let stdoutBuffer = '';
  let resolvedPort = null;
  let settled = false;

  const ready = new Promise((resolve, reject) => {
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      finish(reject, new SidecarStartError(
        `sidecar 启动超时（${SIDECAR_READY_TIMEOUT_MS}ms）：未收到 ##SIDECAR_READY##。最近日志见 ${SIDECAR_LOG}`,
        { kind: 'timeout', tail: tail.slice(-30) }
      ));
    }, Math.max(1000, deadline - Date.now()));

    const remember = (line) => {
      if (!line) return;
      tail.push(line);
      if (tail.length > 200) tail.shift();
      appendSidecarLog(line);
    };

    const onStdout = (chunk) => {
      stdoutBuffer += chunk.toString('utf8');
      let idx = stdoutBuffer.indexOf('\n');
      while (idx >= 0) {
        const line = stdoutBuffer.slice(0, idx).replace(/\r$/, '');
        stdoutBuffer = stdoutBuffer.slice(idx + 1);
        remember(line);
        if (!resolvedPort) {
          const match = SIDECAR_READY_RE.exec(line);
          if (match) {
            try {
              const payload = JSON.parse(match[1]);
              const port = Number(payload.port);
              if (Number.isInteger(port) && port > 0 && port < 65536) {
                resolvedPort = port;
                finish(resolve, { port });
              } else {
                finish(reject, new SidecarStartError(`##SIDECAR_READY## 端口非法：${line}`, { kind: 'protocol' }));
              }
            } catch (error) {
              finish(reject, new SidecarStartError(`##SIDECAR_READY## JSON 解析失败：${error.message}`, { kind: 'protocol' }));
            }
          }
        }
        idx = stdoutBuffer.indexOf('\n');
      }
    };

    const onStderr = (chunk) => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) remember(line);
    };

    child.stdout.on('data', onStdout);
    child.stderr.on('data', onStderr);
    child.once('error', (error) => {
      finish(reject, new SidecarStartError(`sidecar 进程启动失败：${error.message}`, { kind: 'spawn' }));
    });
    child.once('exit', (code, signal) => {
      if (!resolvedPort) {
        finish(reject, new SidecarStartError(
          `sidecar 刚启动就退出（code=${code} signal=${signal || 'null'}）。最近日志见 ${SIDECAR_LOG}`,
          { kind: 'exit', tail: tail.slice(-30) }
        ));
      }
      appendMainLog(`sidecar 进程退出：code=${code} signal=${signal || 'null'}`);
    });
  });

  let readyInfo;
  try {
    readyInfo = await ready;
  } catch (error) {
    killSidecarProcessTree();
    STATE.sidecar = { ...STATE.sidecar, ok: false, starting: false, error: error.message };
    appendMainLog(`sidecar 启动失败：${error.message}`);
    throw error;
  }

  const baseUrl = `http://127.0.0.1:${readyInfo.port}`;
  try {
    await waitForHealth(baseUrl, STATE.token, Math.min(HEALTH_TIMEOUT_MS, Math.max(1000, deadline - Date.now())));
  } catch (error) {
    killSidecarProcessTree();
    STATE.sidecar = { ...STATE.sidecar, ok: false, starting: false, error: error.message };
    appendMainLog(`sidecar 健康检查失败：${error.message}`);
    throw error;
  }

  STATE.baseUrl = baseUrl;
  STATE.port = readyInfo.port;
  STATE.sidecar = {
    ...STATE.sidecar,
    ok: true,
    starting: false,
    error: null,
    pid: child.pid,
  };
  appendMainLog(`sidecar 就绪：${baseUrl}（pid=${child.pid}）`);
  appendSidecarLog(`sidecar 就绪：${baseUrl}（pid=${child.pid}）`);
  return { port: readyInfo.port, baseUrl, pid: child.pid };
}

/** 杀掉 sidecar 进程树（含 engine/浏览器等子进程）；可重复调用 */
function killSidecarProcessTree() {
  if (sidecarKilled || !sidecarChild || !sidecarChild.pid) {
    sidecarChild = null;
    return;
  }
  sidecarKilled = true;
  const pid = sidecarChild.pid;
  appendMainLog(`终止 sidecar 进程树 pid=${pid}`);
  try {
    const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    if (result.error) throw result.error;
  } catch (error) {
    appendMainLog(`taskkill 失败，回退 child.kill：${error.message}`);
    try {
      sidecarChild.kill('SIGKILL');
    } catch (_) {
      /* ignore */
    }
  }
  sidecarChild = null;
}

/**
 * Chromium 沙箱兼容回退：写 compat 标记（后续启动直接走兼容模式）→ 以 --no-sandbox 重启一次。
 * 返回 true 表示已触发重启（调用方应尽快退出当前实例）。
 */
function relaunchWithCompat(reason) {
  if (process.env.FS_ELECTRON_COMPAT_FALLBACK === '1') {
    appendMainLog(`沙箱兼容回退已尝试过，跳过再次重启（${reason}）`);
    return false;
  }
  process.env.FS_ELECTRON_COMPAT_FALLBACK = '1';
  try {
    ensureLogDir();
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(
      COMPAT_MARKER,
      `[${new Date().toISOString()}] reason=${reason}\n`,
      'utf8'
    );
  } catch (error) {
    appendMainLog(`写兼容标记失败（忽略）：${error.message}`);
  }
  appendMainLog(`Chromium 沙箱兼容回退：${reason} → 自动以 --no-sandbox 重启（后续启动自动使用兼容模式）`);
  const relaunchArgs = process.argv.slice(1).filter((arg) => arg !== '--no-sandbox');
  relaunchArgs.push('--no-sandbox');
  try {
    app.relaunch({ args: relaunchArgs });
  } catch (error) {
    appendMainLog(`app.relaunch 失败：${error.message}`);
  }
  killSidecarProcessTree();
  app.exit(0);
  return true;
}

// GPU/子进程异常兜底：某些环境 GPU 进程会先于 renderer 崩溃（error_code=18 → FATAL）
app.on('child-process-gone', (_event, details) => {
  try {
    appendMainLog(`child-process-gone：${JSON.stringify(details)}`);
  } catch (_) {
    /* ignore */
  }
  const type = details && details.type;
  const fatal = details && (details.reason === 'launch-failed' || details.reason === 'crashed' || details.exitCode === 18);
  if ((type === 'GPU' || type === 'Utility') && fatal && !COMPAT_NO_SANDBOX_ACTIVE && !isQuitting) {
    relaunchWithCompat(`${type} 进程异常（${details.reason}/${details.exitCode}）`);
  }
});
// 旧版 Electron API 兼容
app.on('gpu-process-crashed', (_event, _killed) => {
  if (!COMPAT_NO_SANDBOX_ACTIVE && !isQuitting) {
    relaunchWithCompat('GPU 进程崩溃（gpu-process-crashed）');
  }
});

// -----------------------------------------------------------------------------
// 窗口：优先加载 renderer/index.html；缺失/加载失败时加载内置提示页（绝不白屏）
// -----------------------------------------------------------------------------
function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildFallbackHtml() {
  const sidecarState = STATE.sidecar;
  const rendererReady = fs.existsSync(RENDERER_INDEX);
  const statusChip = CLI.noSidecar
    ? '<span class="chip chip-warn">sidecar 已跳过（--no-sidecar）</span>'
    : sidecarState.ok
      ? `<span class="chip chip-ok">sidecar 在线 · ${escapeHtml(STATE.baseUrl)}</span>`
      : `<span class="chip chip-err">sidecar 未就绪</span>`;
  const errorBlock = sidecarState.error
    ? `<div class="error"><div class="error-title">sidecar 启动失败</div><pre>${escapeHtml(sidecarState.error)}</pre>
       <div class="hint">排查：1) 确认 <code>MediaCrawler\\.venv\\Scripts\\python.exe</code> 存在；2) 确认 <code>app\\sidecar\\main.py</code> 已由 sidecar 负责人交付；3) 查看日志 ${escapeHtml(SIDECAR_LOG)}，或使用 <code>--no-sidecar</code> 先验证 UI。</div></div>`
    : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(APP_TITLE)}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; font-family: "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
    background: radial-gradient(1200px 600px at 20% -10%, #1e3a8a44, transparent), #0b1220;
    color: #e2e8f0; display: flex; align-items: center; justify-content: center; padding: 48px;
  }
  .card { width: min(880px, 100%); background: #111a2e; border: 1px solid #24314d; border-radius: 16px; padding: 36px 40px; box-shadow: 0 24px 80px #0008; }
  .brand { display: flex; align-items: center; gap: 14px; margin-bottom: 8px; }
  .logo { width: 44px; height: 44px; border-radius: 12px; background: linear-gradient(135deg, #2563eb, #0ea5e9); display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 20px; color: #fff; }
  h1 { font-size: 22px; margin: 0; font-weight: 600; letter-spacing: .5px; }
  .sub { color: #94a3b8; font-size: 13px; margin: 6px 0 24px; }
  .chips { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 24px; }
  .chip { font-size: 12px; padding: 5px 12px; border-radius: 999px; border: 1px solid #334155; color: #cbd5e1; }
  .chip-ok { border-color: #14532d; background: #052e16; color: #86efac; }
  .chip-err { border-color: #7f1d1d; background: #2a0a0a; color: #fca5a5; }
  .chip-warn { border-color: #78350f; background: #2a1707; color: #fcd34d; }
  .grid { display: grid; grid-template-columns: 150px 1fr; gap: 10px 18px; font-size: 13px; padding: 20px; background: #0b1220; border: 1px solid #1e293b; border-radius: 12px; }
  .grid dt { color: #64748b; }
  .grid dd { margin: 0; color: #cbd5e1; word-break: break-all; font-family: Consolas, "Cascadia Mono", monospace; }
  .error { margin-top: 20px; padding: 18px 20px; border: 1px solid #7f1d1d; background: #1f0a0a; border-radius: 12px; }
  .error-title { color: #fca5a5; font-weight: 600; margin-bottom: 8px; }
  .error pre { margin: 0 0 10px; white-space: pre-wrap; word-break: break-all; color: #fecaca; font-family: Consolas, monospace; font-size: 12.5px; }
  .hint { color: #94a3b8; font-size: 12.5px; line-height: 1.7; }
  code { background: #0b1220; border: 1px solid #1e293b; border-radius: 5px; padding: 1px 5px; color: #93c5fd; }
  .foot { margin-top: 22px; color: #64748b; font-size: 12px; display: flex; justify-content: space-between; }
</style>
</head>
<body>
  <div class="card">
    <div class="brand"><div class="logo">飞</div><div><h1>${escapeHtml(APP_TITLE)}</h1>
      <div class="sub">Electron 桌面壳已启动${rendererReady ? '' : ' · 渲染进程尚未就绪，当前为内置占位页'}</div></div></div>
    <div class="chips">${statusChip}
      ${rendererReady ? '<span class="chip">renderer 已就绪</span>' : '<span class="chip chip-warn">等待 renderer/index.html</span>'}
    </div>
    <dl class="grid">
      <dt>应用版本</dt><dd>${escapeHtml(app.getVersion())}</dd>
      <dt>Electron</dt><dd>${escapeHtml(process.versions.electron || '')} / Node ${escapeHtml(process.versions.node || '')}</dd>
      <dt>sidecar 地址</dt><dd>${escapeHtml(STATE.baseUrl || '（未就绪）')}</dd>
      <dt>Python</dt><dd>${escapeHtml(MC_PYTHON)}</dd>
      <dt>sidecar 入口</dt><dd>${escapeHtml(STATE.sidecar.entry || '')}</dd>
      <dt>数据目录</dt><dd>${escapeHtml(DATA_DIR)}</dd>
      <dt>日志</dt><dd>${escapeHtml(LOG_DIR)}</dd>
    </dl>
    ${errorBlock}
    <div class="foot"><span>M1 · 采集闭环</span><span>${escapeHtml(new Date().toLocaleString('zh-CN'))}</span></div>
  </div>
</body>
</html>`;
}

function loadFallbackPage(win, reason) {
  appendMainLog(`加载内置占位页：${reason}`);
  const html = buildFallbackHtml();
  const url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
  return win.loadURL(url).catch((error) => appendMainLog(`占位页加载失败：${error.message}`));
}

/** 若 renderer 存在但未自行处理 sidecar 错误，注入一条醒目横幅（不改 renderer 文件） */
async function injectSidecarErrorBanner(win, message) {
  try {
    const payload = JSON.stringify(String(message));
    await win.webContents.executeJavaScript(`(() => {
      if (document.getElementById('__fs_sidecar_error__')) return;
      const box = document.createElement('div');
      box.id = '__fs_sidecar_error__';
      box.setAttribute('data-fs-injected', '1');
      box.style.cssText = 'position:fixed;left:0;right:0;top:0;z-index:2147483647;background:#7f1d1d;color:#fff;' +
        'font:13px/1.6 "Microsoft YaHei",sans-serif;padding:10px 16px;box-shadow:0 2px 12px rgba(0,0,0,.45);white-space:pre-wrap;';
      box.textContent = '采集服务（sidecar）启动失败：' + ${payload} + '\\n可查看日志目录，或联系管理员。';
      document.documentElement.appendChild(box);
    })();`);
    appendMainLog('已向 renderer 注入 sidecar 错误横幅');
  } catch (error) {
    appendMainLog(`注入 sidecar 错误横幅失败：${error.message}`);
  }
}

async function maybeCaptureScreenshot(win) {
  if (!CLI.screenshotPath) return;
  const outPath = CLI.screenshotPath;
  try {
    // 验收辅助：自动切页面（accounts|tasks）后再截图
    if (CLI.demoPage) {
      await delay(2500);
      try {
        const switched = await win.webContents.executeJavaScript(`(() => {
          const el = document.querySelector('[data-page="${String(CLI.demoPage).replace(/[^a-z]/gi, "")}"]');
          if (!el) return false;
          el.click();
          return true;
        })()`);
        appendMainLog(`--demo-page 切换 ${CLI.demoPage}：${switched}`);
        await delay(2500);
      } catch (error) {
        appendMainLog(`--demo-page 失败：${error.message}`);
      }
    }
    // 验收辅助：设置页可指定 tab（model|notify|pool|about）后截图
    if (CLI.demoTab) {
      await delay(900);
      try {
        const tabbed = await win.webContents.executeJavaScript(`(() => {
          const el = document.querySelector('[data-settings-tab="${String(CLI.demoTab).replace(/[^a-z]/gi, "")}"]');
          if (!el) return false;
          el.click();
          return true;
        })()`);
        appendMainLog(`--demo-tab 切换 ${CLI.demoTab}：${tabbed}`);
        await delay(1600);
      } catch (error) {
        appendMainLog(`--demo-tab 失败：${error.message}`);
      }
    }
    // 验收辅助：自动点「扫码登录」并等待真实二维码出现后再截图
    if (CLI.demoLogin) {
      await delay(4000);
      try {
        const clicked = await win.webContents.executeJavaScript(`(() => {
          const btns = Array.from(document.querySelectorAll('button'));
          const b = btns.find((x) => (x.textContent || '').includes('扫码登录'));
          if (!b) return false;
          b.click();
          return true;
        })()`);
        appendMainLog(`--demo-login 点击扫码登录：${clicked}`);
        await delay(22000);
      } catch (error) {
        appendMainLog(`--demo-login 失败：${error.message}`);
      }
    }
    await delay(SCREENSHOT_DELAY_MS);
    const image = await win.webContents.capturePage();
    if (!image || image.isEmpty()) throw new Error('capturePage 返回空图像');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, image.toPNG());
    console.log(`##SCREENSHOT##${outPath}`);
    appendMainLog(`截图已保存：${outPath}`);
    killSidecarProcessTree();
    app.exit(0);
  } catch (error) {
    console.error(`##SCREENSHOT_ERROR##${error.message}`);
    appendMainLog(`截图失败：${error.message}`);
    killSidecarProcessTree();
    app.exit(2);
  }
}

/** 自检 preload/IPC 通路（不改 renderer 文件）：确认 window.fsapi 与 app:info 可用 */
async function preloadSelfCheck(win) {
  try {
    const result = await win.webContents.executeJavaScript(`(async () => {
      const api = window.fsapi || null;
      let info = null;
      if (api && typeof api.getInfo === 'function') {
        try { info = await api.getInfo(); } catch (e) { info = { error: String(e && e.message ? e.message : e) }; }
      }
      return {
        hasFsapi: !!api,
        keys: api ? Object.keys(api) : [],
        baseUrl: info ? (info.baseUrl || null) : null,
        hasToken: !!(info && info.token),
        dataDir: info ? (info.dataDir || null) : null,
        sidecarOk: info && info.sidecar ? !!info.sidecar.ok : null,
        sidecarSkipped: info && info.sidecar ? !!info.sidecar.skipped : null,
      };
    })()`);
    appendMainLog(`preload 自检：${JSON.stringify(result)}`);
    return result;
  } catch (error) {
    appendMainLog(`preload 自检失败：${error.message}`);
    return null;
  }
}

/** e2e / 调试专用：`--e2e-hidden` 时窗口永不显示（不抢焦点、不占用户屏幕）。 */
const E2E_HIDDEN = process.argv.includes('--e2e-hidden') || String(process.env.OPINIONLENS_E2E_HIDDEN || '') === '1';

async function createMainWindow() {
  appendMainLog('createMainWindow：begin');
  const window = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    show: false,
    backgroundColor: '#0b1220',
    title: APP_TITLE,
    icon: APP_ICON_PATH,
    autoHideMenuBar: true,
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      // 兼容模式下（--no-sandbox 已全局生效）显式关闭，避免个别 Electron 版本仍尝试沙箱渲染进程
      sandbox: !COMPAT_NO_SANDBOX_ACTIVE,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
    },
  });
  mainWindow = window;
  appendMainLog('createMainWindow：BrowserWindow created');

  // 禁止新窗口/外部导航（硬性要求）
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event, url) => {
    const isLocal = url.startsWith('file://') || url.startsWith('data:text/html');
    if (!isLocal) {
      event.preventDefault();
      appendMainLog(`已阻止外部导航：${url}`);
    }
  });
  window.webContents.on('did-fail-load', (_e, code, desc, url) => {
    appendMainLog(`did-fail-load：${code} ${desc} ${String(url).slice(0, 120)}`);
  });
  window.webContents.on('render-process-gone', (_e, details) => {
    appendMainLog(`render-process-gone：${JSON.stringify(details)}`);
    // 受限运行环境（CI/沙箱/远程会话）中 Chromium 沙箱可能导致 renderer launch-failed
    // （exitCode 18）。写 compat 标记并以 --no-sandbox 重启一次，避免用户看到白屏/直接闪退。
    const launchFailed = details && (details.reason === 'launch-failed' || details.exitCode === 18);
    if (launchFailed && !COMPAT_NO_SANDBOX_ACTIVE && !isQuitting) {
      relaunchWithCompat(`renderer launch-failed（exitCode=${details && details.exitCode}）`);
    }
  });
  window.webContents.on('console-message', (event) => {
    try {
      const message = event && typeof event === 'object' && 'message' in event ? event.message : String(event);
      appendMainLog(`renderer console：${String(message).slice(0, 500)}`);
    } catch (_) {
      /* ignore */
    }
  });

  window.once('ready-to-show', () => {
    if (E2E_HIDDEN) {
      // 纯 show:false 的窗口在 Windows 上不会为部分帧合成表面，CDP 截图会拿到空白图。
      // 这里改成「显示但完全透明 + 挪到屏幕外 + 不抢焦点」：真实合成表面（截图可靠），
      // 用户侧不可见、不打断全屏游戏。
      try {
        window.setOpacity(0);
        window.setBounds({ x: -20000, y: -20000, width: 1400, height: 900 });
        window.showInactive();
        appendMainLog('createMainWindow：ready-to-show → 透明离屏显示（--e2e-hidden）');
      } catch (error) {
        appendMainLog(`createMainWindow：e2e-hidden 透明显示失败（${error.message}），回退为不显示`);
      }
      return;
    }
    appendMainLog('createMainWindow：ready-to-show → show');
    window.show();
  });
  window.on('closed', () => {
    mainWindow = null;
  });

  // renderer 未就绪/加载失败 → 内置占位页（保证窗口可渲染、不白屏）
  if (fs.existsSync(RENDERER_INDEX)) {
    try {
      appendMainLog(`createMainWindow：loadFile ${RENDERER_INDEX}`);
      await window.loadFile(RENDERER_INDEX);
      appendMainLog('createMainWindow：loadFile done');
    } catch (error) {
      appendMainLog(`加载 renderer 失败：${error.message}`);
      await loadFallbackPage(window, `renderer 加载失败：${error.message}`);
    }
  } else {
    appendMainLog('createMainWindow：renderer/index.html 不存在，加载内置占位页');
    await loadFallbackPage(window, `renderer/index.html 不存在：${RENDERER_INDEX}`);
    appendMainLog('createMainWindow：占位页加载完成');
  }

  // sidecar 失败且 renderer 已加载：补一条可读错误横幅（renderer 自身也可通过 app:info 展示）
  if (!STATE.sidecar.ok && !STATE.sidecar.skipped && STATE.sidecar.error) {
    if (fs.existsSync(RENDERER_INDEX)) await injectSidecarErrorBanner(window, STATE.sidecar.error);
  }

  await preloadSelfCheck(window);

  appendMainLog(`窗口已创建：${window.getSize().join('x')}`);
  maybeCaptureScreenshot(window).catch((error) => {
    console.error(`##SCREENSHOT_ERROR##${error.message}`);
    app.exit(2);
  });
  return window;
}

// -----------------------------------------------------------------------------
// 托盘常驻（--tray）：不建窗口，只挂右下角托盘；窗口由用户按需唤起
// 常驻场景是「后台定时采集」，一张 1400×900 的窗口对用户没有价值，还会抢焦点。
// -----------------------------------------------------------------------------
let tray = null;               // 必须模块级持有：局部变量被 GC 后托盘图标会直接消失
const TRAY_TOOLTIP = '舆见 OpinionLens · 后台运行中';
const REPORTS_DIR = path.join(DATA_DIR, 'reports');

/**
 * 托盘图标候选：沿用 RENDERER_INDEX / PRELOAD_PATH 那套解析（开发=__dirname，
 * 打包=app.asar 内），再补一份 resources 下的拷贝，兼容「renderer 不进 asar」的构建产物。
 */
function trayIconCandidates() {
  const names = ['app-icon.ico', 'app-icon-1024.png'];
  const dirs = [path.join(DESKTOP_DIR, 'renderer', 'assets')];
  if (IS_PACKAGED) dirs.push(path.join(RES_DIR, 'renderer', 'assets'));
  const candidates = [];
  for (const dir of dirs) {
    for (const name of names) candidates.push(path.join(dir, name));
  }
  return candidates;
}

/** 逐个候选尝试；全部不可用时返回 null，由调用方降级为「不挂托盘」 */
function loadTrayImage() {
  for (const candidate of trayIconCandidates()) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const image = nativeImage.createFromPath(candidate);
      if (!image.isEmpty()) return { image, iconPath: candidate };
    } catch (error) {
      appendMainLog(`读取托盘图标失败（${candidate}）：${error.message}`);
    }
  }
  return { image: null, iconPath: null };
}

/** 把窗口唤到前台；没有窗口时只有托盘模式才补建（非托盘模式保持原语义：什么都不做） */
function showMainWindow() {
  if (mainWindow) {
    // Win 上最小化窗口直接 show() 不会还原，先 restore 再 show
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return mainWindow;
  }
  if (!TRAY_MODE) return null;
  // 复用同一套窗口创建逻辑，避免出现第二份配置漂移
  createMainWindow().catch((error) => {
    appendMainLog(`托盘唤起窗口失败：${error.message}`);
  });
  return mainWindow;
}

async function openReportsDir() {
  try {
    // 报告目录由 sidecar 首次出报告时创建；托盘可能被更早点开，这里先补齐
    fs.mkdirSync(REPORTS_DIR, { recursive: true });
    const error = await shell.openPath(REPORTS_DIR);
    if (error) appendMainLog(`打开报告目录失败：${error}`);
  } catch (error) {
    appendMainLog(`打开报告目录异常：${error.message}`);
  }
}

function readAutoLaunch() {
  try {
    return Boolean(app.getLoginItemSettings().openAtLogin);
  } catch (_) {
    return false;
  }
}

function setAutoLaunch(enabled) {
  try {
    // args 里带上 --tray：开机拉起的是「后台常驻」形态，不会在用户登录时弹窗口
    app.setLoginItemSettings({ openAtLogin: enabled, args: ['--tray'] });
    appendMainLog(`开机自启已${enabled ? '开启' : '关闭'}（args=--tray）`);
    if (!IS_PACKAGED) {
      // 开发态自启项指向 electron.exe 本体（没有应用目录参数），只有打包后才能真用
      appendMainLog('[WARN] 未打包运行：开机自启项指向 electron.exe，请在安装版里验证');
    }
  } catch (error) {
    appendMainLog(`设置开机自启失败：${error.message}`);
  }
  // 勾选状态必须来自系统真实值：设置失败时也要把菜单刷回真实状态，别显示假的勾
  refreshTrayMenu();
}

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    { label: '打开舆见', click: () => { showMainWindow(); } },
    { label: '在浏览器打开报告目录', click: () => { openReportsDir(); } },
    { type: 'separator' },
    {
      label: '开机自动启动',
      type: 'checkbox',
      checked: readAutoLaunch(),
      click: (item) => { setAutoLaunch(Boolean(item && item.checked)); },
    },
    // 退出沿用 before-quit / will-quit 现有的 sidecar 清理，不另造一套
    { label: '退出', click: () => { app.quit(); } },
  ]);
}

function refreshTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(buildTrayMenu());
}

/** 创建托盘；图标缺失或环境无托盘支持时只记日志，绝不让进程退出（后台采集还要跑） */
function createTray() {
  const { image, iconPath } = loadTrayImage();
  if (!image) {
    appendMainLog(`[WARN] 托盘图标缺失或无法解码，跳过托盘创建（候选：${trayIconCandidates().join(' | ')}）`);
    console.warn('##TRAY_ICON_MISSING##');
    return null;
  }
  try {
    tray = new Tray(image);
  } catch (error) {
    // 无交互会话（服务/受限桌面）里 Tray 可能直接抛错，属于可降级失败
    tray = null;
    appendMainLog(`[WARN] 创建托盘失败，应用继续以无托盘方式运行：${error.message}`);
    console.warn(`##TRAY_ERROR##${error.message}`);
    return null;
  }
  tray.setToolTip(TRAY_TOOLTIP);
  refreshTrayMenu();
  // 左键单击/双击直接开界面；右键由 setContextMenu 的菜单接管
  tray.on('click', () => { showMainWindow(); });
  tray.on('double-click', () => { showMainWindow(); });
  appendMainLog(`托盘已创建：${iconPath}`);
  return tray;
}

// -----------------------------------------------------------------------------
// 版本更新（GitHub Release）—— 主进程代 renderer 联网，renderer 不直连外网
// 契约 §4.1：app:checkUpdate / app:downloadUpdate / app:runUpdateInstaller
// -----------------------------------------------------------------------------
const UPDATE_REPO = process.env.FS_UPDATE_REPO || 'SolitudeZY/OpinionLens';
const UPDATE_TIMEOUT_MS = 12_000;
const UPDATE_DOWNLOAD_TIMEOUT_MS = 60_000;
const ALLOWED_DOWNLOAD_HOSTS = ['github.com', 'objects.githubusercontent.com', 'githubusercontent.com', 'codeload.github.com'];

// ---- 自动检查 / 跳过版本（状态与 Electron 的 userData 同目录：app/data/electron 或 %APPDATA%\OpinionLens\electron）
const UPDATE_STATE_PATH = path.join(app.getPath('userData'), 'update-state.json');
const AUTO_CHECK_DELAY_MS = 10_000;              // 启动后 10s 再查，别和首屏/登录抢网络
/** 静默安装灰度/调试开关：=1 时 silent 分支只写日志、不真的 spawn 安装包（CI / 本地验证用） */
const UPDATE_DRY_RUN = process.env.OPINIONLENS_UPDATE_DRY_RUN === '1';
/** 测试/离线演示：=v9.9.9 时 fetchLatestRelease 直接返回假 Release（CI 与 CDP 验证「有更新」分支用） */
const UPDATE_FAKE_LATEST = String(process.env.OPINIONLENS_UPDATE_FAKE_LATEST || '').trim();
const UPDATE_STATE_DEFAULT = { autoCheckEnabled: true, lastCheckAt: 0, skippedVersion: '', lastSeenVersion: '' };

/** 最近一次自动检查的结果（只放内存，随进程生灭；持久化的只有上面四个字段） */
let autoCheckResult = null;
let autoCheckTimer = null;

function readUpdateState() {
  try {
    const data = JSON.parse(fs.readFileSync(UPDATE_STATE_PATH, 'utf8'));
    return {
      autoCheckEnabled: data && data.autoCheckEnabled !== false,
      lastCheckAt: Number(data && data.lastCheckAt) || 0,
      skippedVersion: versionKey(data && data.skippedVersion),
      lastSeenVersion: versionKey(data && data.lastSeenVersion),
    };
  } catch (_) {
    return { ...UPDATE_STATE_DEFAULT };
  }
}

function writeUpdateState(patch) {
  const next = { ...readUpdateState(), ...(patch || {}) };
  next.skippedVersion = versionKey(next.skippedVersion);
  next.lastSeenVersion = versionKey(next.lastSeenVersion);
  try {
    fs.mkdirSync(path.dirname(UPDATE_STATE_PATH), { recursive: true });
    fs.writeFileSync(UPDATE_STATE_PATH, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  } catch (error) {
    appendMainLog(`写 update-state.json 失败：${error.message}`);
  }
  return next;
}

/** 把一次 Release 查询结果整理成 renderer 能直接用的形状（与 app:checkUpdate 的返回一致） */
function toUpdateResult(release, current, extra) {
  const hasUpdate = isNewer(current, release.tag);
  return {
    current,
    tag: release.tag,
    latest: versionKey(release.tag),
    hasUpdate,
    releaseUrl: release.htmlUrl,
    releaseName: release.name,
    notes: String(release.notes || '').slice(0, 4000),
    publishedAt: release.publishedAt,
    download: release.download || null,
    source: release.source,
    warning: release.warning || '',
    ...(extra || {}),
  };
}

/**
 * 启动后的静默自动检查：每天最多一次（update.js 的 shouldAutoCheck 判定），
 * 有可操作更新时不弹窗，只通过 app:updateAvailable 推给设置页。
 */
async function runAutoCheck(trigger) {
  const st = readUpdateState();
  const now = Date.now();
  if (!shouldAutoCheck({ enabled: st.autoCheckEnabled, lastCheckAt: st.lastCheckAt, now, intervalMs: AUTO_CHECK_INTERVAL_MS })) {
    appendMainLog(`自动检查更新：跳过（trigger=${trigger || 'startup'}, autoCheckEnabled=${st.autoCheckEnabled}, lastCheckAt=${st.lastCheckAt || '从未'}）`);
    return null;
  }
  const current = app.getVersion();
  try {
    const release = await fetchLatestRelease();
    const result = toUpdateResult(release, current, { auto: true });
    const actionable = result.hasUpdate && isActionable(result.latest, st.skippedVersion);
    autoCheckResult = { ...result, actionable };
    writeUpdateState({ lastCheckAt: now, lastSeenVersion: versionKey(current) });
    appendMainLog(`自动检查更新：当前 v${current} / 最新 ${release.tag}（hasUpdate=${result.hasUpdate}, actionable=${actionable}, source=${release.source}）`);
    if (actionable && mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.webContents.send('app:updateAvailable', {
          tag: release.tag,
          latest: result.latest,
          current,
          hasUpdate: true,
          notes: String(result.notes || '').slice(0, 800),
          releaseUrl: result.releaseUrl,
          download: result.download,
          source: result.source,
        });
      } catch (error) {
        appendMainLog(`推送 app:updateAvailable 失败：${error.message}`);
      }
    }
    return autoCheckResult;
  } catch (error) {
    writeUpdateState({ lastCheckAt: now });
    appendMainLog(`自动检查更新失败：${error.message}`);
    return null;
  }
}

function scheduleAutoCheck() {
  clearTimeout(autoCheckTimer);
  autoCheckTimer = setTimeout(() => {
    runAutoCheck('startup').catch((error) => appendMainLog(`自动检查更新异常：${error.message}`));
  }, AUTO_CHECK_DELAY_MS);
  if (autoCheckTimer.unref) autoCheckTimer.unref();
}

function userAgent() {
  return `OpinionLens/${app.getVersion()} (+https://github.com/${UPDATE_REPO})`;
}

/** GET 一个 JSON 接口（跟随一次 3xx）。 */
function httpGetJson(url, timeoutMs = UPDATE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': userAgent(), Accept: 'application/vnd.github+json' } }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        httpGetJson(new URL(res.headers.location, url).toString(), timeoutMs).then(resolve, reject);
        return;
      }
      if (status !== 200) {
        res.resume();
        reject(new Error(`HTTP ${status}`));
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (_) { reject(new Error('响应不是合法 JSON')); }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`请求超时（${timeoutMs}ms）`)));
    req.on('error', reject);
  });
}

/** 兜底：/releases/latest 的 302 Location 里解析 tag（匿名 API 限流时仍能判断有没有新版）。 */
function httpResolveLatestTag(timeoutMs = UPDATE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      `https://github.com/${UPDATE_REPO}/releases/latest`,
      { method: 'HEAD', headers: { 'User-Agent': userAgent() } },
      (res) => {
        const location = res.headers.location || '';
        res.resume();
        const match = /\/releases\/tag\/([^/?#]+)/.exec(location);
        if (match) resolve(decodeURIComponent(match[1]));
        else reject(new Error(`跳转里没有 tag（HTTP ${res.statusCode || 0}）`));
      }
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`请求超时（${timeoutMs}ms）`)));
    req.on('error', reject);
    req.end();
  });
}

/**
 * 查询最新 Release。API 失败（限流/断网）时退回解析跳转地址，至少拿到版本号与发布页。
 * @returns {Promise<{source:string, tag:string, name:string, notes:string, htmlUrl:string, publishedAt:string, download:object|null, warning?:string}>}
 */
async function fetchLatestRelease() {
  /* 测试/离线演示：OPINIONLENS_UPDATE_FAKE_LATEST=v9.9.9 时直接返回一条假 Release，
     用于 CI / CDP 验证「有更新」分支（不会真的联网，也不影响正常发行）。 */
  if (UPDATE_FAKE_LATEST) {
    const tag = UPDATE_FAKE_LATEST.startsWith('v') ? UPDATE_FAKE_LATEST : `v${UPDATE_FAKE_LATEST}`;
    const version = tag.replace(/^[vV]+/, '');
    return {
      source: 'fake',
      tag,
      name: `v${version}（测试用）`,
      notes: '- 测试用更新说明（OPINIONLENS_UPDATE_FAKE_LATEST）',
      htmlUrl: `https://github.com/${UPDATE_REPO}/releases/tag/${tag}`,
      publishedAt: new Date().toISOString(),
      download: {
        name: `OpinionLens-Setup-${version}.exe`,
        size: 73400320,
        url: `https://github.com/${UPDATE_REPO}/releases/download/${tag}/OpinionLens-Setup-${version}.exe`,
      },
    };
  }
  const apiUrl = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`;
  try {
    const release = await httpGetJson(apiUrl);
    const tag = String(release.tag_name || release.name || '').trim();
    return {
      source: 'api',
      tag,
      name: String(release.name || tag),
      notes: String(release.body || '').slice(0, 4000),
      htmlUrl: String(release.html_url || `https://github.com/${UPDATE_REPO}/releases/tag/${tag}`),
      publishedAt: String(release.published_at || ''),
      download: pickInstallerAsset(release.assets, tag),
    };
  } catch (error) {
    const htmlUrl = `https://github.com/${UPDATE_REPO}/releases/latest`;
    try {
      const tag = await httpResolveLatestTag();
      return {
        source: 'redirect',
        tag,
        name: tag,
        notes: '',
        htmlUrl,
        publishedAt: '',
        download: null,
        warning: `GitHub API 不可用（${error.message}），已按跳转地址解析版本；只能引导到发布页下载`,
      };
    } catch (fallbackError) {
      throw new Error(`检查更新失败：${error.message}；兜底也失败：${fallbackError.message}`);
    }
  }
}

/** 流式下载到本地文件，返回 {path,size}。进度通过 onProgress(received,total) 回报。 */
/**
 * 下载参数（2026-12-02 真机修复）：
 *   - 断点续传：写到 `<dest>.part`，已存在则用 `Range: bytes=N-` 续传，进度从 N 起算（不再「下载完又跳回 0」）；
 *   - 空闲超时：只在「这么久没有收到任何数据」时判失败，而不是给整次下载设 60s 总超时
 *     （169 MB 在慢网下必然超过 60s，旧实现直接掐断再回退，用户看到的就是「速度突然变慢 + 进度归零」）；
 *   - 总上限 30 分钟，兜住彻底卡死的连接。
 */
const UPDATE_IDLE_TIMEOUT_MS = 45_000;
const UPDATE_ABSOLUTE_TIMEOUT_MS = 30 * 60_000;

/** Node https 实现（回退用）：支持 Range 续传 + 空闲超时。 */
function downloadToFile(url, destPath, onProgress, opts = {}) {
  const idleMs = Number(opts.idleTimeoutMs || UPDATE_IDLE_TIMEOUT_MS);
  const rangeFrom = Math.max(0, Number(opts.rangeFrom || 0));
  const append = !!opts.append;
  return new Promise((resolve, reject) => {
    const headers = { 'User-Agent': userAgent() };
    if (rangeFrom > 0) headers.Range = `bytes=${rangeFrom}-`;
    const started = Date.now();
    let settled = false;
    const finish = (fn, arg) => { if (!settled) { settled = true; fn(arg); } };

    const req = https.get(url, { headers }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        downloadToFile(new URL(res.headers.location, url).toString(), destPath, onProgress, opts)
          .then((r) => finish(resolve, r), (e) => finish(reject, e));
        return;
      }
      if (status !== 200 && status !== 206) {
        res.resume();
        finish(reject, new Error(`HTTP ${status}`));
        return;
      }
      const len = Number(res.headers['content-length'] || 0);
      const total = status === 206 ? len + rangeFrom : len;
      let received = 0;
      const out = fs.createWriteStream(destPath, { flags: append ? 'a' : 'w' });
      res.on('data', (chunk) => {
        received += chunk.length;
        if (Date.now() - started > UPDATE_ABSOLUTE_TIMEOUT_MS) {
          req.destroy(new Error('下载超时（30 分钟未完成）'));
          return;
        }
        try { onProgress(rangeFrom + received, total); } catch (_) { /* 进度回调失败不影响下载 */ }
      });
      res.on('error', (error) => finish(reject, error));
      out.on('error', (error) => finish(reject, error));
      out.on('finish', () => out.close(() => finish(resolve, { size: rangeFrom + received, total })));
      res.pipe(out);
    });
    req.setTimeout(idleMs, () => req.destroy(new Error(`下载卡住（${Math.round(idleMs / 1000)}s 无数据）`)));
    req.on('error', (error) => finish(reject, error));
  });
}

/**
 * Chromium 网络栈下载（HTTP/2、系统代理、连接复用 —— 和浏览器同一套链路）。
 * - redirect: 'manual'，每一跳都校验 host（isAllowedDownloadUrl），越界直接 abort；
 * - 支持 Range 续传（append 写 `<dest>.part`）；
 * - 空闲超时 + 30 分钟总上限；
 * - 完成后由调用方校验总大小并 rename。
 */
function downloadToFileNet(url, destPath, onProgress, opts = {}) {
  const idleMs = Number(opts.idleTimeoutMs || UPDATE_IDLE_TIMEOUT_MS);
  const rangeFrom = Math.max(0, Number(opts.rangeFrom || 0));
  const append = !!opts.append;
  return new Promise((resolve, reject) => {
    if (!net || typeof net.request !== 'function') {
      reject(new Error('Electron net 不可用'));
      return;
    }
    let settled = false;
    let received = 0;
    let expected = 0;
    let out = null;
    let request = null;
    let idleTimer = null;
    const startedAt = Date.now();

    function clearIdle() { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } }
    function armIdle() {
      clearIdle();
      idleTimer = setTimeout(() => fail(new Error(`下载卡住（${Math.round(idleMs / 1000)}s 无数据）`)), idleMs);
    }
    function fail(error) {
      if (settled) return;
      settled = true;
      clearIdle();
      try { if (out) out.destroy(); } catch (_) { /* ignore */ }
      try { if (request) request.abort(); } catch (_) { /* ignore */ }
      reject(error);
    }
    function done() {
      if (settled) return;
      settled = true;
      clearIdle();
      const size = rangeFrom + received;
      if (expected > 0 && size !== expected) {
        reject(new Error(`下载不完整（${size}/${expected} 字节）`));
        return;
      }
      resolve({ size, total: expected || size });
    }

    const headers = { 'User-Agent': userAgent() };
    if (rangeFrom > 0) headers.Range = `bytes=${rangeFrom}-`;
    try {
      request = net.request({ url, redirect: 'manual', headers });
    } catch (error) {
      fail(error);
      return;
    }
    armIdle();

    request.on('redirect', (_statusCode, _method, redirectUrl) => {
      if (!isAllowedDownloadUrl(redirectUrl)) {
        appendMainLog(`下载重定向到非白名单域名，已中止：${String(redirectUrl).slice(0, 120)}`);
        fail(new Error('下载被重定向到不允许的域名'));
        return;
      }
      armIdle();
      request.followRedirect();
    });

    request.on('response', (res) => {
      if (settled) return;
      const status = res.statusCode || 0;
      if (status !== 200 && status !== 206) {
        fail(new Error(`HTTP ${status}`));
        return;
      }
      armIdle();
      const pick = (name) => {
        const raw = res.headers && res.headers[name];
        return Array.isArray(raw) ? raw[0] : raw;
      };
      const lenText = pick('content-length');
      const len = Number(lenText) || 0;
      let totalFromRange = 0;
      const rangeText = String(pick('content-range') || '');
      const m = /\/(\d+)\s*$/.exec(rangeText);
      if (m) totalFromRange = Number(m[1]) || 0;
      expected = status === 206 ? totalFromRange || (len + rangeFrom) : len;

      out = fs.createWriteStream(destPath, { flags: append ? 'a' : 'w' });
      out.on('error', fail);
      out.on('finish', done);

      res.on('data', (chunk) => {
        received += chunk.length;
        if (Date.now() - startedAt > UPDATE_ABSOLUTE_TIMEOUT_MS) {
          fail(new Error('下载超时（30 分钟未完成）'));
          return;
        }
        armIdle();
        try { onProgress(rangeFrom + received, expected); } catch (_) { /* 进度回调失败不影响下载 */ }
      });
      res.on('error', fail);
      res.on('aborted', () => fail(new Error('下载连接被中止')));
      res.pipe(out);
    });

    request.on('error', fail);
    request.end();
  });
}

function isAllowedDownloadUrl(raw) {
  try {
    const parsed = new URL(String(raw || ''));
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_DOWNLOAD_HOSTS.some((item) => host === item || host.endsWith('.' + item));
  } catch (_) {
    return false;
  }
}

// -----------------------------------------------------------------------------
// 数据目录迁移（用户把数据从 C 盘挪到其他盘）
// -----------------------------------------------------------------------------
async function copyDataTree(src, dst, skipNames, onEntry) {
  await fs.promises.mkdir(dst, { recursive: true });
  const entries = await fs.promises.readdir(src, { withFileTypes: true });
  let done = 0;
  for (const entry of entries) {
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (!skipNames.has(entry.name)) {
      if (entry.isDirectory()) {
        await fs.promises.cp(from, to, { recursive: true, force: true });
      } else if (entry.isFile()) {
        await fs.promises.copyFile(from, to);
      }
    }
    done += 1;
    try { onEntry(done, entries.length, entry.name); } catch (_) { /* 进度回调失败忽略 */ }
  }
}

function writeUserConfig(patch) {
  const next = { ...readUserConfig(), ...patch };
  fs.mkdirSync(path.dirname(USER_CONFIG_PATH), { recursive: true });
  fs.writeFileSync(USER_CONFIG_PATH, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

function relaunchApp() {
  const args = process.argv.slice(1).filter((arg) => arg !== '--no-sandbox');
  if (process.argv.includes('--no-sandbox')) args.push('--no-sandbox');
  try {
    app.relaunch({ args });
  } catch (error) {
    appendMainLog(`app.relaunch 失败：${error.message}`);
  }
  setTimeout(() => app.exit(0), 300);
}

// -----------------------------------------------------------------------------
// IPC（对齐 CONTRACT §4.1/4.2）
// -----------------------------------------------------------------------------
function registerIpc() {
  // 后台常驻：开机自启（拉起 --tray，只跑 sidecar 与托盘，不弹窗口）
  ipcMain.handle('app:getAutoLaunch', () => ({
    ok: true,
    openAtLogin: readAutoLaunch(),
    packaged: IS_PACKAGED,
  }));
  ipcMain.handle('app:setAutoLaunch', (_event, payload) => {
    const enabled = Boolean(payload && payload.enabled);
    try {
      app.setLoginItemSettings({ openAtLogin: enabled, args: ['--tray'] });
      if (!IS_PACKAGED) {
        appendMainLog('[WARN] 未打包运行：自启项指向 electron.exe，仅在安装版可用');
      }
      refreshTrayMenu(); // 托盘菜单的勾选状态要跟着变
      return { ok: true, openAtLogin: readAutoLaunch(), packaged: IS_PACKAGED };
    } catch (error) {
      appendMainLog(`设置开机自启失败：${error.message}`);
      return {
        ok: false,
        openAtLogin: readAutoLaunch(),
        packaged: IS_PACKAGED,
        error: error.message,
      };
    }
  });
  ipcMain.handle('app:info', () => ({
    baseUrl: STATE.baseUrl,
    token: STATE.token,
    python: MC_PYTHON,
    dataDir: DATA_DIR,
    dataDirDefault: DEFAULT_DATA_DIR,
    dataDirCustom: !!CUSTOM_DATA_DIR,
    userConfigPath: USER_CONFIG_PATH,
    appVersion: app.getVersion(),
    electronVersion: process.versions.electron,
    platform: process.platform,
    arch: process.arch,
    updateRepo: UPDATE_REPO,
    installDir: IS_PACKAGED ? path.dirname(app.getPath('exe')) : '',
    isPackaged: IS_PACKAGED,
    sidecar: {
      ok: STATE.sidecar.ok,
      skipped: STATE.sidecar.skipped,
      starting: STATE.sidecar.starting,
      error: STATE.sidecar.error,
      pid: STATE.sidecar.pid || null,
    },
    dev: CLI.dev,
  }));

  ipcMain.handle('app:openPath', async (_event, targetPath) => {
    if (typeof targetPath !== 'string' || targetPath.trim() === '') {
      return { ok: false, error: '路径无效' };
    }
    const abs = path.resolve(targetPath);
    const error = await shell.openPath(abs);
    return { ok: !error, error: error || null, path: abs };
  });

  ipcMain.handle('app:showItemInFolder', (_event, targetPath) => {
    if (typeof targetPath !== 'string' || targetPath.trim() === '') {
      return { ok: false, error: '路径无效' };
    }
    shell.showItemInFolder(path.resolve(targetPath));
    return { ok: true };
  });

  // 采集动态「原文链接」：交给系统浏览器打开（renderer 被禁止直接弹窗/导航外部 URL）。
  // 安全：仅放行 http/https 且长度 ≤2048；日志只记 host，不落完整 URL。
  ipcMain.handle('app:openExternal', async (_event, url) => {
    if (typeof url !== 'string' || url.trim() === '') {
      return { ok: false, error: '链接无效' };
    }
    const raw = url.trim();
    if (raw.length > 2048) {
      return { ok: false, error: '链接过长（超过 2048 字符）' };
    }
    let parsed;
    try {
      parsed = new URL(raw);
    } catch (_) {
      return { ok: false, error: '链接格式不正确' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: '仅支持 http/https 链接' };
    }
    try {
      await shell.openExternal(parsed.toString());
      appendMainLog(`app:openExternal：已在系统浏览器打开 ${parsed.host}`);
      return { ok: true };
    } catch (error) {
      // 系统错误信息可能包含完整 URL：日志与提示统一脱敏为 <链接>，日志仅记录 host。
      const message = String((error && error.message) || error || '未知错误').slice(0, 200);
      const safeMessage = message.replace(/https?:\/\/\S+/gi, '<链接>');
      appendMainLog(`app:openExternal 失败（${parsed.host}）：${safeMessage}`);
      return { ok: false, error: safeMessage || '系统拒绝打开该链接' };
    }
  });

  // ---- 版本更新 ------------------------------------------------------------
  ipcMain.handle('app:checkUpdate', async () => {
    const current = app.getVersion();
    try {
      const release = await fetchLatestRelease();
      const hasUpdate = isNewer(current, release.tag);
      appendMainLog(`检查更新：当前 v${current} / 最新 ${release.tag}（hasUpdate=${hasUpdate}, source=${release.source}）`);
      return {
        ok: true,
        current,
        latest: release.tag.replace(/^[vV]+/, ''),
        hasUpdate,
        releaseUrl: release.htmlUrl,
        releaseName: release.name,
        notes: release.notes,
        publishedAt: release.publishedAt,
        download: release.download,
        source: release.source,
        warning: release.warning || '',
      };
    } catch (error) {
      appendMainLog(`检查更新失败：${error.message}`);
      return { ok: false, current, error: '检查更新失败：' + String(error.message || error) };
    }
  });

  ipcMain.handle('app:downloadUpdate', async (event, payload) => {
    const url = payload && typeof payload.url === 'string' ? payload.url.trim() : '';
    const rawName = payload && typeof payload.name === 'string' ? payload.name.trim() : '';
    if (!url || !isAllowedDownloadUrl(url)) {
      return { ok: false, error: '下载地址无效（仅支持 GitHub https 地址）' };
    }
    const safeName = (rawName || 'OpinionLens-Setup.exe').replace(/[\\/:*?"<>|]/g, '_').slice(-120);
    const destPath = path.join(os.tmpdir(), 'OpinionLens-update', safeName);
    try {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
    } catch (error) {
      return { ok: false, error: `创建临时目录失败：${error.message}` };
    }
    const sender = event.sender;
    let lastSent = 0;
    const onProgress = (received, total) => {
      const now = Date.now();
      if (now - lastSent < 200 && received !== total) return;
      lastSent = now;
      try {
        sender.send('app:updateProgress', {
          received,
          total,
          percent: total > 0 ? Math.min(100, Math.round((received / total) * 100)) : null,
        });
      } catch (_) { /* 窗口已关闭 */ }
    };
    const partPath = `${destPath}.part`;
    const isUsableInstaller = (filePath) => {
      try {
        const st = fs.statSync(filePath);
        if (!st.isFile() || st.size < 10 * 1024 * 1024) return false;
        const head = Buffer.alloc(2);
        const fd = fs.openSync(filePath, 'r');
        try { fs.readSync(fd, head, 0, 2, 0); } finally { fs.closeSync(fd); }
        return head.toString('latin1') === 'MZ';
      } catch (_) {
        return false;
      }
    };
    /* 已经下好过就别重下：上一次可能卡在「安装」而不是「下载」，重下 169 MB 纯属浪费（也正是用户看到的「进度归零」） */
    if (isUsableInstaller(destPath)) {
      const size = fs.statSync(destPath).size;
      appendMainLog(`复用已下载的安装包：${destPath}（${(size / 1048576).toFixed(1)} MB）`);
      try { onProgress(size, size); } catch (_) { /* ignore */ }
      return { ok: true, path: destPath, size, reused: true };
    }
    try {
      /* 优先走 Chromium 网络栈（HTTP/2 + 系统代理 + 连接复用）；失败用 https 续传同一份 .part（不再从头开始） */
      let result = null;
      let via = 'net';
      const resumeFrom = () => {
        try { return fs.statSync(partPath).size; } catch (_) { return 0; }
      };
      const runWith = async (transport) => {
        const base = resumeFrom();
        if (base > 0) appendMainLog(`检测到未完成的下载，从 ${(base / 1048576).toFixed(1)} MB 处续传`);
        const fn = transport === 'net' ? downloadToFileNet : downloadToFile;
        return fn(url, partPath, onProgress, { rangeFrom: base, append: base > 0 });
      };
      try {
        result = await runWith('net');
      } catch (netError) {
        via = 'https';
        appendMainLog(`Chromium 网络栈下载失败（${netError.message}），回退到 https 实现（续传）`);
        result = await runWith('https');
      }
      /* .part 校验通过后转正，避免把半截文件当成安装包 */
      if (!isUsableInstaller(partPath)) {
        try { fs.rmSync(partPath, { force: true }); } catch (_) { /* ignore */ }
        return { ok: false, error: '下载内容不是有效的 Windows 安装包（可能被网络代理拦截）' };
      }
      fs.renameSync(partPath, destPath);
      appendMainLog(`更新包下载完成：${destPath}（${(result.size / 1048576).toFixed(1)} MB，via=${via}）`);
      return { ok: true, path: destPath, size: result.size };
    } catch (error) {
      /* 保留 .part：下次重试会从断点续传，而不是从 0 开始 */
      appendMainLog(`更新包下载失败：${error.message}（已保留断点，重试将续传）`);
      return { ok: false, error: `下载失败：${String(error.message || error)}（重试会从断点继续）` };
    }
  });

  ipcMain.handle('app:runUpdateInstaller', async (_event, filePath, options) => {
    const silent = !!(options && options.silent);
    if (typeof filePath !== 'string' || !filePath.trim()) {
      return { ok: false, error: '安装包路径无效' };
    }
    const abs = path.resolve(filePath);
    const tmpRoot = path.resolve(os.tmpdir(), 'OpinionLens-update');
    if (!abs.toLowerCase().startsWith(tmpRoot.toLowerCase() + path.sep)) {
      return { ok: false, error: '只允许运行本应用下载到临时目录的安装包' };
    }
    if (!fs.existsSync(abs)) return { ok: false, error: '安装包不存在，请重新下载' };
    // 沙箱/残留测试文件常见 0 字节 .exe：直接运行会弹 Windows 的「此应用无法在你的电脑上运行」。
    // 这里先做完整性校验（MZ 头 + 体积下限），把这类误触发挡在应用内。
    try {
      const stat = fs.statSync(abs);
      const minBytes = 10 * 1024 * 1024;
      if (stat.size < minBytes) {
        return { ok: false, error: `安装包不完整（${(stat.size / 1024).toFixed(0)} KB），请重新下载` };
      }
      const fd = fs.openSync(abs, 'r');
      const head = Buffer.alloc(2);
      try {
        fs.readSync(fd, head, 0, 2, 0);
      } finally {
        fs.closeSync(fd);
      }
      if (head.toString('latin1') !== 'MZ') {
        return { ok: false, error: '安装包不是有效的 Windows 可执行文件，请重新下载' };
      }
    } catch (error) {
      return { ok: false, error: `校验安装包失败：${error.message}` };
    }

    /* 旧路径：打开安装向导（用户在向导里自己下一步）；silent 时才走静默安装 */
    if (!silent) {
      const error = await shell.openPath(abs);
      if (error) return { ok: false, error };
      appendMainLog(`已启动更新安装包：${path.basename(abs)}`);
      return { ok: true, silent: false };
    }

    /* 静默安装前先停掉 sidecar：安装目录里的文件不能被 python/浏览器子进程占着 */
    const sidecarWasRunning = !!(sidecarChild && !sidecarKilled);
    if (sidecarWasRunning) {
      appendMainLog('静默安装：先停止本地服务');
      killSidecarProcessTree();
      await new Promise((resolve) => setTimeout(resolve, 600));
    }

    if (UPDATE_DRY_RUN) {
      appendMainLog(`静默安装（dry-run，未 spawn）：${path.basename(abs)} /S（sidecarWasRunning=${sidecarWasRunning}，参数=[/S]）`);
      return { ok: true, silent: true, dryRun: true };
    }

    /* 静默安装的两个关键点（2026-12-02 真机踩坑修复）：
     *   1) 必须带 `/D=<当前安装目录>`：不带的话 NSIS 会装到默认目录（%LOCALAPPDATA%\Programs\OpinionLens），
     *      自定义安装位置（例如 E:\舆见\OpinionLens）的旧版本永远原地不动 —— 表现为「说有更新、重启还是旧版」。
     *   2) 必须等**本进程退出之后**再跑安装包：NSIS 的 customCheckAppRunning 在静默模式发现应用仍在运行会直接中止
     *      （无界面、无提示），表现为「应用自己关了、安装没发生」。这里用一个 detached 的 PowerShell 看护进程：
     *      等我们的 PID 消失 → 再 /S 安装 → 把安装器输出写进日志。
     */
    if (!app.isPackaged) {
      return { ok: false, error: '开发模式不支持静默安装（请用安装版验证更新流程）' };
    }
    const installDir = path.dirname(app.getPath('exe'));
    const updateTmpDir = path.dirname(abs);
    const installLog = path.join(updateTmpDir, 'install.log');
    const watcherPath = path.join(updateTmpDir, 'install-watcher.ps1');
    const psQuote = (value) => "'" + String(value).replace(/'/g, "''") + "'";
    /* 看护脚本写成独立 .ps1 再 -File 执行：
     *   - 不用 -Command 传一长串，省掉引号/转义地狱；
     *   - **必须以 UTF-8 BOM 写入**：Windows PowerShell 5.1 无 BOM 时按 ANSI 读脚本，中文路径会乱码导致解析失败；
     *   - 脚本正文只用 ASCII，中文只出现在传入的路径变量里（路径本身是参数，不受编码影响）。
     */
    const watcherScript = [
      "$ErrorActionPreference = 'Continue'",
      `$log = ${psQuote(installLog)}`,
      'function Log([string]$m) { try { Add-Content -LiteralPath $log -Value ("[{0}] {1}" -f (Get-Date -Format "HH:mm:ss"), $m) -Encoding UTF8 } catch {} }',
      `Log ("watcher start, waiting for pid=${process.pid}")`,
      `Wait-Process -Id ${process.pid} -ErrorAction SilentlyContinue`,
      'Start-Sleep -Milliseconds 900',
      'Log "app exited, starting silent install"',
      `$exe = ${psQuote(abs)}`,
      `$dir = ${psQuote(installDir)}`,
      'try {',
      '  $p = Start-Process -FilePath $exe -ArgumentList @("/S", "/D=$dir") -WindowStyle Hidden -PassThru -Wait',
      '  Log ("installer exit code: " + $p.ExitCode)',
      '} catch { Log ("install failed: " + $_.Exception.Message) }',
      'Start-Sleep -Seconds 3',
      'if (-not (Get-Process -Name OpinionLens -ErrorAction SilentlyContinue)) {',
      '  try { Start-Process -FilePath (Join-Path $dir "OpinionLens.exe") -WindowStyle Normal; Log "relaunched app" } catch { Log ("relaunch failed: " + $_.Exception.Message) }',
      '} else { Log "app already running (started by installer)" }',
      'Log "watcher done"',
      '',
    ].join("\r\n");
    try {
      fs.mkdirSync(updateTmpDir, { recursive: true });
      fs.writeFileSync(watcherPath, '\ufeff' + watcherScript, 'utf8');   // BOM：让 PowerShell 5.1 按 UTF-8 解析
      appendMainLog(`静默安装看护脚本已写入：${watcherPath}`);
    } catch (error) {
      appendMainLog(`写入看护脚本失败：${error.message}`);
      return { ok: false, error: `写入看护脚本失败：${error.message}` };
    }
    let spawnError = null;
    try {
      /* 看护进程必须「二次拉起」，不能直接 spawn(detached:true)。
       * 实测（Windows 11 + Electron 45）：
       *   - detached:true → 等价于 DETACHED_PROCESS，powershell.exe 拿不到控制台，
       *     进程立刻以 0 退出、脚本一行都不执行（连 install.log 都不会建）——
       *     这就是「点了更新、关了程序、版本没变」的根因；
       *   - 不加 detached → 父进程退出时它被一起带走，等不到安装那一步；
       *   - 由一个前导 PowerShell 用 Start-Process 再拉起看护脚本 → 既真的执行、又能活过本进程。
       * 前导进程只负责 launch，用 -Command 一步完成，退出很快。
       */
      const psArg = (value) => "'" + String(value).replace(/'/g, "''") + "'";
      const innerArgs = [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-WindowStyle', 'Hidden', '-File', watcherPath,
      ];
      const launcher =
        `Start-Process -FilePath 'powershell.exe' -ArgumentList @(${innerArgs.map(psArg).join(',')}) -WindowStyle Hidden`;
      const child = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command', launcher,
      ], { stdio: 'ignore', windowsHide: true });
      child.on('error', (error) => {
        spawnError = error;
        appendMainLog(`静默安装看护进程 spawn 出错：${error.message}`);
      });
      child.unref();
      await new Promise((resolve) => setTimeout(resolve, 400));
      if (spawnError) return { ok: false, error: `启动静默安装失败：${spawnError.message}` };
      appendMainLog(
        `静默安装已排队：${path.basename(abs)} /S /D=${installDir}（应用退出后由看护进程执行；日志 ${installLog}）`
      );
      /* NSIS runAfterFinish 会在装完后拉起新版本，这里尽快退出，把安装目录让出来 */
      setTimeout(() => { app.quit(); }, 400);
      return { ok: true, silent: true };
    } catch (error) {
      appendMainLog(`静默安装失败：${error.message}`);
      return { ok: false, error: `启动静默安装失败：${error.message}` };
    }
  });

  // ---- 自动检查更新 / 跳过版本 ----------------------------------------------
  ipcMain.handle('app:getUpdateState', () => {
    const st = readUpdateState();
    const latest = autoCheckResult
      ? {
          tag: autoCheckResult.tag,
          latest: autoCheckResult.latest,
          current: autoCheckResult.current,
          hasUpdate: autoCheckResult.hasUpdate,
          actionable: autoCheckResult.actionable,
          notes: autoCheckResult.notes,
          releaseUrl: autoCheckResult.releaseUrl,
          download: autoCheckResult.download,
          source: autoCheckResult.source,
          warning: autoCheckResult.warning,
        }
      : null;
    return {
      autoCheckEnabled: st.autoCheckEnabled,
      lastCheckAt: st.lastCheckAt,
      skippedVersion: st.skippedVersion,
      lastSeenVersion: st.lastSeenVersion,
      latest,
      updateStatePath: UPDATE_STATE_PATH,
      dryRun: UPDATE_DRY_RUN,
    };
  });

  ipcMain.handle('app:skipUpdate', (_event, payload) => {
    const requested = versionKey(payload && payload.version);
    const fallback = versionKey(autoCheckResult && (autoCheckResult.latest || autoCheckResult.tag));
    const version = requested || fallback;
    if (!version) return { ok: false, error: '版本号无效' };
    writeUpdateState({ skippedVersion: version });
    appendMainLog(`已跳过版本 v${version}（后续自动检查不再提示该版本）`);
    return { ok: true, skippedVersion: version };
  });

  ipcMain.handle('app:setAutoUpdate', (_event, payload) => {
    const enabled = !!(payload && payload.enabled);
    writeUpdateState({ autoCheckEnabled: enabled });
    appendMainLog(`自动检查更新：${enabled ? '已开启' : '已关闭'}`);
    return { ok: true, autoCheckEnabled: enabled };
  });

  // ---- 数据目录 ------------------------------------------------------------
  ipcMain.handle('app:chooseDataDir', async () => {
    const options = {
      title: '选择数据保存目录',
      defaultPath: DATA_DIR,
      buttonLabel: '使用此目录',
      properties: ['openDirectory', 'createDirectory'],
    };
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
      return { ok: false, canceled: true };
    }
    return { ok: true, path: result.filePaths[0] };
  });

  ipcMain.handle('app:migrateDataDir', async (event, targetRaw) => {
    const targetText = typeof targetRaw === 'string' ? targetRaw.trim() : '';
    if (!targetText) return { ok: false, error: '目标目录无效' };
    const target = path.resolve(targetText);
    const source = path.resolve(DATA_DIR);
    const lowerTarget = target.toLowerCase();
    const lowerSource = source.toLowerCase();
    if (!path.isAbsolute(targetText)) return { ok: false, error: '请选择绝对路径' };
    if (lowerTarget === lowerSource) return { ok: false, error: '目标目录与当前数据目录相同' };
    if (lowerTarget.startsWith(lowerSource + path.sep)) return { ok: false, error: '目标目录不能位于当前数据目录内部' };
    if (lowerSource.startsWith(lowerTarget + path.sep)) return { ok: false, error: '目标目录不能是当前数据目录的上级目录' };
    if (fs.existsSync(path.join(target, 'app.db'))) {
      return { ok: false, code: 'DATA_TARGET_OCCUPIED', error: '目标目录已存在 OpinionLens 数据（app.db），请另选空目录' };
    }
    try {
      fs.mkdirSync(target, { recursive: true });
      const probe = path.join(target, '.ol-write-probe');
      fs.writeFileSync(probe, 'ok', 'utf8');
      fs.rmSync(probe, { force: true });
    } catch (error) {
      return { ok: false, code: 'DATA_TARGET_NOT_WRITABLE', error: `目标目录不可写：${error.message}` };
    }

    const sender = event.sender;
    const progress = (step, label, extra) => {
      try { sender.send('app:dataDirProgress', { step, label, ...(extra || {}) }); } catch (_) { /* 窗口已关闭 */ }
    };
    const wasRunning = !!(sidecarChild && !sidecarKilled);
    progress('stopping', '停止本地服务…');
    killSidecarProcessTree();
    try {
      progress('copying', '复制数据…', { percent: 0 });
      await copyDataTree(source, target, DATA_MIGRATE_SKIP, (done, total, name) => {
        progress('copying', `复制 ${name}（${done}/${total}）`, { percent: Math.round((done / Math.max(1, total)) * 100) });
      });
      progress('config', '写入配置…');
      writeUserConfig({ dataDir: target, dataDirUpdatedAt: new Date().toISOString() });
      appendMainLog(`数据目录已迁移：${source} → ${target}（旧目录保留，可手动清理）`);
      progress('restarting', '重启应用…');
      relaunchApp();
      return { ok: true, source, target, oldDirKept: true, needRestart: true };
    } catch (error) {
      appendMainLog(`数据目录迁移失败：${error.message}`);
      if (wasRunning) {
        startSidecar().catch((restartError) => appendMainLog(`迁移失败后重启 sidecar 失败：${restartError.message}`));
      }
      return { ok: false, code: 'DATA_MIGRATE_FAILED', error: `迁移失败：${error.message}` };
    }
  });

  ipcMain.handle('app:resetDataDir', async () => {
    try {
      const current = readUserConfig();
      delete current.dataDir;
      delete current.dataDirUpdatedAt;
      fs.mkdirSync(path.dirname(USER_CONFIG_PATH), { recursive: true });
      fs.writeFileSync(USER_CONFIG_PATH, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
      appendMainLog(`数据目录已恢复默认：${DEFAULT_DATA_DIR}`);
      relaunchApp();
      return { ok: true, target: DEFAULT_DATA_DIR, needRestart: true };
    } catch (error) {
      return { ok: false, error: `恢复默认目录失败：${error.message}` };
    }
  });
}

// -----------------------------------------------------------------------------
// 应用生命周期
// -----------------------------------------------------------------------------
function bootstrapSingleInstance() {
  // 截图模式（验收/CI）不抢单实例锁，避免与已打开窗口互相退出
  if (CLI.screenshotPath) return true;
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
    return false;
  }
  app.on('second-instance', () => {
    // 第二个实例被拦下：把已有实例唤到前台。托盘模式下窗口可能还没建出来，
    // 交给 showMainWindow 按需补建；非托盘模式仍沿用「有窗口才动」的旧语义。
    showMainWindow();
  });
  return true;
}

app.setAppUserModelId(APP_ID);
Menu.setApplicationMenu(null);

app.whenReady().then(async () => {
  ensureLogDir();
  appendMainLog(`应用启动：${APP_TITLE} ${app.getVersion()} electron=${process.versions.electron} node=${process.versions.node}`);
  appendMainLog(`截图模式：${CLI.screenshotPath || 'off'}；--no-sidecar：${CLI.noSidecar}；--dev：${CLI.dev}`);
  appendMainLog(`调试模式关闭 Chromium 沙箱：${EFFECTIVE_NO_SANDBOX}（正式运行保持开启；FS_ELECTRON_SANDBOX=1 可强制开启）`);

  if (!bootstrapSingleInstance()) return;
  registerIpc();

  if (TRAY_MODE) {
    // 自动化验证靠这行 grep；同时落一份到 main.log
    console.log('##TRAY_MODE##');
    appendMainLog('后台常驻（tray）模式启动：不创建主窗口，sidecar 照常拉起');
    // 托盘先挂上：sidecar 万一失败，用户仍能从托盘打开界面看到错误横幅
    createTray();
  }

  try {
    await startSidecar();
  } catch (error) {
    // 失败不退出：照常创建窗口，由内置页/横幅展示可读错误
    appendMainLog(`sidecar 未就绪（继续创建窗口）：${error.message}`);
  }

  if (TRAY_MODE) {
    // 托盘模式不建窗口：sidecar 失败原因只记日志，等用户点「打开舆见」时由窗口内横幅呈现
    appendMainLog(`托盘模式：主窗口未创建（sidecar ok=${STATE.sidecar.ok}）`);
  } else {
    await createMainWindow();
  }

  /* 启动后静默检查一次更新（每天上限一次；有更新只推事件，不弹窗打扰） */
  scheduleAutoCheck();

  // DevTools 默认不弹：e2e / 截图 / --e2e-hidden 下自动开只会多一个窗口打扰用户。
  // 需要时显式加 `--devtools`（或设 OPINIONLENS_DEVTOOLS=1）。
  const WANT_DEVTOOLS = process.argv.includes('--devtools') || String(process.env.OPINIONLENS_DEVTOOLS || '') === '1';
  if (WANT_DEVTOOLS && !CLI.screenshotPath && !E2E_HIDDEN) {
    mainWindow?.webContents.openDevTools({ mode: 'detach' });
  }
});

app.on('window-all-closed', () => {
  // 托盘常驻模式：关窗只是收起界面，sidecar 与后续定时采集必须继续活着
  if (TRAY_MODE && tray) return;
  killSidecarProcessTree();
  app.quit();
});

app.on('before-quit', () => {
  isQuitting = true;
  killSidecarProcessTree();
});

app.on('will-quit', () => {
  killSidecarProcessTree();
  // 显式销毁，避免退出后通知区残留一个点不动的图标
  if (tray) {
    try {
      tray.destroy();
    } catch (_) {
      /* ignore */
    }
    tray = null;
  }
});

process.on('uncaughtException', (error) => {
  appendMainLog(`uncaughtException：${error && error.stack ? error.stack : error}`);
  try {
    killSidecarProcessTree();
  } catch (_) {
    /* ignore */
  }
  // 托盘常驻是后台采集的唯一入口，无窗口时也自愈继续跑；普通无窗口进程仍按原逻辑退出
  if (!mainWindow && !TRAY_MODE) app.exit(1);
});

process.on('unhandledRejection', (reason) => {
  appendMainLog(`unhandledRejection：${reason && reason.stack ? reason.stack : reason}`);
});

// 导出少量内部函数便于本地 node 语法/行为冒烟（不会在 Electron 运行时用到）
module.exports = {
  parseCli,
  buildFallbackHtml,
  STATE,
  MC_PYTHON,
  SIDECAR_ENTRY,
  DATA_DIR,
};
