const { app, BrowserWindow, ipcMain, dialog, shell, session, screen, Menu, net, Tray, nativeImage, nativeTheme, Notification } = require('electron');
const { exec, fork } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
// 定时签到调度器（node-schedule 已在 dependencies；加载失败时降级为不调度，不影响其余功能）
let scheduleLib = null;
try { scheduleLib = require('node-schedule'); } catch (e) { console.warn('[签到调度] node-schedule 加载失败，定时签到不可用:', e.message); }

// 常量定义

// 用户数据存放目录：
//  - 开发模式：项目目录下 data/
//  - 打包后：程序所在目录下 data/（绿色便携，数据跟程序走）
//    🔴 不能写入 resources/app.asar 内部 —— asar 归档只读，写入会报 ENOENT；
//    portable 版以 PORTABLE_EXECUTABLE_DIR（真实 exe 所在目录）为准
const DATA_DIR = app.isPackaged
  ? path.join(process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(app.getPath('exe')), 'data')
  : path.join(__dirname, 'data');

// 所有 session 数据（cookie/localStorage/IndexedDB 等）重定向到 DATA_DIR 下的 user-data，
// 与配置文件放一起跟随程序目录，便于备份/迁移/清理。
// 必须在 app ready 之前、任何 session 创建前调用。
app.setPath('userData', path.join(DATA_DIR, 'user-data'));

// 应用图标（开发模式读取 resources/icon.ico；打包后 exe 图标由 electron-builder 注入）
const APP_ICON_PATH = path.join(__dirname, 'resources', 'icon.ico');

// 打包后禁用 GPU 合成：消除全屏透明置顶窗口（坐标拾取器）在 DWM 合成时 GPU 进程崩溃
// 仅禁用合成层（保留 GPU 光栅化），主窗口 webview 文字/图片仍用 GPU 渲染，软件合成 60fps 无压力
// 开发版不受影响（DevTools/未最大化主窗口使合成区域小，不触发崩溃）
if (app.isPackaged) {
  app.commandLine.appendSwitch('disable-gpu-compositing');
}

// 允许读写的数据文件白名单（防止渲染进程通过文件名参数访问任意文件）
const ALLOWED_FILES = ['apps.json', 'events.json', 'settings.json', 'sign-tasks.json', 'bg-run.json', 'sign-schedule.json', 'sign-session-cookies.json', 'sign-log.json', 'sign-removed.json'];

// 每个数据文件对应的默认值（文件不存在或损坏时使用）
const DEFAULT_VALUES = {
  'apps.json': [],
  'events.json': [],
  'settings.json': { theme: 'light' },
  'sign-tasks.json': [],
  // 「关闭后继续后台运行」独立文件（主进程持有，避免与渲染进程的 settings.json 互相覆盖）
  'bg-run.json': { enabled: false },
  // 定时自动签到配置：enabled=是否开启，time=每天触发时间（HH:MM，24 小时制）
  'sign-schedule.json': { enabled: false, time: '09:00' },
  // 签到记录（成功/失败历史，最新在前；由 sign:log-result 写入）
  'sign-log.json': [],
  // 签到 session 的 Cookie 快照（含会话级 Cookie，重启回填用；见 _hwSaveSessionCookies）
  'sign-session-cookies.json': [],
  // 用户删除过的签到任务 id 名单（自动预置逻辑据此跳过，避免删了又被自动加回来）
  'sign-removed.json': []
};

/** 本地时区的 YYYY-MM-DD（与渲染层 DateUtil.today() 口径一致，避免 UTC 跨日误判） */
function localDateStr(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// 签到窗口管理（持久化 Cookie 实现免登录）

/**
 * 签到专用 BrowserWindow 实例集合
 * key = taskId, value = { win: BrowserWindow, session: Session }
 *
 * 设计要点：
 *  - 每个签到任务一个独立窗口，共享同一个 session（cookie 持久化到磁盘）
 *  - 默认隐藏（skipTaskbar + hide），用户需要登录时通过「显示」按钮调出
 *  - 登录一次后 cookie 写入磁盘，下次启动直接可用
 */
const SIGN_WINDOWS = new Map();
// 签到专用 session（独立于主窗口 session，cookie 持久化存储）
let signSession = null;

function getSignSession() {
  if (!signSession) {
    signSession = session.fromPartition('persist:signin', { cache: true });
    // 允许抓取本地存储（LocalStorage），部分站点登录状态靠它而非 Cookie
    signSession.setPermissionRequestHandler((wc, permission, callback) => {
      const allowed = ['storage', 'cookie', 'webStorage'].includes(permission);
      callback(allowed);
    });
  }
  return signSession;
}

/**
 * 将输入统一转换为 BrowserWindow 可加载的 URL
 *
 * 为什么 .exe/.zip 不行？
 *   BrowserWindow 底层是 Chromium，它只认识 .html/.htm/.mhtml/.svg/.txt/.pdf 这类
 *   可以被浏览器渲染的文件。遇到 .exe/.zip/.rar 等二进制，Chromium 会判定为
 *   "要下载的文件"，于是弹出另存为对话框——这不是 bug，是 Chromium 的默认行为。
 *
 * 所以：
 *   - 想自动化点按钮 → 必须是可被 BrowserWindow 渲染的 HTML 文件 或 远程网址
 *   - 想启动 .exe 程序 → 用「首页的软件快捷启动」功能，或者我可以扩展成"启动程序型任务"
 *
 * @param {string} input 用户填的 URL 或文件路径
 * @returns {{ url: string, isLocal: boolean, error?: string }}
 */
function normalizeSignUrl(input) {
  if (!input || typeof input !== 'string') {
    return { url: '', isLocal: false, error: 'URL 不能为空' };
  }
  const trimmed = input.trim();

  // 情况 1：已经是标准协议，直接返回（远程网址、file:// 本地网页、data: 都 OK）
  if (/^(https?:|file:|app:|data:)/i.test(trimmed)) {
    return { url: trimmed, isLocal: /^file:/i.test(trimmed) };
  }

  // 情况 2：本地文件路径
  const isWinAbs = /^[a-zA-Z]:[\\/]/.test(trimmed);
  const looksLikeLocal = isWinAbs || trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../') || trimmed.includes('\\');

  if (looksLikeLocal) {
    let absPath = trimmed;
    if (isWinAbs) {
      absPath = trimmed.replace(/\//g, '\\');
    } else {
      absPath = path.resolve(__dirname, trimmed);
    }

    if (!fs.existsSync(absPath)) {
      return { url: '', isLocal: true, error: '本地文件不存在：' + absPath };
    }

    // 🔴 关键校验：只允许 Chromium 能渲染的文件类型
    const ext = path.extname(absPath).toLowerCase();
    const ALLOWED_WEB_EXTS = ['.html', '.htm', '.mhtml', '.svg', '.txt', '.pdf'];

    if (ALLOWED_WEB_EXTS.indexOf(ext) === -1) {
      // 把不被支持的扩展名列出来，给用户明确的方向
      return {
        url: '',
        isLocal: true,
        error: '文件类型不被支持（' + ext + '）。签到自动化需要可被浏览器渲染的 HTML 页面。' +
          '如果想启动 .exe 程序，请用首页的「软件快捷启动」功能，或把 .exe 包装成一个 HTML 壳。'
      };
    }

    // ✅ 通过校验，转成 file:/// 协议
    const fileUrl = require('url').pathToFileURL(absPath).href;
    return { url: fileUrl, isLocal: true };
  }

  // 情况 3：看起来既不像网址也不像路径
  return {
    url: '',
    isLocal: false,
    error: '无法识别的 URL 或路径，请填写 https:// 网址 或 本地 HTML 文件路径（如 d:\\pages\\signin.html）'
  };
}

/**
 * 创建（或复用）一个签到专用 BrowserWindow
 * @param {string} taskId   签到任务 ID
 * @param {string} url      目标 URL 或本地文件路径
 * @returns {BrowserWindow}
 */
function getOrCreateSignWindow(taskId, url) {
  if (SIGN_WINDOWS.has(taskId)) return SIGN_WINDOWS.get(taskId).win;

  const normalized = normalizeSignUrl(url);
  if (normalized.error) {
    throw new Error(normalized.error);
  }

  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    show: false,                 // 默认隐藏
    skipTaskbar: true,           // 任务栏不显示
    autoHideMenuBar: true,
    title: '签到窗口',
    webPreferences: {
      session: getSignSession(), // 独立持久化 session
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  win.on('closed', () => {
    SIGN_WINDOWS.delete(taskId);
    // 关窗时顺手把 Cookie 落盘（用户刚在窗口里登录完就关窗，也能保住登录态）
    _hwSaveSessionCookies();
  });

  // 加载（远程网页 or 本地 HTML 文件，自动识别）
  win.loadURL(normalized.url);

  SIGN_WINDOWS.set(taskId, { win });
  return win;
}

// 工具函数

/**
 * 确保 data/ 目录存在（应用首次运行时自动创建，不存在则递归创建）
 */
function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

/**
 * 打包版首次运行的数据初始化：
 * 把打包时经 extraResources 带入的 resources/data 复制到程序目录 data/，
 * 实现「开箱即用」（exe 旁 data 已有同名文件则以用户数据优先，不覆盖）
 */
function initDataDir() {
  ensureDataDir();
  if (!app.isPackaged) return;
  const bundledDir = path.join(process.resourcesPath, 'data');
  if (!fs.existsSync(bundledDir)) return;
  ALLOWED_FILES.forEach((name) => {
    const target = path.join(DATA_DIR, name);
    const source = path.join(bundledDir, name);
    if (!fs.existsSync(target) && fs.existsSync(source)) {
      try {
        fs.copyFileSync(source, target);
      } catch (e) {
        console.error('初始化数据文件失败：', name, e);
      }
    }
  });
}

/**
 * 根据文件名返回完整的数据文件路径，并做白名单校验
 * @param {string} filename 数据文件名（例如 apps.json）
 * @returns {string} 文件的绝对路径
 */
function getDataPath(filename) {
  if (!ALLOWED_FILES.includes(filename)) {
    throw new Error('不允许访问的数据文件：' + filename);
  }
  return path.join(DATA_DIR, filename);
}

/**
 * 读取 JSON 数据文件（带容错处理）
 * @param {string} filename 数据文件名
 * @returns {*} 解析后的数据；文件不存在 / 损坏时返回默认值
 */
function readData(filename) {
  const filePath = getDataPath(filename);
  const fallback = DEFAULT_VALUES[filename];
  try {
    if (!fs.existsSync(filePath)) {
      return fallback;
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    // 用默认值的类型做基本校验
    if (Array.isArray(fallback) && !Array.isArray(parsed)) {
      return fallback;
    }
    if (fallback && typeof fallback === 'object' && !Array.isArray(fallback) &&
      (parsed === null || typeof parsed !== 'object')) {
      return fallback;
    }
    return parsed;
  } catch (err) {
    console.error('读取数据文件失败：', err);
    return fallback;
  }
}

/**
 * 把数据写入 JSON 文件（同步写入，保证数据可靠落盘）
 * @param {string} filename 数据文件名
 * @param {*} data 要写入的数据
 */
function writeData(filename, data) {
  ensureDataDir();
  const filePath = getDataPath(filename);
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
}

// 窗口创建

// 主窗口引用（托盘恢复窗口使用）
let mainWindow = null;

// 系统标题栏按钮（最小/最大/关闭）配色：跟随应用主题，避免暗色主题下按钮区突兀
// 与 styles.css 的 --titlebar-bg / --titlebar-text 两套主题值保持一致
const TITLEBAR_COLORS = {
  light: { color: '#cbdbff', symbolColor: '#1E293B' },
  dark:  { color: '#1E2639', symbolColor: '#E8EDF8' }
};

/** 把主题模式解析为 light/dark（system 模式跟 OS） */
function resolveThemeForTitlebar(mode) {
  if (mode === 'system' || !mode) return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
  return mode === 'dark' ? 'dark' : 'light';
}

/** 把指定 resolved 主题应用到系统标题栏按钮区 */
function applyTitlebarTheme(resolved) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const c = TITLEBAR_COLORS[resolved === 'dark' ? 'dark' : 'light'];
  try { mainWindow.setTitleBarOverlay(c); } catch (e) {}
}
// 「关闭后继续后台运行」状态（与 data/bg-run.json 同步，close 拦截据此判断）
let backgroundRun = false;
// 是否正在真正退出（before-quit 置 true，放行 close 事件）
let quitting = false;
// 系统托盘实例
let tray = null;
// 本次运行期间是否已提示过「最小化到托盘」（避免每次关闭都打扰）
let bgNoticeShown = false;

/**
 * 显示并聚焦主窗口（托盘点击 / 菜单恢复使用）
 */
function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/**
 * 创建系统托盘
 * 说明：「关闭后继续后台运行」时窗口被隐藏，托盘是用户找回窗口 / 退出的入口。
 *       优先取内置图标 resources/icon.ico，读取失败时回退到 exe 关联图标。
 */
function createTray() {
  // 优先使用内置图标 resources/icon.ico；读取失败时回退到 exe 关联图标
  let localIcon = null;
  try {
    if (fs.existsSync(APP_ICON_PATH)) localIcon = nativeImage.createFromPath(APP_ICON_PATH);
  } catch (_) { /* 忽略读取异常，走回退 */ }
  const iconPromise = (localIcon && !localIcon.isEmpty())
    ? Promise.resolve(localIcon)
    : app.getFileIcon(process.execPath, { size: 'small' }).catch(() => null);
  iconPromise.then((img) => {
      tray = new Tray(img && !img.isEmpty() ? img : nativeImage.createEmpty());
      tray.setToolTip('软件自动签到');
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: '显示主面板', click: showMainWindow },
        { type: 'separator' },
        {
          label: '退出',
          click: () => {
            quitting = true;   // 放行 close 拦截，真正退出
            app.quit();
          }
        }
      ]));
      // Windows 左键单击托盘图标：恢复主面板
      tray.on('click', showMainWindow);
    });
}

/**
 * 创建主窗口，并设置安全参数：
 *   contextIsolation: true —— 开启上下文隔离，渲染进程无法直接访问 Node
 *   nodeIntegration: false —— 关闭 Node 集成，防止远程代码获得系统权限
 *   preload                   —— 通过 contextBridge 安全暴露 API
 */
function createWindow() {
  // 初始标题栏按钮配色：按持久化主题 + 系统明暗预选，避免启动瞬间闪错色
  const _initResolved = resolveThemeForTitlebar((readData('settings.json') || {}).theme);
  const _initTb = TITLEBAR_COLORS[_initResolved];
  const win = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 860,
    minHeight: 600,
    title: '软件自动签到',
    icon: fs.existsSync(APP_ICON_PATH) ? APP_ICON_PATH : undefined,
    // Windows 原生集成：隐藏系统标题栏但保留系统绘制的最小/最大/关闭按钮（Win10/11 风格）。
    // 系统接管 Aero Snap（拖边缘半屏/最大化）、Win+方向键、Win11 Snap Layouts、双击最大化、任务栏缩略图。
    // 代价：窗口本身为矩形（Win11 自动系统圆角，Win10 直角），失去 transparent 时代的"漂浮圆角阴影"美学。
    // 这是 VSCode/Discord/Slack 的同款做法。
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: _initTb.color,                  // 按钮背景色（跟随主题，与 .titlebar 毛玻璃底色一致）
      symbolColor: _initTb.symbolColor,      // 按钮图标颜色（与 --titlebar-text 一致）
      height: 44                             // 按钮高度与 .titlebar 一致
    },
    backgroundColor: '#cbdbff',             // 启动时避免白屏闪烁（与标题栏通铺底色一致）
    autoHideMenuBar: true,                  // 隐藏菜单栏，Alt 才显示
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true
    }
  });

  // 🔴 「关闭后继续后台运行」：开启时拦截窗口关闭 → 隐藏到托盘
  win.on('close', (e) => {
    if (backgroundRun && !quitting) {
      e.preventDefault();
      win.hide();
      // 首次隐藏时通过渲染进程 Toast 提示（避免用户误以为应用闪退）
      if (!bgNoticeShown && win.webContents && !win.webContents.isDestroyed()) {
        bgNoticeShown = true;
        win.webContents.send('bg-notice', '已最小化到系统托盘，可从托盘恢复或退出');
      }
    }
  });

  // 限制窗口最大尺寸不超过屏幕工作区：拖拽边缘放大时不会超过屏幕/覆盖任务栏
  // 系统最大化自动到 workArea（排除任务栏），此处限制主要防止用户手动拖拽溢出
  // F11 全屏不受 setMaximumSize 限制（fullscreen 是独立行为）
  const applyMaxSize = () => {
    try {
      const { workArea } = screen.getPrimaryDisplay();
      win.setMaximumSize(workArea.width, workArea.height);
    } catch (_) { /* 多显示器异常时忽略 */ }
  };
  applyMaxSize();
  screen.on('display-metrics-changed', applyMaxSize);
  win.on('closed', () => screen.off('display-metrics-changed', applyMaxSize));

  // 系统原生最大化/还原事件：向渲染进程同步状态（切换 body.maximized 调整 padding/圆角）
  // 取代原手动 customMaximized 标志，现在完全由系统驱动
  win.on('maximize', () => {
    if (win.webContents && !win.webContents.isDestroyed()) win.webContents.send('window:maximize-state', true);
  });
  win.on('unmaximize', () => {
    if (win.webContents && !win.webContents.isDestroyed()) win.webContents.send('window:maximize-state', false);
  });
  // 全屏（F11）走"最大化"样式：去 padding/圆角/阴影，按钮贴角，四周无间隙
  win.on('enter-full-screen', () => {
    if (win.webContents && !win.webContents.isDestroyed()) win.webContents.send('window:maximize-state', true);
  });
  win.on('leave-full-screen', () => {
    if (win.webContents && !win.webContents.isDestroyed()) win.webContents.send('window:maximize-state', false);
  });

  mainWindow = win;
  win.loadFile('index.html');
}

// 窗口控制 IPC（最小/最大/关闭/查询最大化状态）
// 现使用系统原生最大化（titleBarStyle:'hidden' + titleBarOverlay），win.isMaximized/
// win.maximize/unmaximize 状态机可靠，不再需要手动 setBounds 管理。
ipcMain.handle('window:minimize', () => { if (mainWindow) mainWindow.minimize(); });
ipcMain.handle('window:maximize-toggle', () => {
  if (!mainWindow) return false;
  if (mainWindow.isMaximized()) {
    mainWindow.unmaximize();
    return false;
  }
  mainWindow.maximize();
  return true;
});
ipcMain.handle('window:close', () => { if (mainWindow) mainWindow.close(); });
ipcMain.handle('window:is-maximized', () => mainWindow ? mainWindow.isMaximized() : false);

// 渲染进程切换主题时同步系统标题栏按钮配色（light/dark）
ipcMain.handle('window:set-titlebar-theme', async (event, resolved) => {
  applyTitlebarTheme(resolved);
  return { success: true };
});

// 抖音窗口与后台自动化

// 抖音主窗口引用
let douyinWindow = null;

// 记录需要拦截外部协议唤起的 webContents ID，供 session permission handler 精确匹配
const blockedWcIds = new Set();

/**
 * 拦截非标准协议链接（如 bytedance://），阻止系统弹出"找不到应用"对话框
 * 抖音登录/滑动时会尝试唤起 PC 客户端（bytedance:// 协议），未装客户端时系统弹窗打扰用户
 * 主进程的 will-navigate 等事件对外部协议可能不触发（外部协议不走导航流程，直接交给系统），
 * 因此在渲染层注入 JS 直接拦截 <a> 点击 / window.open / location 赋值，在 Chromium 处理前阻止。
 * 参数为 WebContents（BrowserWindow 传 .webContents，webview 直接传其 webContents）。
 * @param {WebContents} contents
 */
function blockExternalProtocols(contents) {
  const wc = contents;
  blockedWcIds.add(wc.id);
  wc.on('destroyed', () => blockedWcIds.delete(wc.id));
  // 允许的标准协议白名单
  const allowed = ['http:', 'https:', 'file:', 'data:', 'about:', 'blob:', 'chrome-extension:'];
  const isExternal = (url) => {
    try {
      const u = new URL(url);
      return !allowed.includes(u.protocol);
    } catch (e) {
      return false;
    }
  };
  // 兜底：主进程事件拦截（部分场景外部协议可能走导航流程）
  wc.on('will-navigate', (e, url) => {
    if (isExternal(url)) { console.log('[拦截外部协议] will-navigate:', url); e.preventDefault(); }
  });
  wc.on('will-redirect', (e, url) => {
    if (isExternal(url)) { console.log('[拦截外部协议] will-redirect:', url); e.preventDefault(); }
  });
  wc.on('will-frame-navigate', (e, details) => {
    const url = (details && details.url) || '';
    if (isExternal(url)) { console.log('[拦截外部协议] will-frame-navigate:', url); e.preventDefault(); }
  });
  wc.setWindowOpenHandler((details) => {
    if (isExternal(details.url)) {
      console.log('[拦截外部协议] window.open:', details.url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });
  // 核心：session 级 permission handler 拦截 openExternal 权限。
  // 外部协议（bytedance:// 等）不走导航流程，Chromium 直接请求 openExternal 权限并弹
  // "是否打开此链接"确认框。在此静默拒绝（callback(false)），确认框不再出现。
  const ses = wc.session;
  ses.setPermissionRequestHandler((requestWc, permission, callback) => {
    if (permission === 'openExternal' && blockedWcIds.has(requestWc.id)) {
      return callback(false);
    }
    callback(true);
  });
  ses.setPermissionCheckHandler((requestWc, permission) => {
    if (permission === 'openExternal' && blockedWcIds.has(requestWc.id)) {
      return false;
    }
    return true;
  });
  // 渲染层拦截由 preload（block-external-protocol-preload.js）在页面脚本前注入，
  // 覆盖 <a> 点击 / window.open / location / 动态 iframe，此处主进程事件仅作兜底
}

/**
 * 打开抖音独立全屏窗口（浏览抖音网页版，支持手动刷视频/看直播/聊天）
 * 复用已有窗口，避免重复打开
 */
function createDouyinWindow() {
  if (douyinWindow && !douyinWindow.isDestroyed()) {
    douyinWindow.show();
    douyinWindow.focus();
    return;
  }
  const { width, height } = screen.getPrimaryDisplay().workAreaSize;
  douyinWindow = new BrowserWindow({
    width,
    height,
    title: '抖音',
    backgroundColor: '#000000',
    webPreferences: {
      preload: path.join(__dirname, 'block-external-protocol-preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  blockExternalProtocols(douyinWindow.webContents);
  douyinWindow.loadURL('https://www.douyin.com/');
  douyinWindow.on('closed', () => { douyinWindow = null; });
}

// 抖音 IPC 通信

// 打开抖音独立全屏窗口
ipcMain.handle('open-douyin', () => {
  createDouyinWindow();
  return { success: true };
});

// IPC 通信处理

/**
 * 启动本地软件
 * 通过 exec 执行 `start "" "路径"`：
 *   - start 让目标进程启动后立即返回，避免主进程阻塞等待软件关闭
 *   - 双引号包裹路径，正确处理 Windows 下路径含空格的情况
 */
ipcMain.handle('launch-app', async (event, exePath) => {
  // 参数校验：路径不能为空
  if (!exePath || typeof exePath !== 'string' || exePath.trim() === '') {
    return { success: false, message: '软件路径不能为空' };
  }

  const trimmedPath = exePath.trim();

  // 若路径看起来像一个真实文件路径（包含路径分隔符），预检文件是否存在，
  // 以便给出更友好的错误提示（内置软件如 notepad.exe 是命令名，不做此预检）
  const looksLikeFullPath = /[\\/]/.test(trimmedPath);
  if (looksLikeFullPath && !fs.existsSync(trimmedPath)) {
    return { success: false, message: `找不到文件：${trimmedPath}` };
  }

  // 用双引号包裹路径，避免路径含空格或特殊字符时被 shell 截断
  const command = `start "" "${trimmedPath}"`;

  return new Promise((resolve) => {
    // windowsHide: true 避免闪现黑色命令行窗口
    exec(command, { windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        // 解析错误信息，尽量给用户有意义的提示
        const reason = stderr || error.message || '未知错误';
        resolve({ success: false, message: `启动失败：${reason}` });
      } else {
        resolve({ success: true, message: '启动成功' });
      }
    });
  });
});

/**
 * 打开本地文件或文件夹
 * shell.openPath 会用系统默认程序打开目标：
 *   - 文件：交给「双击该文件」时对应的默认应用打开
 *   - 文件夹：交给系统文件资源管理器打开
 * 返回值为空字符串表示成功，否则返回错误描述
 */
ipcMain.handle('open-path', async (event, targetPath) => {
  if (!targetPath || typeof targetPath !== 'string' || targetPath.trim() === '') {
    return { success: false, message: '路径不能为空' };
  }
  const trimmedPath = targetPath.trim();
  // 打开前预检路径是否存在，给出友好提示
  if (!fs.existsSync(trimmedPath)) {
    return { success: false, message: `找不到路径：${trimmedPath}` };
  }
  try {
    const errorMessage = await shell.openPath(trimmedPath);
    if (errorMessage) {
      return { success: false, message: `打开失败：${errorMessage}` };
    }
    return { success: true, message: '打开成功' };
  } catch (err) {
    return { success: false, message: `打开失败：${err.message}` };
  }
});

/**
 * 弹出系统文件选择对话框，让用户选择文件或文件夹
 * 说明：Windows/Linux 上打开对话框不能同时既选文件又选目录，
 *       同时设置 openFile + openDirectory 会被系统退化为「目录选择器」，
 *       导致无法选择具体文件。因此这里根据 kind 参数二选一：
 *       - kind = 'folder' → 只允许选文件夹（openDirectory）
 *       - 其它情况        → 只允许选文件（openFile）
 * @param {string} kind 选择类型：'folder' 选文件夹，否则选文件
 */
ipcMain.handle('select-path', async (event, kind) => {
  const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
  const isFolder = kind === 'folder';
  const result = await dialog.showOpenDialog(win, {
    title: isFolder ? '选择文件夹' : '选择文件',
    properties: isFolder ? ['openDirectory'] : ['openFile']
  });
  // 用户取消选择
  if (result.canceled || result.filePaths.length === 0) {
    return { canceled: true };
  }
  return { canceled: false, path: result.filePaths[0] };
});

/**
 * 把本地图片文件读成 data URL（用于自定义快捷方式图标）
 * @param {string} filePath 图片文件路径
 * @returns {{success: boolean, dataUrl?: string, message?: string}}
 */
function readImageDataUrl(filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  const MIME = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.ico': 'image/x-icon', '.webp': 'image/webp',
    '.bmp': 'image/bmp', '.svg': 'image/svg+xml'
  };
  if (!MIME[ext]) {
    return { success: false, message: '仅支持图片文件（png/jpg/gif/ico/webp/bmp/svg）' };
  }
  try {
    const buf = fs.readFileSync(filePath);
    if (buf.length > 2 * 1024 * 1024) {
      return { success: false, message: '图片过大（限 2MB）' };
    }
    return { success: true, dataUrl: `data:${MIME[ext]};base64,${buf.toString('base64')}` };
  } catch (err) {
    return { success: false, message: '读取图片失败：' + err.message };
  }
}

/**
 * 选择本地图片或从可执行文件提取图标，作为快捷方式图标
 * - 图片文件（png/jpg/ico 等）：读取并转 data URL
 * - 可执行文件（.exe/.dll/.lnk）：用 app.getFileIcon 提取其图标转 data URL
 *   （.lnk 先解析目标路径/自定义图标路径，类似 Windows 更改快捷方式图标）
 * @returns {Promise<{canceled: boolean, path?: string, success?: boolean, dataUrl?: string, message?: string}>}
 */
ipcMain.handle('select-image', async (event, hintPath) => {
  const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
  // 根据传入的快捷方式路径定位到其所在目录（文件对话框直接打开 .exe 所在位置）
  let defaultPath;
  if (hintPath && typeof hintPath === 'string') {
    try {
      const p = path.resolve(hintPath);
      if (fs.existsSync(p)) {
        defaultPath = fs.statSync(p).isDirectory() ? p : path.dirname(p);
      } else if (fs.existsSync(path.dirname(p))) {
        defaultPath = path.dirname(p);
      }
    } catch (e) { /* 忽略，回退系统默认位置 */ }
  }
  const result = await dialog.showOpenDialog(win, {
    title: '选择图标',
    defaultPath,
    properties: ['openFile'],
    filters: [
      { name: '图片文件', extensions: ['png', 'jpg', 'jpeg', 'gif', 'ico', 'webp', 'bmp', 'svg'] },
      { name: '可执行文件（提取图标）', extensions: ['exe', 'dll', 'lnk'] },
      { name: '所有文件', extensions: ['*'] }
    ]
  });
  if (result.canceled || result.filePaths.length === 0) {
    return { canceled: true };
  }
  const filePath = result.filePaths[0];
  const ext = path.extname(filePath).toLowerCase();
  // 从可执行文件 / .lnk 提取图标（类似 Windows 更改图标）
  if (ext === '.exe' || ext === '.dll' || ext === '.lnk') {
    try {
      let iconSource = filePath;
      // .lnk：优先用其自定义图标路径，否则解析目标路径
      if (ext === '.lnk') {
        const shortcut = shell.readShortcutLink(filePath);
        iconSource = (shortcut.icon && fs.existsSync(shortcut.icon)) ? shortcut.icon : shortcut.target;
      }
      if (!iconSource || !fs.existsSync(iconSource)) {
        return { canceled: false, path: filePath, success: false, message: '未找到可提取图标的文件' };
      }
      const img = await app.getFileIcon(iconSource, { size: 'large' });
      if (img && !img.isEmpty()) {
        return { canceled: false, path: filePath, success: true, dataUrl: img.toDataURL() };
      }
      return { canceled: false, path: filePath, success: false, message: '未能从该文件提取到图标' };
    } catch (e) {
      return { canceled: false, path: filePath, success: false, message: '提取图标失败：' + e.message };
    }
  }
  // 普通图片文件：读取为 data URL
  const read = readImageDataUrl(filePath);
  return { canceled: false, path: filePath, ...read };
});

/**
 * 读取文件关联图标（用于首页快捷方式）
 * 说明：利用系统 shell 关联，Windows 下对 .exe 会提取其内嵌图标，
 *       实现「类似 Windows 更改快捷方式图标」的默认图标效果。
 *       对于纯命令名（如 notepad.exe），先用 where 解析为完整路径再读取。
 *       返回 PNG 的 data URL；读取失败或文件不存在时返回空字符串。
 * @param {string} filePath 文件完整路径（如 C:\App\app.exe）或命令名
 */
ipcMain.handle('get-file-icon', async (event, filePath) => {
  if (!filePath || typeof filePath !== 'string' || filePath.trim() === '') {
    return '';
  }
  let p = filePath.trim();
  // 纯命令名（不含路径分隔符）：用 where 解析完整路径，提高图标读取成功率
  if (!/[\\/]/.test(p)) {
    p = await resolveCommandPath(p);
  }
  // .lnk 快捷方式：解析目标路径，获取目标 .exe 的图标（而非 .lnk 默认图标）
  if (/\.lnk$/i.test(p)) {
    try {
      const shortcut = shell.readShortcutLink(p);
      const iconSource = (shortcut.icon && fs.existsSync(shortcut.icon)) ? shortcut.icon : shortcut.target;
      if (iconSource && fs.existsSync(iconSource)) {
        const img = await app.getFileIcon(iconSource, { size: 'large' });
        if (img && !img.isEmpty()) return img.toDataURL();
      }
    } catch (e) {
      // 解析失败：回退到直接用 .lnk 路径
    }
  }
  try {
    const img = await app.getFileIcon(p, { size: 'large' });
    return img && !img.isEmpty() ? img.toDataURL() : '';
  } catch (err) {
    return '';
  }
});

/**
 * 用 where 把命令名解析为完整路径（找不到则返回原值）
 * @param {string} cmd 命令名
 * @returns {Promise<string>}
 */
function resolveCommandPath(cmd) {
  return new Promise((resolve) => {
    exec(`where "${cmd}"`, { windowsHide: true }, (error, stdout) => {
      if (error || !stdout) return resolve(cmd);
      const first = stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      resolve(first || cmd);
    });
  });
}

// ======================== 扫描系统已安装软件 ========================
// 纯 Node.js 扫描开始菜单 .lnk + reg.exe 读注册表，不依赖 PowerShell
// （部分系统 PowerShell 被安全策略阻止，改用 Node fs + reg.exe 系统自带命令）

/**
 * 扫描开始菜单 .lnk 快捷方式（纯 Node.js fs 递归扫描，无外部依赖）
 * .lnk 文件名作为软件名，.lnk 完整路径作为启动路径
 * （start "" "xxx.lnk" 可正常启动目标程序，无需解析 TargetPath）
 * @returns {Array<{name: string, path: string}>}
 */
function scanStartMenuShortcuts() {
  const dirs = [
    path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    path.join(process.env.AppData || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs')
  ];
  const results = [];
  const scanDir = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        scanDir(fullPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.lnk')) {
        const name = entry.name.slice(0, -4);
        results.push({ name, path: fullPath });
      }
    }
  };
  dirs.forEach(scanDir);
  return results;
}

/**
 * 扫描卸载注册表项（用 reg.exe 系统自带命令，非 PowerShell）
 * 从 DisplayIcon 解析出 .exe 路径作为补充
 * 读取 HKLM / HKLM WOW6432Node / HKCU 三个 Uninstall 根项
 * @returns {Promise<Array<{name: string, path: string}>>}
 */
async function scanUninstallRegistry() {
  const keys = [
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
  ];
  const results = [];
  for (const key of keys) {
    const out = await new Promise((resolve) => {
      exec('reg query "' + key + '" /s', { windowsHide: true, maxBuffer: 10 * 1024 * 1024, encoding: 'buffer' }, (error, stdout) => {
        if (error || !Buffer.isBuffer(stdout)) return resolve('');
        try {
          resolve(new TextDecoder('gbk').decode(stdout));
        } catch (e) {
          resolve(stdout.toString('utf8'));
        }
      });
    });
    if (!out) continue;
    const lines = out.split(/\r?\n/);
    let name = '';
    let icon = '';
    const flush = () => {
      if (name && icon) {
        const iconPath = icon.split(',')[0].replace(/^"|"$/g, '').trim();
        if (iconPath && /\.exe$/i.test(iconPath)) {
          results.push({ name, path: iconPath });
        }
      }
      name = '';
      icon = '';
    };
    for (const line of lines) {
      if (/^HKEY_/i.test(line)) {
        flush();
      } else if (line.trim()) {
        const m = line.match(/^\s+(\S+)\s+REG_\S+\s+(.*)$/);
        if (m) {
          if (m[1] === 'DisplayName') name = m[2].trim();
          else if (m[1] === 'DisplayIcon') icon = m[2].trim();
        }
      }
    }
    flush();
  }
  return results;
}

// 过滤规则：排除卸载/帮助等无用项，排除系统目录下的程序
const SCAN_EXCLUDE_NAMES = /卸载|uninstall|remove|setup|help|readme|documentation|更新|update|installer/i;
const SCAN_EXCLUDE_PATHS = /^[cC]:\\Windows\\(System32|SysWOW64)\\/i;

/**
 * 过滤并合并去重扫描结果
 * 规则：只保留 .exe（不收 .lnk，图标识别不可靠）；排除名称含卸载/帮助等；排除 System32 下；按路径去重；按名称排序
 * @param {Array} startMenuApps 开始菜单扫描结果
 * @param {Array} registryApps 注册表扫描结果
 * @returns {Array<{name: string, path: string}>}
 */
function mergeAndDedupScanResults(startMenuApps, registryApps) {
  const seen = new Set();
  const result = [];
  const add = (item) => {
    if (!item || !item.name || !item.path) return;
    const name = String(item.name).trim();
    const p = String(item.path).trim();
    if (!name || !p) return;
    if (!/\.exe$/i.test(p)) return;
    if (SCAN_EXCLUDE_NAMES.test(name)) return;
    if (SCAN_EXCLUDE_PATHS.test(p)) return;
    const key = p.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    result.push({ name, path: p });
  };
  startMenuApps.forEach(add);
  registryApps.forEach(add);
  return result.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
}

/**
 * 扫描系统已安装软件（开始菜单 + 卸载注册表，合并去重）
 * IPC 通道：scan-installed-apps
 * @returns {Promise<{success: boolean, apps: Array<{name: string, path: string}>, message?: string}>}
 */
ipcMain.handle('scan-installed-apps', async () => {
  try {
    // 仅扫描卸载注册表的 .exe 路径，不扫开始菜单 .lnk（.lnk 图标识别不可靠）
    const registryApps = await scanUninstallRegistry();
    const merged = mergeAndDedupScanResults([], registryApps);
    return { success: true, apps: merged };
  } catch (err) {
    return { success: false, message: err.message || '扫描失败', apps: [] };
  }
});

/**
 * 读取某个数据文件的内容
 */
ipcMain.handle('data:read', async (event, filename) => {
  return readData(filename);
});

/**
 * 打开外部网页链接（交给系统默认浏览器）
 * 说明：自动补齐 http/https 前缀；用于首页「网页快捷方式」。
 * @param {string} url 目标网址
 */
ipcMain.handle('open-url', async (event, url) => {
  if (!url || typeof url !== 'string' || url.trim() === '') {
    return { success: false, message: '链接不能为空' };
  }
  let target = url.trim();
  if (!/^https?:\/\//i.test(target)) {
    target = 'https://' + target;
  }
  try {
    await shell.openExternal(target);
    return { success: true, message: '已打开链接' };
  } catch (err) {
    return { success: false, message: `打开失败：${err.message}` };
  }
});

// 抖音外壳截图保存：接收 data URL，解码为 PNG 写入 data/screenshots/，并打开所在文件夹
ipcMain.handle('douyin:save-screenshot', async (event, dataUrl) => {
  try {
    if (!dataUrl || typeof dataUrl !== 'string') {
      return { success: false, message: '截图数据为空' };
    }
    const m = /^data:image\/png;base64,(.*)$/.exec(dataUrl);
    if (!m) return { success: false, message: '截图格式无效' };
    const buf = Buffer.from(m[1], 'base64');
    const shotDir = path.join(DATA_DIR, 'screenshots');
    if (!fs.existsSync(shotDir)) fs.mkdirSync(shotDir, { recursive: true });
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const filename = `douyin-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.png`;
    const filePath = path.join(shotDir, filename);
    fs.writeFileSync(filePath, buf);
    // 在文件管理器中定位并选中该文件，方便用户查看
    shell.showItemInFolder(filePath);
    return { success: true, filename: filename };
  } catch (err) {
    return { success: false, message: `保存失败：${err.message}` };
  }
});

// 检测系统 Edge / Chrome 可执行文件路径（结果缓存，避免每次点击重复磁盘检测）
const _browserExeCache = {};
function findBrowserExe(name) {
  if (name in _browserExeCache) return _browserExeCache[name];
  const os = require('os');
  const candidates = name === 'edge' ? [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
  ] : [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    path.join(os.homedir(), 'AppData/Local/Google/Chrome/Application/chrome.exe')
  ];
  let found = null;
  for (const p of candidates) {
    try { if (fs.existsSync(p)) { found = p; break; } } catch (e) {}
  }
  _browserExeCache[name] = found;
  return found;
}

// 浏览器启动器：用系统 Edge / Chrome / 默认浏览器打开指定 URL
ipcMain.handle('browser:open-in', async (event, { browser, url }) => {
  try {
    if (!url || typeof url !== 'string') return { success: false, message: '网址为空' };
    let exe = null, name = '默认浏览器';
    if (browser === 'edge') {
      exe = findBrowserExe('edge');
      name = 'Edge';
    } else if (browser === 'chrome') {
      exe = findBrowserExe('chrome');
      name = 'Chrome';
    }
    if (exe) {
      // detached + unref：让浏览器独立于本进程运行，本应用退出不影响它
      const child = require('child_process').spawn(exe, [url], { detached: true, stdio: 'ignore' });
      child.on('error', (e) => console.error('[browser:open-in] spawn 失败:', exe, e.message));
      child.unref();
      return { success: true, name };
    }
    // 未指定浏览器或未找到 Edge/Chrome，回退系统默认浏览器
    await shell.openExternal(url);
    return { success: true, name: '默认浏览器' };
  } catch (err) {
    return { success: false, message: err.message };
  }
});

/**
 * 获取网页快捷方式的默认图标（网站 Favicon）
 * 说明：渲染进程的 CSP 限制 img-src 只能加载本地 / data:，因此由主进程
 *       通过 net 模块下载 favicon 并转成 data URL 返回，规避跨域与 CSP 问题。
 * @param {string} url 用户填写的网址
 * @returns {Promise<string>} favicon 的 data URL；失败返回空字符串
 */
ipcMain.handle('get-web-favicon', async (event, url) => {
  if (!url || typeof url !== 'string' || url.trim() === '') {
    return '';
  }
  return fetchFaviconDataUrl(url.trim());
});

/**
 * 下载网站 Favicon 并转为 data URL
 * 策略：请求站点根目录 /favicon.ico；如需更高命中率，可追加 Google favicon
 *       服务作为候选（国内环境可能不可达，默认关闭）。
 * @param {string} rawUrl 用户填写的网址
 * @returns {Promise<string>} favicon 的 data URL；失败返回空字符串
 */
function fetchFaviconDataUrl(rawUrl) {
  return new Promise((resolve) => {
    // 归一化 URL 提取主机名
    let host;
    try {
      const input = /^https?:\/\//i.test(rawUrl) ? rawUrl : 'https://' + rawUrl;
      host = new URL(input).hostname;
    } catch (e) {
      return resolve('');
    }

    const candidates = [
      `https://${host}/favicon.ico`
      // 备用候选（按需取消注释启用）：
      // `https://www.google.com/s2/favicons?domain=${host}&sz=64`
    ];

    let idx = 0;
    const tryNext = () => {
      if (idx >= candidates.length) return resolve('');
      request(candidates[idx++]);
    };

    const request = (targetUrl) => {
      let req;
      try {
        // redirect: 'follow' 自动跟随 301/302 重定向（如 favicon.ico → .png）
        req = net.request({ url: targetUrl, redirect: 'follow' });
      } catch (e) {
        return tryNext();
      }

      // 8 秒超时兜底，避免网络无响应时 Promise 永久挂起
      const timer = setTimeout(() => {
        try { req.abort(); } catch (e) { /* 忽略 */ }
      }, 8000);

      req.on('response', (res) => {
        const contentType = (res.headers['content-type'] || '').toLowerCase();

        // 非 200 或明确为 HTML（如 404 错误页）时，尝试下一个候选
        if (res.statusCode !== 200 || (contentType && contentType.includes('text/html'))) {
          res.on('data', () => {});
          res.on('end', () => { clearTimeout(timer); tryNext(); });
          return;
        }

        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > 1024 * 1024) {
            req.abort();            // 超过 1MB 视为异常
          } else {
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          clearTimeout(timer);
          if (size === 0 || size > 1024 * 1024) return tryNext();
          const buf = Buffer.concat(chunks);
          const mime = (contentType && contentType.split(';')[0].trim()) || 'image/x-icon';
          resolve(`data:${mime};base64,${buf.toString('base64')}`);
        });
      });
      req.on('error', () => { clearTimeout(timer); tryNext(); });
      req.end();
    };

    tryNext();
  });
}

/**
 * 写入某个数据文件
 */
ipcMain.handle('data:write', async (event, filename, data) => {
  try {
    writeData(filename, data);
    return { success: true };
  } catch (err) {
    return { success: false, message: `保存失败：${err.message}` };
  }
});

// 设置 —— 开机自启动
// 说明：通过系统注册表（Windows 的 Run 键 / macOS 的 LoginItem）实现，
//       状态由操作系统保存，无需写入 data/settings.json

/**
 * 读取开机自启动状态
 * @returns {Promise<boolean>} true 表示已开启
 */
ipcMain.handle('settings:get-autostart', async () => {
  return app.getLoginItemSettings().openAtLogin;
});

/**
 * 设置开机自启动
 * 说明：portable 版运行时 process.execPath 指向临时解压目录，
 *       electron-builder 的 portable 会注入 PORTABLE_EXECUTABLE_FILE
 *       指向真实 exe 路径，优先使用它注册自启动。
 * @param {boolean} enabled true 开启 / false 关闭
 * @returns {Promise<boolean>} 设置后的实际状态
 */
ipcMain.handle('settings:set-autostart', async (event, enabled) => {
  const exePath = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
  app.setLoginItemSettings({
    openAtLogin: !!enabled,
    path: exePath,
    args: []
  });
  return app.getLoginItemSettings().openAtLogin;
});

/**
 * 读取「关闭后继续后台运行」状态
 * @returns {Promise<boolean>} true 表示已开启
 */
ipcMain.handle('settings:get-background', async () => {
  return backgroundRun;
});

/**
 * 设置「关闭后继续后台运行」
 * 说明：持久化到 data/bg-run.json 独立文件（主进程持有），
 *       避免与渲染进程 Store 保存的 settings.json 相互覆盖字段。
 * @param {boolean} enabled true 开启 / false 关闭
 * @returns {Promise<{success: boolean, value?: boolean, message?: string}>}
 */
ipcMain.handle('settings:set-background', async (event, enabled) => {
  backgroundRun = !!enabled;
  try {
    writeData('bg-run.json', { enabled: backgroundRun });
    return { success: true, value: backgroundRun };
  } catch (err) {
    return { success: false, message: err.message, value: backgroundRun };
  }
});

// 一键签到 IPC

/**
 * 显示/隐藏签到专用 BrowserWindow（供用户手动登录一次，cookie 持久化）
 */
ipcMain.handle('sign:toggle-window', async (event, { taskId, url }) => {
  if (!taskId || !url) return { success: false, message: '缺少 taskId 或 url' };

  let win = SIGN_WINDOWS.get(taskId)?.win;

  if (!win) {
    // 新建窗口并加载 URL
    win = getOrCreateSignWindow(taskId, url);
    win.show();
    return { success: true, visible: true, message: '已打开签到窗口，请完成登录' };
  }

  // 窗口已存在，切换显示/隐藏
  if (win.isVisible()) {
    win.hide();
    return { success: true, visible: false, message: '已隐藏签到窗口' };
  } else {
    win.show();
    win.focus();
    return { success: true, visible: true, message: '已显示签到窗口' };
  }
});

/**
 * 执行签到自动化脚本（executeJavaScript 注入）
 *
 * 注入的脚本做三件事：
 *   1. 尝试用多种策略找到「签到按钮」（选择器 + 文本匹配）
 *   2. 模拟真实点击（dispatchEvent + click）
 *   3. 等待成功反馈（监听 DOM 变化 + 文本匹配 + 超时兜底）
 */
ipcMain.handle('sign:execute', async (event, { taskId, url, buttonSelector, successText }) => {
  try {
    if (!taskId) return { success: false, message: '缺少 taskId' };

    const entry = SIGN_WINDOWS.get(taskId);
    let win = entry?.win;

    // 如果窗口不存在，先创建并等页面加载
    if (!win) {
      if (!url) return { success: false, message: '窗口未打开且缺少 url' };
      win = getOrCreateSignWindow(taskId, url);
      await new Promise((resolve) => {
        const handler = () => { win.webContents.removeListener('did-finish-load', handler); resolve(); };
        win.webContents.on('did-finish-load', handler);
        // 5 秒兜底
        setTimeout(resolve, 5000);
      });
    }

    const wc = win.webContents;

    // 注入的自动化脚本（在页面内执行）
    const injectedScript = `(async () => {
      const result = { clicked: false, success: false, detail: '', error: '' };

      // ---- 步骤 1: 尝试找到签到按钮 ----
      const candidates = [];

      // 策略 A：自定义 selector（用户配置的）
      ${buttonSelector ? `
      try {
        const el = document.querySelector(${JSON.stringify(buttonSelector)});
        if (el) candidates.push({ el, score: 100, reason: '自定义 selector' });
      } catch(e) {}
      ` : ''}

      // 策略 B：常见 class / id
      const commonSelectors = [
        '.sign-btn', '.signin-btn', '.sign-in-btn', '.checkin-btn', '.check-in-btn',
        '.signBtn', '.checkInBtn', '.daily-sign', '.dailyCheckIn', '.daily-checkin',
        '#sign', '#signin', '#checkin', '#dailySign', '#dailyCheckIn',
        'button[class*="sign"]', 'button[class*="check"]', 'button[class*="签到"]',
        'a[class*="sign"]', 'a[class*="check"]', 'a[class*="签到"]'
      ];
      for (const sel of commonSelectors) {
        try {
          document.querySelectorAll(sel).forEach(el => {
            if (!candidates.find(c => c.el === el)) {
              candidates.push({ el, score: 70, reason: sel });
            }
          });
        } catch(e) {}
      }

      // 策略 C：文本内容匹配（中文 + 英文）
      const textKeywords = ['签到', '打卡', 'sign', 'Sign In', 'sign in', 'Check in', 'check-in', 'daily'];
      document.querySelectorAll('button, a, div[role="button"], span[role="button"]').forEach(el => {
        const text = (el.innerText || el.textContent || '').trim().toLowerCase();
        if (textKeywords.some(kw => text.includes(kw.toLowerCase()))) {
          // 过滤掉导航栏、页脚的小按钮
          if (el.offsetParent !== null && el.offsetWidth > 30 && el.offsetHeight > 20) {
            candidates.push({ el, score: 85, reason: '文本匹配: ' + (el.innerText || el.textContent).trim().substring(0, 20) });
          }
        }
      });

      // 去重并选择最优候选
      const unique = candidates.filter((c, i, arr) => arr.findIndex(x => x.el === c.el) === i);
      if (unique.length === 0) {
        result.error = '未找到签到按钮，请检查选择器或手动登录';
        return result;
      }
      unique.sort((a, b) => b.score - a.score);
      const target = unique[0].el;

      // 如果是按钮/链接已禁用或已签到，跳过
      const disabled = target.disabled || target.hasAttribute('aria-disabled');
      const alreadySigned = /已签到|今日已签|signed|checked/i.test((target.innerText || target.textContent || ''));
      if (disabled || alreadySigned) {
        result.detail = '按钮已禁用或今日已签到：' + (target.innerText || target.textContent || '');
        result.success = true;
        result.clicked = false;
        return result;
      }

      // ---- 步骤 2: 模拟点击（双重保险） ----
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      await new Promise(r => setTimeout(r, 200));

      try {
        // 方式 1: 原生 click()
        target.click();
      } catch(e) {}
      try {
        // 方式 2: dispatchEvent（React/Vue 组件经常用这个）
        const evt = new MouseEvent('click', { bubbles: true, cancelable: true, view: window });
        target.dispatchEvent(evt);
      } catch(e) {}
      result.clicked = true;

      // ---- 步骤 3: 等待成功反馈（最多 8 秒） ----
      const successTexts = [
        ${successText ? JSON.stringify(successText) : ''},
        '签到成功', '签到完成', '今日已签到', '已签到', '打卡成功',
        '签到成功!', 'sign in success', 'check-in successful', 'checked in'
      ].filter(Boolean);

      const checkSuccess = () => {
        const pageText = document.body.innerText.toLowerCase();
        for (const t of successTexts) {
          if (pageText.includes(t.toLowerCase())) return t;
        }
        return null;
      };

      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 200));
        const hit = checkSuccess();
        if (hit) {
          result.success = true;
          result.detail = '成功匹配：' + hit;
          return result;
        }
      }

      // 超时但没出错，也算可能成功（有些站点无明确提示）
      result.detail = '已点击按钮，但未检测到明确的成功提示（超时）';
      result.success = false;
      return result;
    })();`;

    const pageReady = await wc.executeJavaScript(
      `document.readyState === 'complete' || document.readyState === 'interactive'`
    );
    if (!pageReady) {
      return { success: false, message: '页面尚未加载完成' };
    }

    const execResult = await wc.executeJavaScript(injectedScript);

    return {
      success: execResult.success,
      clicked: execResult.clicked,
      message: execResult.error || execResult.detail || '签到完成',
      raw: execResult
    };
  } catch (err) {
    return { success: false, message: '执行异常：' + err.message };
  }
});

/**
 * 获取当前签到窗口的 cookie 状态（用于判断是否已登录）
 */
ipcMain.handle('sign:get-cookies', async (event, { taskId }) => {
  const entry = SIGN_WINDOWS.get(taskId);
  if (!entry) return { success: false, message: '签到窗口未打开' };

  try {
    const cookies = await getSignSession().cookies.get({});
    return {
      success: true,
      count: cookies.length,
      domains: [...new Set(cookies.map(c => c.domain))]
    };
  } catch (err) {
    return { success: false, message: '获取 cookie 失败：' + err.message };
  }
});

/**
 * 新增 / 编辑 / 删除签到任务（持久化到 sign-tasks.json）
 */
ipcMain.handle('sign:save-tasks', async (event, tasks) => {
  try {
    writeData('sign-tasks.json', tasks);
    return { success: true };
  } catch (err) {
    return { success: false, message: err.message };
  }
});

ipcMain.handle('sign:load-tasks', async () => {
  return readData('sign-tasks.json');
});

/**
 * 用户删除签到任务：从 sign-tasks.json 移除，并把任务 id 记入 sign-removed.json
 * 说明：自动预置（Hyperdown / WorkBuddy）每次启动都会检查有无对应任务，
 *       若不留删除名单，用户删掉的预置任务下次启动又会被自动加回来。
 * @param {string} id 任务 id
 * @returns {Promise<{success: boolean, message?: string}>}
 */
ipcMain.handle('sign:remove-task', async (event, id) => {
  try {
    const tasks = readData('sign-tasks.json');
    const list = Array.isArray(tasks) ? tasks : [];
    writeData('sign-tasks.json', list.filter((t) => t && t.id !== id));
    if (id) {
      const removed = readData('sign-removed.json');
      const arr = Array.isArray(removed) ? removed : [];
      if (!arr.includes(id)) {
        arr.push(id);
        writeData('sign-removed.json', arr);
      }
    }
    return { success: true };
  } catch (err) {
    return { success: false, message: err.message };
  }
});

// 网页签到（HTTP 接口请求：Cookie + 直接请求签到接口）
// 用 Node 原生 http/https，不依赖浏览器，规避渲染进程跨域限制。

/**
 * 通用 HTTP 请求（GET / POST，返回结构化结果）
 * @param {{ url: string, method?: string, headers?: object, body?: string, timeout?: number }} params
 * @returns {Promise<{statusCode?: number, body?: string, error?: string}>}
 */
function signHttpRequest({ url, method, headers, body, timeout }) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (e) {
      resolve({ error: '无效的 URL：' + e.message });
      return;
    }
    const lib = parsed.protocol === 'https:' ? https : http;
    const methodUpper = (method || 'GET').toUpperCase();
    const reqHeaders = headers || {};

    const req = lib.request(parsed, {
      method: methodUpper,
      headers: reqHeaders,
      timeout: timeout || 15000
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: data }));
    });

    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', (err) => resolve({ error: err.message }));

    if (body && methodUpper !== 'GET') req.write(body);
    req.end();
  });
}

/**
 * 执行一次 HTTP 接口签到（请求体按内容自动判定 Content-Type）
 */
ipcMain.handle('sign:execute-http', async (event, params) => {
  try {
    const { url, method, cookie, extraHeaders, body } = params || {};
    if (!url) return { ok: false, error: '缺少接口 URL' };

    const headers = {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'accept': '*/*',
      'accept-language': 'zh-CN,zh;q=0.9'
    };
    if (cookie) headers['cookie'] = cookie;

    // 请求体：以 { 开头视为 JSON，否则视为表单
    if (body) {
      if (String(body).trim().startsWith('{')) {
        headers['content-type'] = 'application/json; charset=UTF-8';
      } else {
        headers['content-type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
      }
    }

    // 额外请求头（每行 "Key: Value"，可覆盖默认头如 user-agent）
    if (extraHeaders) {
      String(extraHeaders).split(/\r?\n/).forEach((line) => {
        const idx = line.indexOf(':');
        if (idx > 0) {
          const k = line.slice(0, idx).trim();
          const v = line.slice(idx + 1).trim();
          if (k) headers[k.toLowerCase()] = v;
        }
      });
    }

    const res = await signHttpRequest({ url, method, headers, body });
    if (res.error) return { ok: false, error: res.error };
    return { ok: true, statusCode: res.statusCode, body: res.body };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// WorkBuddy 进程名候选：5.x 新版主进程改名为 WorkBuddy-app.exe，旧版仍为 WorkBuddy.exe
// （任务里 procName 仍是 "WorkBuddy"，具体进程名由这里兼容解析）
const WB_PROC_CANDIDATES = ['WorkBuddy-app', 'WorkBuddy'];
function _wbProcNames(procName) {
  // 已知默认名（WorkBuddy）时优先扫新版 WorkBuddy-app；用户自定义了别的进程名则优先按用户填的
  const list = [];
  const isDefault = !procName || WB_PROC_CANDIDATES.some((n) => n.toLowerCase() === String(procName).toLowerCase());
  if (!isDefault) list.push(procName);
  for (const n of WB_PROC_CANDIDATES) {
    if (!list.some((x) => x.toLowerCase() === n.toLowerCase())) list.push(n);
  }
  return list;
}

/**
 * 从 WorkBuddy 进程内存提取 accessToken（JWT）
 * 兼容新旧进程名：依次扫描 WorkBuddy-app / WorkBuddy，优先取到就返回
 * @param {string} procName 进程名（逻辑名，默认 WorkBuddy）
 * @returns {Promise<string|null>}
 */
async function _wbExtractToken(procName) {
  const { execFile } = require('child_process');
  const scannerPath = path.join(__dirname, 'data', 'tools', 'MemoryScan.exe');
  const run = (name) => new Promise((resolve) => {
    execFile(scannerPath, [name], {
      windowsHide: true,
      timeout: 120000,
      maxBuffer: 10 * 1024 * 1024
    }, (err, stdout) => {
      if (err) { resolve(null); return; }
      const t = String(stdout).trim();
      resolve(t.startsWith('eyJ') ? t : null);
    });
  });
  for (const name of _wbProcNames(procName)) {
    const token = await run(name);
    if (token) return token;
  }
  return null;
}

// WorkBuddy token 缓存层（P0-1）
// 避免每次签到都全量扫描进程内存（MemoryScan.exe timeout 120s）
// 内存缓存 + 磁盘持久化 data/wb-token.json，按 JWT exp 自动过期
// 仅在缓存未命中 / 过期 / 401 失效时才回退到 _wbExtractToken
const WB_TOKEN_CACHE_FILE = path.join(DATA_DIR, 'wb-token.json');
let _wbTokenCache = null; // { token, exp, procName, ts }

function _wbLoadTokenCache() {
  if (_wbTokenCache) return _wbTokenCache;
  try {
    _wbTokenCache = JSON.parse(fs.readFileSync(WB_TOKEN_CACHE_FILE, 'utf8'));
  } catch (e) {
    _wbTokenCache = null;
  }
  return _wbTokenCache;
}

function _wbSaveTokenCache(token, exp, procName) {
  _wbTokenCache = { token, exp, procName, ts: Date.now() };
  try {
    fs.writeFileSync(WB_TOKEN_CACHE_FILE, JSON.stringify(_wbTokenCache), 'utf8');
  } catch (e) {}
}

// 解析 JWT exp（秒级 → 毫秒）；失败返回 0
function _wbJwtExp(token) {
  try {
    const parts = token.split('.');
    if (parts.length < 2) return 0;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
    return payload.exp ? payload.exp * 1000 : 0;
  } catch (e) {
    return 0;
  }
}

// 带缓存的 token 提取：命中未过期缓存直接返回；否则扫内存并写回缓存
// 安全余量 5min：距 exp 不足 5min 视为过期，避免签到中途失效
async function _wbGetToken(procName) {
  const cache = _wbLoadTokenCache();
  const now = Date.now();
  if (cache && cache.token && cache.exp && (cache.exp - now) > 5 * 60 * 1000) {
    return cache.token;
  }
  const token = await _wbExtractToken(procName);
  if (token) {
    const exp = _wbJwtExp(token);
    if (exp > now) _wbSaveTokenCache(token, exp, procName);
  }
  return token;
}

// token 失效时清缓存（401 / 状态查询失败时调用）
function _wbInvalidateToken() {
  _wbTokenCache = null;
  try { fs.unlinkSync(WB_TOKEN_CACHE_FILE); } catch (e) {}
}

/**
 * WorkBuddy 未运行时最小化启动并等待就绪（token 写入内存）
 * MemoryScan 需读取运行中进程的内存，进程不在则扫不到 token
 * @param {string} procName 进程名
 * @param {string} exePath 可选 exe 路径；未提供则自动定位
 * @returns {Promise<{success: boolean, alreadyRunning?: boolean, launched?: boolean, message?: string}>}
 */
async function _wbEnsureRunning(procName, exePath) {
  const name = procName || 'WorkBuddy';
  const names = _wbProcNames(name);
  // 已运行（新版 WorkBuddy-app.exe 或旧版 WorkBuddy.exe 任一）即不再启动，避免重复拉起导致窗口弹出
  for (const n of names) {
    if (await isProcessRunning(n + '.exe')) return { success: true, alreadyRunning: true };
  }
  // 定位 exePath：优先传入路径 → resolveExePath 自动定位 → 候选路径兜底
  let target = (exePath && fs.existsSync(exePath)) ? exePath : resolveExePath(name, '');
  if (!target) {
    const candidates = [
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddy', 'WorkBuddy.exe'),
      'C:\\Program Files\\WorkBuddy\\WorkBuddy.exe',
      'C:\\Program Files (x86)\\WorkBuddy\\WorkBuddy.exe',
      'D:\\Program Files\\WorkBuddy\\WorkBuddy.exe'
    ];
    // 新版按 versions\<版本>\WorkBuddy-app.exe 存放：取版本号最大的一个
    try {
      const verRoot = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddy', 'versions');
      if (fs.existsSync(verRoot)) {
        const vers = fs.readdirSync(verRoot)
          .filter((d) => /^\d+(\.\d+)*$/.test(d))
          .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        for (const v of vers) {
          const appExe = path.join(verRoot, v, 'WorkBuddy-app.exe');
          if (fs.existsSync(appExe)) { candidates.unshift(appExe); break; }
        }
      }
    } catch (e) {}
    for (const p of candidates) { if (p && fs.existsSync(p)) { target = p; break; } }
  }
  if (!target) return { success: false, message: '未找到 WorkBuddy 安装路径' };
  // 最小化启动（不弹窗打扰，签到全程后台完成）
  const launchRes = await launchExe(target, [], { minimized: true });
  if (!launchRes.success) return { success: false, message: '启动失败：' + launchRes.message };
  // 等待进程出现（最多 20s，兼容新旧进程名）
  let running = false;
  for (let i = 0; i < 20 && !running; i++) {
    await new Promise(r => setTimeout(r, 1000));
    for (const n of names) {
      if (await isProcessRunning(n + '.exe')) { running = true; break; }
    }
  }
  if (!running) return { success: false, message: '启动超时，进程未出现' };
  // 等待 Electron 加载完成、accessToken 写入内存
  await new Promise(r => setTimeout(r, 8000));
  return { success: true, launched: true };
}

/**
 * 查询 WorkBuddy 签到状态（严格判定，杜绝 truthy 误判）
 * @param {string} token JWT
 * @returns {Promise<{ok: boolean, todayCheckedIn: boolean, streakDays?: number, code?: number, error?: string}>}
 */
async function _wbQueryStatus(token) {
  const statusUrl = 'https://www.workbuddy.cn/v2/billing/meter/checkin-activity-status';
  const headers = {
    'content-type': 'application/json',
    'authorization': 'Bearer ' + token,
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
  };
  const res = await signHttpRequest({ url: statusUrl, method: 'POST', headers, body: '{}' });
  if (res.error) return { ok: false, todayCheckedIn: false, error: '查询签到状态失败：' + res.error };
  try {
    const data = JSON.parse(res.body);
    if (data.code === 0 && data.data) {
      const checked = data.data.today_checked_in === true || data.data.today_checked_in === 1;
      return { ok: true, todayCheckedIn: checked, streakDays: data.data.streak_days, code: 0 };
    }
    return { ok: false, todayCheckedIn: false, code: data.code, error: '状态接口返回异常：code=' + data.code + ' msg=' + (data.msg || '') };
  } catch (e) {
    return { ok: false, todayCheckedIn: false, error: '状态响应解析失败：' + String(res.body).slice(0, 120) };
  }
}

/**
 * WorkBuddy 签到：从进程内存提取 accessToken → 调用签到 API
 * 需要先安装 data/tools/MemoryScan.exe（C# 编译的内存扫描工具）
 * 严格判定：token 无效 / 接口非 code:0 一律失败；区分"服务端已签"与"本次真签到"，
 * 并在本次签到后二次校验状态，避免假成功被持久化。
 */
ipcMain.handle('sign:workbuddy-sign', async (event, params) => {
  try {
    const procName = (params && params.procName) || 'WorkBuddy';
    // P0-1: 优先用缓存 token；查询失败时清缓存重新提取一次再试
    let token = await _wbGetToken(procName);
    if (!token) {
      // WorkBuddy 可能未运行：最小化启动后重新提取 token
      const ensure = await _wbEnsureRunning(procName, (params && params.exePath) || '');
      if (ensure.success) token = await _wbGetToken(procName);
    }
    if (!token) return { ok: false, error: '未能提取 accessToken，请确认 WorkBuddy 已登录并运行' };

    const apiUrl = 'https://www.workbuddy.cn/v2/billing/meter/daily-checkin';
    const buildHeaders = (tk) => ({
      'content-type': 'application/json',
      'authorization': 'Bearer ' + tk,
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
    });

    let status = await _wbQueryStatus(token);
    if (!status.ok) {
      // token 可能已过期：清缓存重新提取一次再试
      _wbInvalidateToken();
      const fresh = await _wbGetToken(procName);
      if (fresh && fresh !== token) {
        token = fresh;
        status = await _wbQueryStatus(token);
      }
    }
    if (!status.ok) return { ok: false, error: status.error || '查询签到状态失败' };
    if (status.todayCheckedIn) {
      return { ok: true, alreadyCheckedIn: true, message: '服务端记录今日已领取（连续' + (status.streakDays ?? '?') + '天）' };
    }

    const checkinRes = await signHttpRequest({ url: apiUrl, method: 'POST', headers: buildHeaders(token), body: '{}' });
    if (checkinRes.error) return { ok: false, error: '签到请求失败：' + checkinRes.error };

    let credit = null, streak = null;
    try {
      const data = JSON.parse(checkinRes.body);
      if (data.code !== 0 || !data.data) {
        return { ok: false, error: '签到失败：' + (data.msg || checkinRes.body) };
      }
      credit = data.data.credit;
      streak = data.data.streak_days;
    } catch (e) {
      return { ok: false, error: '签到响应解析失败：' + String(checkinRes.body).slice(0, 120) };
    }

    // P0-2: 二次校验改异步后台，不阻塞签到结果返回
    // 签到接口已返回 code:0 即视为成功；后台校验仅用于发现假成功
    setImmediate(async () => {
      try {
        const recheck = await _wbQueryStatus(token);
        if (!recheck.ok || !recheck.todayCheckedIn) {
          console.warn('[workbuddy] 后台二次校验未通过，下次签到将重试');
        }
      } catch (e) {}
    });

    return {
      ok: true,
      checkedInNow: true,
      verified: null,
      message: '领取成功，获得 ' + credit + ' 积分（连续' + (streak ?? '?') + '天）'
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/**
 * 胖盒云电脑签到：读取本地凭证 → checklogin 获取 token → getcheckinlist 查待签 → checkinprize 签到
 * 纯 HTTP 后台静默完成，不启动胖盒客户端
 */
ipcMain.handle('sign:panghebox-sign', async () => {
  try {
    const fs = require('fs');
    const path = require('path');
    const cfgPath = path.join(process.env.APPDATA, 'Panghebox', 'panghebox', 'shared_preferences.json');
    if (!fs.existsSync(cfgPath)) {
      return { ok: false, error: '未找到胖盒登录凭证，请确认胖盒客户端已登录' };
    }
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const accessKey = cfg['flutter.last_login_access_key'];
    const uidRaw = cfg['flutter.uid'];
    const uid = (typeof uidRaw === 'string' && !isNaN(Number(uidRaw))) ? Number(uidRaw) : uidRaw;
    const machineId = cfg['flutter.machine_id'];
    if (!accessKey || !uid || !machineId) {
      return { ok: false, error: '胖盒登录凭证不完整，请在胖盒客户端重新登录' };
    }

    const apiHost = 'https://h5-proxy.panghebox.com';
    const baseHeaders = {
      'content-type': 'application/json',
      'version': '1.10.12',
      'machineid': machineId,
      'accesskey': accessKey,
      'platform': 'window'
    };

    // Step 1: checklogin 获取 token
    const loginRes = await signHttpRequest({
      url: apiHost + '/v1/nika/client/checklogin',
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({ access_key: accessKey, uid: uid, machine_id: machineId, platform: 'window' })
    });
    if (loginRes.error) return { ok: false, error: '登录校验失败：' + loginRes.error };
    let token;
    try {
      const loginData = JSON.parse(loginRes.body);
      // API 响应格式：{ret:{code,msg}, body:{...token...}}
      const ret = loginData.ret || {};
      if (ret.code !== 0) return { ok: false, error: ret.msg || '获取 token 失败，胖盒登录可能已过期' };
      token = (loginData.body || {}).token;
      if (!token) return { ok: false, error: ret.msg || '获取 token 失败，胖盒登录可能已过期' };
    } catch (e) {
      return { ok: false, error: '登录响应解析失败' };
    }

    const authHeaders = Object.assign({}, baseHeaders, { 'authorization': token });

    // Step 2: getcheckinlist 查待签
    const listRes = await signHttpRequest({
      url: apiHost + '/v1/nika/client/getcheckinlist',
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ access_key: accessKey, scene_type: 1, uid: uid })
    });
    if (listRes.error) return { ok: false, error: '查询签到列表失败：' + listRes.error };
    let checkinList;
    try {
      const listData = JSON.parse(listRes.body);
      // API 响应格式：{ret:{code,msg}, body:{checkin_list:[...]}}
      const ret = listData.ret || {};
      if (ret.code !== 0) return { ok: false, error: ret.msg || '签到列表格式异常' };
      checkinList = (listData.body || {}).checkin_list;
      if (!Array.isArray(checkinList)) return { ok: false, error: ret.msg || '签到列表格式异常' };
    } catch (e) {
      return { ok: false, error: '签到列表解析失败' };
    }

    const unsigned = checkinList.find(item => !item.date);
    if (!unsigned) {
      return { ok: true, alreadyCheckedIn: true, message: '本周签到已全部完成' };
    }
    // 检查今天是否已签到（签到列表中有 date 以今天日期开头的项）
    const _now = new Date();
    const _todayStr = _now.getFullYear() + '-' + String(_now.getMonth() + 1).padStart(2, '0') + '-' + String(_now.getDate()).padStart(2, '0');
    const _todayChecked = checkinList.some(item => item.date && item.date.startsWith(_todayStr));
    if (_todayChecked) {
      return { ok: true, alreadyCheckedIn: true, message: '今日已签到（24小时间隔未到，明日可再签）' };
    }

    // Step 3: checkinprize 签到
    const prizeRes = await signHttpRequest({
      url: apiHost + '/v1/nika/client/checkinprize',
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ access_key: accessKey, scene_type: 1, uid: uid, prize_id: unsigned.prize_id, prize_sec_id: unsigned.prize_sec_id })
    });
    if (prizeRes.error) return { ok: false, error: '签到请求失败：' + prizeRes.error };
    let prizeName;
    try {
      const prizeData = JSON.parse(prizeRes.body);
      // API 响应格式：{ret:{code,msg}, body:{prize_name,...}}
      const ret = prizeData.ret || {};
      if (ret.code !== 0) {
        // 24小时间隔未到/已签 = 今天已签过，不当作失败
        if (ret.msg && (ret.msg.includes('无法领取') || ret.msg.includes('已签'))) {
          return { ok: true, alreadyCheckedIn: true, message: '今日已签到' };
        }
        return { ok: false, error: ret.msg || '签到失败' };
      }
      prizeName = (prizeData.body || {}).prize_name;
      if (!prizeName) return { ok: false, error: ret.msg || '签到失败' };
    } catch (e) {
      return { ok: false, error: '签到响应解析失败' };
    }

    return { ok: true, checkedInNow: true, message: '签到成功，获得「' + prizeName + '」' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/**
 * WorkBuddy 签到状态查询：只查服务端状态，不触发签到
 * 用于"校准状态"按钮 / 已签重验，避免本地假成功记录锁死当天
 */
ipcMain.handle('sign:workbuddy-status', async (event, params) => {
  try {
    const procName = (params && params.procName) || 'WorkBuddy';
    let token = await _wbGetToken(procName);
    if (!token) {
      // WorkBuddy 可能未运行：最小化启动后重新提取 token
      const ensure = await _wbEnsureRunning(procName, (params && params.exePath) || '');
      if (ensure.success) token = await _wbGetToken(procName);
    }
    if (!token) return { ok: false, error: '未能提取 accessToken，请确认 WorkBuddy 已登录并运行' };

    let status = await _wbQueryStatus(token);
    if (!status.ok) {
      _wbInvalidateToken();
      const fresh = await _wbGetToken(procName);
      if (fresh && fresh !== token) {
        token = fresh;
        status = await _wbQueryStatus(token);
      }
    }
    if (!status.ok) return { ok: false, error: status.error || '查询签到状态失败' };
    return {
      ok: true,
      todayCheckedIn: status.todayCheckedIn,
      streakDays: status.streakDays,
      message: status.todayCheckedIn
        ? '服务端记录今日已领取（连续' + (status.streakDays ?? '?') + '天）'
        : '服务端记录今日未签到'
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Hyperdown CDP 后台签到
// Hyperdown 是 Wails/WebView2 应用，POST /me/checkins 有 secure_request_required
// 反爬，纯 HTTP 复刻需逆向 exe 算法。改为开启 WebView2 远程调试端口，通过 CDP
// 注入 JS 点击签到按钮，让客户端自己生成安全校验发请求——绕过反爬，且窗口无需
// 在前台（和 WorkBuddy 一样后台完成）。
const HD_CDP_PORT = 9223;

/**
 * 最小 WebSocket 客户端（用 net 模块手写，专用于 CDP 文本帧 / JSON 消息）
 * @param {string} wsUrl ws://127.0.0.1:port/devtools/page/xxx
 * @returns {Promise<{sendCommand: Function, close: Function}>}
 */
function _cdpConnect(wsUrl) {
  const net = require('net');
  const crypto = require('crypto');
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(wsUrl); } catch (e) { reject(e); return; }
    const port = Number(u.port) || 80;
    const host = u.hostname;
    const reqPath = u.pathname + u.search;
    const wsKey = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(port, host);
    let handshakeDone = false;
    let rxBuf = Buffer.alloc(0);
    let fragBuf = '';
    let nextId = 1;
    const pending = new Map();

    function _close() {
      for (const [, p] of pending) { clearTimeout(p.timer); p.reject(new Error('CDP 连接已关闭')); }
      pending.clear();
      try { socket.destroy(); } catch (e) {}
    }

    function _writeFrame(opcode, payload) {
      const len = payload.length;
      let header;
      if (len < 126) {
        header = Buffer.alloc(6);
        header[0] = 0x80 | opcode;
        header[1] = 0x80 | len;
      } else if (len < 65536) {
        header = Buffer.alloc(8);
        header[0] = 0x80 | opcode;
        header[1] = 0x80 | 126;
        header.writeUInt16BE(len, 2);
      } else {
        header = Buffer.alloc(14);
        header[0] = 0x80 | opcode;
        header[1] = 0x80 | 127;
        header.writeUInt32BE(0, 2);
        header.writeUInt32BE(len, 6);
      }
      const mask = crypto.randomBytes(4);
      mask.copy(header, header.length - 4);
      const masked = Buffer.alloc(len);
      for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4];
      socket.write(Buffer.concat([header, masked]));
    }

    function sendCommand(method, params, timeoutMs) {
      return new Promise((res, rej) => {
        const id = nextId++;
        _writeFrame(0x1, Buffer.from(JSON.stringify({ id, method, params: params || {} }), 'utf8'));
        const t = setTimeout(() => { pending.delete(id); rej(new Error('CDP 命令超时: ' + method)); }, timeoutMs || 15000);
        pending.set(id, { resolve: res, reject: rej, timer: t });
      });
    }

    function _onMessage(text) {
      let msg;
      try { msg = JSON.parse(text); } catch (e) { return; }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    }

    function _parseFrames() {
      while (rxBuf.length >= 2) {
        const b0 = rxBuf[0], b1 = rxBuf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (rxBuf.length < 4) return;
          payloadLen = rxBuf.readUInt16BE(2); offset = 4;
        } else if (payloadLen === 127) {
          if (rxBuf.length < 10) return;
          payloadLen = rxBuf.readUInt32BE(6); offset = 10;
        }
        let maskKey = null;
        if (masked) {
          if (rxBuf.length < offset + 4) return;
          maskKey = rxBuf.slice(offset, offset + 4); offset += 4;
        }
        if (rxBuf.length < offset + payloadLen) return;
        let payload = rxBuf.slice(offset, offset + payloadLen);
        if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
        rxBuf = rxBuf.slice(offset + payloadLen);
        if (opcode === 0x8) { _close(); return; }
        if (opcode === 0x9) { _writeFrame(0xA, payload); continue; }
        if (opcode === 0x1 || opcode === 0x0) {
          fragBuf += payload.toString('utf8');
          if (fin) { const t = fragBuf; fragBuf = ''; _onMessage(t); }
        }
      }
    }

    socket.on('connect', () => {
      socket.write([
        'GET ' + reqPath + ' HTTP/1.1',
        'Host: ' + host + ':' + port,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: ' + wsKey,
        'Sec-WebSocket-Version: 13',
        '', ''
      ].join('\r\n'));
    });
    socket.on('data', (chunk) => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      if (!handshakeDone) {
        const idx = rxBuf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const header = rxBuf.slice(0, idx).toString();
        rxBuf = rxBuf.slice(idx + 4);
        if (header.indexOf(' 101 ') < 0) { reject(new Error('WS 握手失败: ' + header.split('\r\n')[0])); socket.destroy(); return; }
        handshakeDone = true;
        resolve({ sendCommand, close: _close });
      }
      _parseFrames();
    });
    socket.on('error', (err) => { if (!handshakeDone) reject(err); else _close(); });
  });
}

async function _hdListCdpTargets() {
  const res = await signHttpRequest({ url: 'http://127.0.0.1:' + HD_CDP_PORT + '/json', method: 'GET', timeout: 3000 });
  if (res.error) return null;
  try { return JSON.parse(res.body); } catch (e) { return null; }
}

async function _hdEnsureCdpReady() {
  // 只检测 CDP 端口是否可用，不启动/不杀进程
  // WebView2 远程调试端口需 Hyperdown 启动时自行开启（Wails 可能覆盖环境变量）
  const targets = await _hdListCdpTargets();
  return !!(targets && targets.some(t => t.type === 'page'));
}

ipcMain.handle('sign:hyperdown-cdp-sign', async (event, params) => {
  try {
    const exePath = (params && params.exePath) || '';
    let ready = await _hdEnsureCdpReady();
    // CDP 不可用 && 提供 exePath → 最小化启动 Hyperdown（开启 CDP 端口），实现静默签到
    if (!ready && exePath && fs.existsSync(exePath)) {
      // Hyperdown 已运行但 CDP 端口未开：单例应用启动第二个实例无效，跳过避免 25s 空等
      const alreadyRunning = await isProcessRunning('Hyperdown.exe');
      if (!alreadyRunning) {
        const cdpEnv = Object.assign({}, process.env, {
          WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + HD_CDP_PORT
        });
        await launchExe(exePath, [], { minimized: true, env: cdpEnv });
        // 轮询等待 CDP 端口就绪（最多 25s，Hyperdown 冷启动较慢）
        for (let i = 0; i < 25 && !ready; i++) {
          await new Promise(r => setTimeout(r, 1000));
          ready = await _hdEnsureCdpReady();
        }
      }
    }
    if (!ready) return { success: false, message: '无法连接 Hyperdown CDP 调试端口（Hyperdown 已运行但未开启远程调试，将回退 UIA 模式）' };
    const targets = await _hdListCdpTargets();
    const target = targets.find(t => t.type === 'page');
    if (!target || !target.webSocketDebuggerUrl) return { success: false, message: 'CDP 无可用页面' };
    let cdp;
    try { cdp = await _cdpConnect(target.webSocketDebuggerUrl); }
    catch (e) { return { success: false, message: 'CDP 连接失败：' + e.message }; }
    try {
      const checkinJs = "(async () => {" +
        "const all = Array.from(document.querySelectorAll('button,.quick-row,[role=button],a'));" +
        "let target = null;" +
        "for (const el of all) { const t = (el.textContent||'').trim();" +
        "if (t.includes('每日签到') || (t.includes('签到') && t.includes('领取')) || (t.includes('领取') && t.includes('流量'))) { target = el; break; } }" +
        "if (!target) { for (const el of all) { if ((el.textContent||'').trim().includes('签到')) { target = el; break; } } }" +
        "if (!target) return { success: false, error: '未找到签到按钮' };" +
        "const before = (target.textContent||'').trim();" +
        "if (before.includes('已签') || before.includes('已领取')) return { success: true, alreadyCheckedIn: true, message: '今日已签到' };" +
        "target.click();" +
        "for (let i = 0; i < 20; i++) { await new Promise(r => setTimeout(r, 500)); const t = (target.textContent||'').trim();" +
        "if (t.includes('已签') || t.includes('已领取') || t.includes('成功')) return { success: true, message: '签到成功' };" +
        "if (t.includes('失败') || t.includes('错误')) return { success: false, error: '签到失败：' + t }; }" +
        "return { success: true, message: '已触发签到（请稍后查看结果）' }; })()";
      const result = await cdp.sendCommand('Runtime.evaluate', {
        expression: checkinJs, awaitPromise: true, returnByValue: true, userGesture: true
      }, 30000);
      if (!result || !result.result) return { success: false, message: 'CDP 返回异常' };
      const val = result.result.value;
      if (val && typeof val === 'object') return val;
      return { success: false, message: '签到脚本返回异常：' + JSON.stringify(result.result) };
    } finally { cdp.close(); }
  } catch (err) {
    return { success: false, message: err.message };
  }
});

/**
 * 打开签到登录窗口：加载接口同域首页，用户登录后 cookie 持久化到 sign session
 * @param {{ url: string }} params 签到接口 URL（取其域名定位登录页）
 */
ipcMain.handle('sign:open-login', async (event, { url, fullUrl }) => {
  try {
    const parsed = new URL(url);
    const hostname = parsed.hostname;
    const loginUrl = fullUrl ? url : ('https://' + hostname);
    const win = getOrCreateSignWindow('login-' + hostname, loginUrl);
    win.show();
    win.focus();
    return { success: true, loginUrl };
  } catch (err) {
    return { success: false, message: err.message };
  }
});

/**
 * 抓取指定站点当前登录 cookie（用于一键登录后自动填写）
 * @param {{ url: string }} params 签到接口 URL（按域名过滤 cookie）
 */
ipcMain.handle('sign:fetch-cookie', async (event, { url }) => {
  try {
    const hostname = new URL(url).hostname;
    const all = await getSignSession().cookies.get({});
    const matched = all.filter((c) => {
      const d = String(c.domain).replace(/^\./, '');
      return hostname === d || hostname.endsWith('.' + d);
    });
    return {
      success: true,
      cookie: matched.map((c) => c.name + '=' + c.value).join('; '),
      count: matched.length
    };
  } catch (err) {
    return { success: false, message: err.message };
  }
});

// WPS 专用签到（RSA + AES 加密多步流程）
// 原理：① GET 获取 RSA 公钥 → ② AES 加密用户数据 → ③ RSA 加密 AES 密钥
//       → ④ POST 签到接口（带加密 token 头 + 加密请求体）

/**
 * 生成随机 AES 密钥（22 位随机小写字母+数字 + 10 位时间戳 = 32 位）
 * 与 Python 参考实现保持一致
 */
function _wpsGenerateAesKey(length = 32) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let randomPart = '';
  for (let i = 0; i < length - 10; i++) {
    randomPart += chars[Math.floor(Math.random() * chars.length)];
  }
  const timestampPart = String(Math.floor(Date.now() / 1000));
  return randomPart + timestampPart;
}

/**
 * AES-256-CBC 加密（与 Python pycryptodome 实现兼容）
 * - 密钥：UTF-8 编码后零填充到 32 字节
 * - IV：AES 密钥前 16 个字符的 UTF-8 编码
 * - 填充：PKCS7（Node.js crypto 默认）
 * 返回 Base64 编码的密文
 */
function _wpsAesEncrypt(plainText, aesKey) {
  const keyBuffer = Buffer.alloc(32, 0);
  Buffer.from(aesKey, 'utf-8').copy(keyBuffer);
  const iv = Buffer.from(aesKey.slice(0, 16), 'utf-8');
  const cipher = crypto.createCipheriv('aes-256-cbc', keyBuffer, iv);
  const encrypted = Buffer.concat([cipher.update(plainText, 'utf-8'), cipher.final()]);
  return encrypted.toString('base64');
}

/**
 * RSA-PKCS1v15 加密
 * @param {string} plainText 待加密明文（AES 密钥）
 * @param {string} publicKeyPem PEM 格式的 RSA 公钥
 * 返回 Base64 编码的密文
 */
function _wpsRsaEncrypt(plainText, publicKeyPem) {
  const encrypted = crypto.publicEncrypt(
    { key: publicKeyPem, padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.from(plainText, 'utf-8')
  );
  return encrypted.toString('base64');
}

/**
 * 从 Cookie 字符串中提取 uid 字段值（WPS 用户 ID）
 */
function _wpsExtractUid(cookieStr) {
  const match = String(cookieStr).match(/(?:^|;\s*)uid=(\d+)/);
  return match ? parseInt(match[1], 10) : null;
}

/**
 * WPS 签到完整流程
 * @param {string} cookie 完整的 WPS 登录 Cookie（需含 uid 字段）
 * @returns {{ok: boolean, message?: string, alreadySigned?: boolean}}
 */
async function wpsSignIn(cookie) {
  const baseHeaders = {
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'accept': 'application/json, text/plain, */*',
    'accept-language': 'zh-CN,zh;q=0.9',
    'content-type': 'application/json',
    'origin': 'https://personal-act.wps.cn',
    'referer': 'https://personal-act.wps.cn/',
    'cookie': cookie || ''
  };

  // ① 提取 user_id
  const userId = _wpsExtractUid(cookie);
  if (!userId) {
    return { ok: false, message: 'Cookie 中未找到 uid 字段，请重新登录' };
  }

  // ② GET 获取 RSA 公钥
  const keyRes = await signHttpRequest({
    url: 'https://personal-bus.wps.cn/sign_in/v1/encrypt/key',
    method: 'GET',
    headers: baseHeaders
  });
  if (keyRes.error || keyRes.statusCode !== 200) {
    return { ok: false, message: '获取加密公钥失败：' + (keyRes.error || 'HTTP ' + keyRes.statusCode) };
  }
  let keyData;
  try {
    keyData = JSON.parse(keyRes.body);
  } catch (e) {
    return { ok: false, message: '公钥响应非 JSON' };
  }
  if (keyData.result !== 'ok' || !keyData.data) {
    return { ok: false, message: '公钥接口返回异常：' + (keyData.msg || '') };
  }
  const publicKeyPem = Buffer.from(keyData.data, 'base64').toString('utf-8');

  // ③ 生成 AES 密钥 + 加密用户数据 + RSA 加密 AES 密钥
  const aesKey = _wpsGenerateAesKey(32);
  const plainData = JSON.stringify({ user_id: userId, platform: 64 });
  const extra = _wpsAesEncrypt(plainData, aesKey);
  const token = _wpsRsaEncrypt(aesKey, publicKeyPem);

  // ④ POST 签到
  const signInRes = await signHttpRequest({
    url: 'https://personal-bus.wps.cn/sign_in/v1/sign_in',
    method: 'POST',
    headers: { ...baseHeaders, token },
    body: JSON.stringify({ encrypt: true, extra, pay_origin: 'pc_ucs_rwzx_sign' })
  });
  if (signInRes.error) {
    return { ok: false, message: '签到请求失败：' + signInRes.error };
  }
  if (signInRes.statusCode !== 200) {
    return { ok: false, message: 'HTTP ' + signInRes.statusCode };
  }

  let signInData;
  try {
    signInData = JSON.parse(signInRes.body);
  } catch (e) {
    return { ok: false, message: '签到响应非 JSON' };
  }

  if (signInData.result === 'ok') {
    return { ok: true, message: '签到成功' };
  }
  // 已签到
  if (signInData.msg === 'has sign') {
    return { ok: true, message: '今日已签到', alreadySigned: true };
  }
  // 未登录
  if (signInData.ext_msg === 'userNotLogin') {
    return { ok: false, message: '登录态已过期，请重新登录' };
  }
  return { ok: false, message: signInData.msg || '签到失败' };
}

/**
 * 执行 WPS 专用签到
 */
ipcMain.handle('sign:wps-sign', async (event, { cookie }) => {
  try {
    if (!cookie) return { ok: false, message: '缺少 Cookie，请先一键登录' };
    return await wpsSignIn(cookie);
  } catch (err) {
    return { ok: false, message: err.message };
  }
});

/**
 * 抓取所有 .wps.cn 域名的 Cookie（WPS 签到需要跨子域 Cookie）
 */
ipcMain.handle('sign:fetch-cookie-wps', async () => {
  try {
    const all = await getSignSession().cookies.get({});
    const matched = all.filter((c) => {
      const d = String(c.domain).replace(/^\./, '');
      return d.endsWith('wps.cn');
    });
    return {
      success: true,
      cookie: matched.map((c) => c.name + '=' + c.value).join('; '),
      count: matched.length
    };
  } catch (err) {
    return { success: false, message: err.message };
  }
});

// 华为云开发者社区「成长中心」签到（HTTP 接口路线）
// 原理：一键登录后 session 持久化 .huaweicloud.com Cookie
//       → ① POST devdata/api/get-ainfo 取响应头里的 csrf 凭证（官方成长中心页面就是 POST，
//         GET 会返回 404 页面导致"未获取到 csrf"——已按官方 SDK 行为修正；另兜底 developer 域同源 GET）
//       → ② 取华为云账号名：get-ainfo 响应体 → GET growth/user-info → GET get-personal-info
//         （fwdu 路径的请求都要带 csrf 头）
//       → ③ POST growth/sign（csrf 头 + body {account_name}）→ 按 error_code 判定签到结果。
//       面向普通用户：登录即可用，账号名自动获取，无需手填。

/** 华为云开发者社区接口域名与关键路径 */
const HW_GROW_API = 'https://devdata.huaweicloud.com';
const HW_GROW_PAGE = 'https://developer.huaweicloud.com';
const HW_GROW_GET_AINFO_PATH = '/api/get-ainfo';
const HW_GROW_USER_INFO_PATH = '/rest/developer/fwdu/rest/developer/user/hdcommunitysoservice/v1/growth/user-info';
const HW_GROW_PERSONAL_INFO_PATH = '/rest/developer/fwdu/rest/developer/user/hdcommunityservice/v1/member/get-personal-info';
const HW_GROW_SIGN_PATH = '/rest/developer/fwdu/rest/developer/user/hdcommunitysoservice/v1/growth/sign';
const HW_GROW_URL = 'https://developer.huaweicloud.com/grow';


/**
 * 导出签到 session 里所有 .huaweicloud.com 域 Cookie 为字符串（签到成功后刷新 task.cookie 用）
 * @returns {Promise<string>}
 */
async function _hwExportCookie() {
  const all = await getSignSession().cookies.get({});
  return all.filter((c) => String(c.domain).replace(/^\./, '').endsWith('huaweicloud.com')).map((c) => c.name + '=' + c.value).join('; ');
}

// ===== 签到 session 登录态持久化（解决"关掉就要重新登录"）=====
// 背景：Chromium/Electron 退出后会丢弃「会话 Cookie」（没有过期时间的 Cookie），
//       而华为云登录态很大程度依赖会话级 Cookie（SessionID / SSO* / IAMIdentity 等）。
// 方案：
//   1. 登录成功 / 签到 / 保活 / 关窗时，把 session 里全部 Cookie（含会话级）落盘；
//   2. 启动时回填，并给会话级 Cookie 补一个远期过期时间，重启后登录态还在；
//   3. 登录态仍失效时，用 CAS 票据（TGT-*/TGTX-*）访问 auth 登录地址静默换新会话，
//      官方页面（VUE_APP_LOGINURL=https://auth.huaweicloud.com）用的就是 /authui/login?service=... 这条链。
const SIGN_COOKIE_FILE = 'sign-session-cookies.json';

/** 把签到 session 的全部 Cookie 快照落盘（含会话级 Cookie） */
async function _hwSaveSessionCookies() {
  try {
    const all = await getSignSession().cookies.get({});
    if (!Array.isArray(all) || !all.length) return;
    writeData(SIGN_COOKIE_FILE, all.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      secure: !!c.secure,
      httpOnly: !!c.httpOnly,
      sameSite: c.sameSite || 'unspecified',
      expirationDate: c.session ? null : (typeof c.expirationDate === 'number' ? c.expirationDate : null)
    })));
  } catch (e) {}
}

/** 启动时回填 Cookie 快照：会话级 Cookie 补 400 天有效期，避免重启丢失 */
async function _hwRestoreSessionCookies() {
  try {
    const data = readData(SIGN_COOKIE_FILE);
    if (!Array.isArray(data) || !data.length) return;
    const sess = getSignSession();
    const now = Date.now() / 1000;
    const far = now + 400 * 24 * 3600;
    let n = 0;
    for (const c of data) {
      if (!c || !c.name || !c.domain) continue;
      if (c.expirationDate && c.expirationDate < now) continue; // 已过期的持久 Cookie 不再回填
      const host = String(c.domain).replace(/^\./, '');
      const details = {
        url: (c.secure ? 'https://' : 'http://') + host + (c.path || '/'),
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path || '/',
        secure: !!c.secure,
        httpOnly: !!c.httpOnly,
        expirationDate: c.expirationDate || far
      };
      if (c.sameSite === 'lax' || c.sameSite === 'strict' || c.sameSite === 'no_restriction') details.sameSite = c.sameSite;
      try { await sess.cookies.set(details); n++; } catch (e) {}
    }
    if (n) console.log('[签到] 已回填 ' + n + ' 条签到 Cookie（跨重启保持登录态）');
  } catch (e) {
    console.warn('[签到] 回填 Cookie 失败:', e.message);
  }
}

/** 华为云统一登录地址（带 service 回跳）：CAS 票据有效时会静默 302 回 grow，无需密码/短信 */
const HW_GROW_AUTH_LOGIN = 'https://auth.huaweicloud.com/authui/login?service=' + encodeURIComponent(HW_GROW_URL) + '&locale=zh-cn';

/**
 * 用已保存的登录票据静默续期华为云登录态（不弹窗、不需要用户操作）
 * @returns {Promise<boolean>} 是否续期成功（成功后会把最新 Cookie 落盘）
 */
async function _hwTrySilentRenew() {
  const win = new BrowserWindow({ show: false, webPreferences: { session: getSignSession(), contextIsolation: true, nodeIntegration: false } });
  try {
    // 网络卡住时最多等 15 秒，避免签到流程被挂死
    await Promise.race([win.loadURL(HW_GROW_AUTH_LOGIN), new Promise((r) => setTimeout(r, 15000))]);
    await new Promise((r) => setTimeout(r, 2000));
    const finalUrl = win.webContents.getURL();
    if (!finalUrl.includes('developer.huaweicloud.com/grow')) return false;
    const cookies = await getSignSession().cookies.get({});
    if (!cookies.some((c) => c.name === 'IAMIdentity' && c.value)) return false;
    await _hwSaveSessionCookies();
    return true;
  } catch (e) {
    return false;
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

/** 华为云签到注入页内执行的 JS（在 grow 页面上下文 fetch 签到接口，浏览器自动带全部认证） */
const HW_GROW_SIGN_JS = `(async () => {
    const API = 'https://devdata.huaweicloud.com';
    const PAGE = 'https://developer.huaweicloud.com';
    const pick = (o, ks) => {
      if (!o) return '';
      for (const k of ks) if (o[k] != null && o[k] !== '') return String(o[k]);
      for (const sub of ['data', 'userInfo', 'result']) {
        if (o[sub] && typeof o[sub] === 'object') for (const k of ks) if (o[sub][k] != null && o[sub][k] !== '') return String(o[sub][k]);
      }
      return '';
    };
    const parseJson = (t) => { try { return JSON.parse(t); } catch (e) { return null; } };
    const clean = (t) => String(t == null ? '' : t).replace(/<[^>]*>/g, ' ').replace(/\\s+/g, ' ').trim();
    const snippet = (t) => { const c = clean(t); return c ? c.slice(0, 140) : '(空响应体)'; };
    let csrf = '';
    // ① 取 csrf 凭证：官方页面用 POST devdata/api/get-ainfo，csrf 在响应头里（GET 只会返回 404 页）
    //    兜底：developer 域同源 GET/POST（浏览器扩展验证过 GET 可用）；返回 get-ainfo 响应体（含账号信息时可直接用）
    const fetchAinfo = async () => {
      csrf = '';
      for (const req of [
        () => fetch(API + '${HW_GROW_GET_AINFO_PATH}', { method: 'POST', headers: { 'content-type': 'text/plain' }, credentials: 'include' }),
        () => fetch(PAGE + '${HW_GROW_GET_AINFO_PATH}', { credentials: 'include' }),
        () => fetch(PAGE + '${HW_GROW_GET_AINFO_PATH}', { method: 'POST', headers: { 'content-type': 'text/plain' }, credentials: 'include' })
      ]) {
        try {
          const res = await req();
          const token = res.headers.get('csrf') || '';
          let body = null;
          try { body = await res.json(); } catch (e) { body = null; }
          if (token) { csrf = token; return body; }
        } catch (e) {}
      }
      return null;
    };
    // 业务接口统一走这里：自动带 csrf 头；403 提示 csrf 过期时重取凭证重试一次（与官方 SDK 行为一致）
    const callApi = async (path, init) => {
      const send = () => fetch(API + path, Object.assign({}, init, { credentials: 'include', headers: Object.assign({}, (init && init.headers) || {}, csrf ? { csrf: csrf } : {}) }));
      let res = await send();
      let text = '';
      try { text = await res.text(); } catch (e) {}
      if (res.status === 403 && /csrf/i.test(text)) {
        await fetchAinfo();
        if (csrf) { res = await send(); try { text = await res.text(); } catch (e) {} }
      }
      return { status: res.status, text: text };
    };
    try {
      const ainfo = await fetchAinfo();
      if (!csrf) return { ok: false, message: '未获取到 csrf 凭证，登录态可能失效，请重新登录' };
      // ② 账号名：优先 growth/user-info（已验证接口，字段就是 account_name）→ get-ainfo 响应体 → get-personal-info
      let accountName = '', nameDiag = '';
      try {
        const r = await callApi('${HW_GROW_USER_INFO_PATH}');
        if (r.status === 403 && /not login/i.test(r.text)) return { ok: false, message: '登录态无效，请重新登录' };
        accountName = pick(parseJson(r.text), ['account_name', 'accountName', 'userName', 'name', 'memAlias', 'memName']);
        nameDiag = 'user-info HTTP ' + r.status;
      } catch (e) { nameDiag = 'user-info 网络错误'; }
      if (!accountName) {
        accountName = pick(ainfo, ['memAlias', 'memName', 'account_name', 'accountName', 'account', 'alias']);
        if (accountName) nameDiag = nameDiag + '(改用 get-ainfo 响应体)';
      }
      if (!accountName) {
        try {
          const r = await callApi('${HW_GROW_PERSONAL_INFO_PATH}');
          if (r.status === 403 && /not login/i.test(r.text)) return { ok: false, message: '登录态无效，请重新登录' };
          accountName = pick(parseJson(r.text), ['memAlias', 'memName', 'account_name', 'alias']);
          nameDiag = nameDiag + ', personal-info HTTP ' + r.status;
        } catch (e) { nameDiag = nameDiag + ', personal-info 网络错误'; }
      }
      if (!accountName) return { ok: false, message: '未获取到账号名（' + nameDiag + '），请重新登录' };
      // ③ 先查签到状态（官方页面加载时就是先 GET sign）：sign_flag=1 表示今天已签
      let flagDiag = '';
      try {
        const r = await callApi('${HW_GROW_SIGN_PATH}');
        flagDiag = '；GET sign HTTP ' + r.status;
        if (r.status === 403 && /not login/i.test(r.text)) return { ok: false, message: '登录态无效，请重新登录' };
        const sb = parseJson(r.text);
        const sf = (sb && sb.sign_flag) || (sb && sb.data && sb.data.sign_flag);
        if (sf === 1) return { ok: true, message: '今日已签到', alreadySigned: true };
      } catch (e) { flagDiag = '；GET sign 网络错误'; }
      // ④ 执行签到：POST growth/sign（csrf 头 + JSON body {account_name}）→ 按 error_code 判定
      const r = await callApi('${HW_GROW_SIGN_PATH}', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ account_name: accountName })
      });
      if (r.status === 403 && /not login/i.test(r.text)) return { ok: false, message: '登录态无效，请重新登录' };
      if (r.status === 403 && /csrf/i.test(r.text)) return { ok: false, message: 'csrf 校验未通过，请重新登录' };
      const signBody = parseJson(r.text);
      const ec = (signBody && signBody.error_code) || (signBody && signBody.data && signBody.data.error_code) || '';
      if (ec === 'HD.67510032' || ec === 'HD.67520011') return { ok: true, message: '今日已签到', alreadySigned: true };
      if (ec === 'HD.67504001') return { ok: false, message: '账号未实名认证，无法签到。请先在华为云账号中心完成实名认证' };
      if (ec && ec !== 'HD.00000000') return { ok: false, message: (signBody && (signBody.error_msg || signBody.msg || signBody.message)) || ('错误码 ' + ec) };
      if (r.status === 200) return { ok: true, message: '签到成功' };
      return { ok: false, message: '签到失败（HTTP ' + r.status + flagDiag + '）：' + snippet(r.text) };
    } catch (e) {
      return { ok: false, message: e.message + '（页面：' + location.href + '）' };
    }
  })()`;

/**
 * 华为云签到核心：开隐藏窗口加载 grow 页面，在页面上下文 executeJavaScript 执行签到 fetch
 * 浏览器自动带全部认证（cookie/token/CORS/origin），与用户在浏览器手动签到完全一致
 * @returns {Promise<{ok:boolean,message:string,alreadySigned?:boolean}>}
 */
async function _hwDoSignCore() {
  const win = new BrowserWindow({ show: false, webPreferences: { session: getSignSession(), contextIsolation: true, nodeIntegration: false } });
  try {
    await win.loadURL(HW_GROW_URL);
    await new Promise((r) => setTimeout(r, 2000));
    const finalUrl = win.webContents.getURL();
    if (!finalUrl.includes('developer.huaweicloud.com/grow')) {
      return { ok: false, message: '登录态无效，grow 页面跳转到了 ' + finalUrl + '，请点「登录」重新进入成长中心（等签到日历显示后再关窗）再签到' };
    }
    return await win.webContents.executeJavaScript(HW_GROW_SIGN_JS);
  } catch (err) {
    return { ok: false, message: err.message };
  } finally {
    win.destroy();
  }
}

/** 判断签到结果是否为"登录态无效"（需重新登录） */
function _hwIsAuthInvalid(result) {
  return !result.ok && /登录态无效|重新登录|未获取到|跳转到了/.test(result.message || '');
}

/**
 * 自动打开华为云登录窗口，等待用户登录完成（检测 IAMIdentity cookie 出现）
 * @param {number} timeout 超时毫秒，默认 120000
 * @returns {Promise<boolean>} 是否登录成功
 */
async function _hwWaitLogin(timeout = 120000) {
  const win = getOrCreateSignWindow('login-hwgrow-auto', HW_GROW_URL);
  win.show();
  win.focus();
  const sess = getSignSession();
  const start = Date.now();
  while (Date.now() - start < timeout) {
    await new Promise((r) => setTimeout(r, 2000));
    if (win.isDestroyed()) return false;
    const cookies = await sess.cookies.get({});
    const hasIdentity = cookies.some((c) => c.name === 'IAMIdentity' && c.value);
    if (hasIdentity) {
      win.hide();
      return true;
    }
  }
  return false;
}

/**
 * 华为云成长中心签到
 * 原理：隐藏窗口加载 grow 页面 → 页面上下文 fetch 签到（与浏览器手动签到一致）
 *       登录态无效时：① 先用保存的票据静默续期（不打扰用户）→ ② 仍不行才弹登录窗口，
 *       登录完成后自动重试签到；每次结束都落盘 Cookie，重启后免登录。
 */
ipcMain.handle('sign:hwgrow-sign', async () => {
  let result = await _hwDoSignCore();

  if (_hwIsAuthInvalid(result)) {
    // ① 先尝试静默续期（华为云登录票据通常可用约 400 天，续期成功就完全不用用户操作）
    console.log('[华为云签到] 登录态无效，尝试静默续期…');
    const renewed = await _hwTrySilentRenew();
    if (renewed) {
      console.log('[华为云签到] 静默续期成功，重试签到');
      result = await _hwDoSignCore();
    }

    // ② 仍然无效 → 弹登录窗口，用户登录后自动重试
    if (_hwIsAuthInvalid(result)) {
      const loggedIn = await _hwWaitLogin();
      if (loggedIn) {
        await _hwSaveSessionCookies();
        result = await _hwDoSignCore();
      } else {
        result.message = '登录态无效，已打开登录窗口但未检测到登录完成，请手动登录后重试';
      }
    }
  }

  if (result.ok) {
    try { result.cookie = await _hwExportCookie(); } catch (e) {}
  }
  // 无论成败都落盘当前 Cookie（会话级 Cookie 不会自己持久化，这是重启免登录的关键）
  await _hwSaveSessionCookies();
  return result;
});

/**
 * 抓取所有 .huaweicloud.com 域名的 Cookie（华为云开发者社区签到跨子域 Cookie）
 */
ipcMain.handle('sign:fetch-cookie-hwgrow', async () => {
  try {
    const all = await getSignSession().cookies.get({});
    const matched = all.filter((c) => {
      const d = String(c.domain).replace(/^\./, '');
      return d.endsWith('huaweicloud.com');
    });
    return {
      success: true,
      cookie: matched.map((c) => c.name + '=' + c.value).join('; '),
      count: matched.length
    };
  } catch (err) {
    return { success: false, message: err.message };
  }
});

// 光鸭·臻影社（WordPress + zibll 主题）每日签到
// 原理：站点有宝塔 WAF 浏览器校验、签到按钮由主题内联脚本触发（含动态 action/nonce），
//       纯 HTTP 请求过不了 WAF，所以用隐藏窗口加载站点首页（WAF 由页面 JS 自己通过），
//       再注入脚本点击站点自己的「签到」按钮并捕获 ajax 响应来判定结果。
// 登录态：登录窗口（一键登录）写入签到 session；任务里也存一份 cookie 文本，
//         签到时先回填到 session，重启后仍可用。
const GUANGYA_URL = 'https://www.guangya.net/';
const GUANGYA_LOGIN_URL = 'https://www.guangya.net/user-sign?tab=signin';

/** 导出 guangya.net 域 Cookie，并判断是否带 WordPress 登录态 */
async function _gyExportCookies() {
  const all = await getSignSession().cookies.get({});
  const matched = all.filter((c) => {
    const d = String(c.domain).replace(/^\./, '');
    return d === 'guangya.net' || d.endsWith('.guangya.net');
  });
  return {
    cookie: matched.map((c) => c.name + '=' + c.value).join('; '),
    count: matched.length,
    loggedIn: matched.some((c) => /^wordpress_logged_in_/i.test(String(c.name)) && c.value)
  };
}

/** 把任务里保存的 Cookie 文本回填到签到 session */
async function _gyInjectCookie(cookieStr) {
  try {
    const ses = getSignSession();
    const pairs = String(cookieStr || '').split(';').map((s) => s.trim()).filter(Boolean);
    for (const p of pairs) {
      const i = p.indexOf('=');
      if (i <= 0) continue;
      const name = p.slice(0, i).trim();
      const value = p.slice(i + 1).trim();
      if (!name || !value) continue;
      // 宝塔 WAF 的 btwaf-* 由页面自己签发，旧值回填反而可能被 WAF 拒绝，跳过
      if (/^btwaf-/i.test(name)) continue;
      await ses.cookies.set({ url: GUANGYA_URL, name, value, path: '/' });
    }
  } catch (e) {}
}

/**
 * 光鸭签到注入脚本：在站点页面上下文执行
 * - 今日已签：用户页的签到按钮会换成 a.checkin-details-link（今日已签到），且它在隐藏的用户菜单里，
 *   document.body.innerText 取不到，只能按元素查 → 直接算今日已签
 * - 存在 .initiate-checkin 按钮 → 点击它（走主题自己的 ajax），钩住 XHR 捕获响应判定
 */
const GUANGYA_SIGN_JS = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const isSignedDom = () => !!document.querySelector('.checkin-details-link') || Array.from(document.querySelectorAll('a,button,div,span')).some((el) => (el.innerText || '').trim() === '今日已签到');
  const btn = document.querySelector('.initiate-checkin');
  if (!btn) {
    if (isSignedDom()) return { ok: true, alreadySigned: true, message: '今日已签到' };
    return { ok: false, message: '页面上没找到签到按钮（可能未登录或站点改版），请点「一键登录」后重试' };
  }
  window.__gyLog = [];
  if (!window.__gyHooked) {
    window.__gyHooked = true;
    const _origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function () {
      try {
        this.addEventListener('load', function () {
          try {
            if (String(this.responseURL || '').indexOf('admin-ajax.php') >= 0) {
              window.__gyLog.push({ status: this.status, text: String(this.responseText || '').slice(0, 2000) });
            }
          } catch (e) {}
        });
      } catch (e) {}
      return _origSend.apply(this, arguments);
    };
  }
  btn.click();
  for (let i = 0; i < 30; i++) {
    await sleep(400);
    if (window.__gyLog.length) break;
  }
  const logs = window.__gyLog.slice();
  for (let i = logs.length - 1; i >= 0; i--) {
    const L = logs[i];
    let j = null;
    try { j = JSON.parse(L.text); } catch (e) {}
    if (!j) continue;
    const msg = String(j.msg || '');
    if (j.error) {
      const already = /已签到|已签过/.test(msg);
      return { ok: already, alreadySigned: already, message: msg || '签到失败' };
    }
    return { ok: true, alreadySigned: /已签到|已签过/.test(msg) && !/成功/.test(msg), message: msg || '签到成功' };
  }
  if (!document.querySelector('.initiate-checkin') || isSignedDom()) return { ok: true, message: '签到成功' };
  return { ok: false, message: '签到请求超时，请稍后重试' };
})()`;

/** 光鸭签到核心：隐藏窗口加载首页（过 WAF）→ 注入脚本点击签到 */
async function _gyDoSign() {
  const win = new BrowserWindow({
    show: false,
    width: 1366,
    height: 900,
    webPreferences: { session: getSignSession(), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
  });
  try {
    try { await win.loadURL(GUANGYA_URL); } catch (e) {}
    // 等宝塔 WAF 的浏览器人机验证跑完（实测 403 挑战页约 11~15 秒后自动跳回 200）、站点真实页面 & jQuery 就绪
    // 注意：WAF 的 403 人机验证页不能当成"被封禁"直接中止，必须继续等页面 JS 自己过验证
    let ready = false;
    let blocked = false;
    let blockedTicks = 0;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      try {
        const st = await win.webContents.executeJavaScript("({title: document.title || '', len: (document.body ? document.body.innerText.length : 0), text: (document.body ? document.body.innerText.slice(0, 300) : ''), jq: !!window.jQuery})");
        const title = st.title || '';
        const text = st.text || '';
        // 宝塔 WAF 人机验证页（标题「人机验证」/ 正文「宝塔防火墙正在检查您的访问…」）：继续等待验证通过
        if (/宝塔|人机验证|人机识别/i.test(title + ' ' + text)) { blockedTicks = 0; continue; }
        const titleBlocked = /403|forbidden|access denied|拦截/i.test(title);
        const bodyBlocked = st.len > 0 && st.len < 400 && /403|forbidden|access denied|拦截/i.test(text);
        if (titleBlocked || bodyBlocked) {
          // 裸 403 拒绝页持续 8 秒才认定被站点拒绝（WAF 偶发瞬时 403 会自己恢复）
          if (++blockedTicks >= 8) { blocked = true; break; }
          continue;
        }
        blockedTicks = 0;
        if (/光鸭|臻影社/.test(title) && st.len > 200 && st.jq) { ready = true; break; }
      } catch (e) {}
    }
    if (blocked) return { ok: false, blocked: true, message: '当前网络被光鸭站点拦截（403），请换网络或稍后再试' };
    if (!ready) return { ok: false, message: '光鸭页面加载超时，请稍后再试' };
    await new Promise((r) => setTimeout(r, 800));
    return await win.webContents.executeJavaScript(GUANGYA_SIGN_JS);
  } catch (err) {
    return { ok: false, message: err.message };
  } finally {
    try { if (!win.isDestroyed()) win.destroy(); } catch (e) {}
  }
}

ipcMain.handle('sign:guangya-sign', async (event, { cookie } = {}) => {
  try {
    if (cookie) await _gyInjectCookie(cookie);
    const st = await _gyExportCookies();
    if (!st.loggedIn) return { ok: false, message: '光鸭登录态无效，请点任务卡「一键登录」登录一次' };
    let result = await _gyDoSign();
    // 确实被站点拒绝（裸 403 持续 8 秒）才重试 2 次，间隔放宽到 10s/20s 避免连续请求触发 WAF 更严拦截
    // 重试前清掉旧的 btwaf-* Cookie，让 WAF 重新下发人机验证
    for (let attempt = 1; attempt <= 2 && result && result.blocked; attempt++) {
      await new Promise((r) => setTimeout(r, attempt * 10000));
      try {
        const ses = getSignSession();
        const all = await ses.cookies.get({});
        for (const c of all) {
          const d = String(c.domain || '').replace(/^\./, '');
          if ((d === 'guangya.net' || d.endsWith('.guangya.net')) && /^btwaf-/i.test(String(c.name || ''))) {
            try { await ses.cookies.remove({ url: GUANGYA_URL, name: c.name }); } catch (e) {}
          }
        }
      } catch (e) {}
      result = await _gyDoSign();
    }
    if (result && result.ok) {
      try {
        const latest = await _gyExportCookies();
        if (latest.cookie) result.cookie = latest.cookie;
      } catch (e) {}
    }
    return result || { ok: false, message: '签到脚本无返回' };
  } catch (err) {
    return { ok: false, message: err.message };
  }
});

/**
 * 抓取所有 guangya.net 域名的 Cookie，并返回是否已带 WordPress 登录态 cookie
 */
ipcMain.handle('sign:fetch-cookie-guangya', async () => {
  try {
    const st = await _gyExportCookies();
    return { success: true, loggedIn: st.loggedIn, cookie: st.cookie, count: st.count };
  } catch (err) {
    return { success: false, loggedIn: false, message: err.message };
  }
});

// 光鸭社（Xiuno BBS + kehua 主题）每日签到
// 原理：签到接口是主题路由 kehua_sign.htm（表单 POST + X-Requested-With: XMLHttpRequest）：
//   ① POST { ajax:1, act:'state', year, month, client_ymd } → 返回 today_signed（今日是否已签）
//   ② POST { ajax:1, act:'sign' } → code=0 即签到成功
//   登录态靠签到 session（persist:signin）+ 任务里保存的 guangyashe.com Cookie，签到时同步 Cookie 回任务。
//   （站点无浏览器校验，纯 HTTP 即可，不需要隐藏窗口）
const GUANGYASHE_URL = 'https://guangyashe.com/';
const GUANGYASHE_API = 'https://guangyashe.com/kehua_sign.htm';
const GUANGYASHE_LOGIN_URL = 'https://guangyashe.com/user-login.htm';

/** 导出 guangyashe.com 域 Cookie，并判断是否带登录 token */
async function _gysExportCookies() {
  const all = await getSignSession().cookies.get({});
  const matched = all.filter((c) => {
    const d = String(c.domain).replace(/^\./, '');
    return d === 'guangyashe.com' || d.endsWith('.guangyashe.com');
  });
  return {
    cookie: matched.map((c) => c.name + '=' + c.value).join('; '),
    count: matched.length,
    loggedIn: matched.some((c) => c.name === 'bbs_token' && c.value)
  };
}

/** 把任务里保存的 Cookie 文本回填到签到 session */
async function _gysInjectCookie(cookieStr) {
  try {
    const ses = getSignSession();
    const pairs = String(cookieStr || '').split(';').map((s) => s.trim()).filter(Boolean);
    for (const p of pairs) {
      const i = p.indexOf('=');
      if (i <= 0) continue;
      const name = p.slice(0, i).trim();
      const value = p.slice(i + 1).trim();
      if (!name || !value) continue;
      await ses.cookies.set({ url: GUANGYASHE_URL, name, value, path: '/' });
    }
  } catch (e) {}
}

/**
 * 调 kehua_sign.htm 接口（表单 POST），返回解析后的 JSON；失败返回 { __error }
 */
async function _gysApiPost(cookie, params) {
  const body = Object.keys(params).map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(params[k])).join('&');
  const res = await signHttpRequest({
    url: GUANGYASHE_API,
    method: 'POST',
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'accept': 'application/json, text/javascript, */*; q=0.01',
      'accept-language': 'zh-CN,zh;q=0.9',
      'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'x-requested-with': 'XMLHttpRequest',
      'referer': GUANGYASHE_URL,
      'origin': 'https://guangyashe.com',
      'cookie': cookie || ''
    },
    body
  });
  if (!res || res.error) return { __error: (res && res.error) || '网络错误' };
  try {
    return JSON.parse(res.body);
  } catch (e) {
    return { __error: '接口返回非 JSON（HTTP ' + res.statusCode + '）' };
  }
}

ipcMain.handle('sign:guangyashe-sign', async (event, { cookie } = {}) => {
  try {
    if (cookie) await _gysInjectCookie(cookie);
    const st = await _gysExportCookies();
    if (!st.loggedIn) return { ok: false, message: '光鸭社登录态无效，请点任务卡「一键登录」登录一次' };
    const cookieHeader = st.cookie || cookie || '';
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth() + 1;
    const ymd = String(year) + String(month).padStart(2, '0') + String(now.getDate()).padStart(2, '0');
    // ① 查今日签到状态
    const stateRes = await _gysApiPost(cookieHeader, { ajax: '1', act: 'state', year: String(year), month: String(month), client_ymd: ymd });
    if (stateRes.__error) return { ok: false, message: stateRes.__error };
    if (String(stateRes.code) !== '0') {
      return { ok: false, message: String(stateRes.message || stateRes.msg || '查询签到状态失败') };
    }
    // state 可能是嵌套 JSON 字符串 / 对象 / 扁平结构
    let s = stateRes;
    if (typeof stateRes.state === 'string') { try { s = JSON.parse(stateRes.state); } catch (e) {} }
    else if (stateRes.state && typeof stateRes.state === 'object') s = stateRes.state;
    if (s && String(s.logged) === '0') return { ok: false, message: '光鸭社登录态无效，请点任务卡「一键登录」登录一次' };
    const ts = s && s.today_signed;
    if (ts === 1 || ts === '1' || ts === true) {
      return { ok: true, alreadySigned: true, message: '今日已签到' + (s.credits != null ? '（积分 ' + s.credits + '）' : '') };
    }
    // ② 执行签到
    const signRes = await _gysApiPost(cookieHeader, { ajax: '1', act: 'sign' });
    if (signRes.__error) return { ok: false, message: signRes.__error };
    const code = parseInt(signRes.code, 10);
    const msg = String(signRes.message || signRes.msg || '');
    if (code === 0) {
      const already = /已签到|已签过/.test(msg) && !/成功/.test(msg);
      const result = { ok: true, alreadySigned: already, message: msg || '签到成功' };
      try {
        const latest = await _gysExportCookies();
        if (latest.cookie) result.cookie = latest.cookie;
      } catch (e) {}
      return result;
    }
    // 已签到（code=-1, message=今日已签到）按成功处理，避免状态查询与签到之间的竞态误报失败
    if (/今日已签到|已签过/.test(msg)) return { ok: true, alreadySigned: true, message: msg };
    return { ok: false, message: msg || ('签到失败（code=' + signRes.code + '）') };
  } catch (err) {
    return { ok: false, message: err.message };
  }
});

/**
 * 抓取所有 guangyashe.com 域名的 Cookie，并返回是否已带登录 token
 */
ipcMain.handle('sign:fetch-cookie-guangyashe', async () => {
  try {
    const st = await _gysExportCookies();
    return { success: true, loggedIn: st.loggedIn, cookie: st.cookie, count: st.count };
  } catch (err) {
    return { success: false, loggedIn: false, message: err.message };
  }
});

// 桌面程序签到（PowerShell 自动化）

/**
 * 执行 PowerShell 脚本并返回输出
 * 这里用 spawn 而不是 exec，因为要：
 *   1. 实时捕获 stdout/stderr
 *   2. 支持超时自动终止
 *   3. 返回结构化 { stdout, stderr, exitCode }
 *
 * 脚本能力：
 *   - SendKeys：向活动窗口发送按键（如 SendKeys('^s') 发送 Ctrl+S）
 *   - AppActivate：把目标程序窗口设为前台
 *   - [Mouse]::Click()：精确坐标点击（需 Add-Type user32.dll）
 *   - 任何 PowerShell 能做的事（UIAutomation COM、启动子进程等）
 */
function runPowerShell(psScript, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let tmpFile = null;
    try {
      // 写入临时 .ps1 文件（UTF-8 with BOM）
      // 为什么不用 -Command 直接传？
      //   1. 命令行传参经过 shell 引号转义，脚本里的引号/反斜杠容易被破坏
      //   2. Windows PowerShell 5.1 按 GBK 读无 BOM 文件，中文注释/字符串会乱码
      //   3. 命令行有长度限制，长脚本会被截断
      tmpFile = path.join(app.getPath('temp'), 'jiao-sign-' + Date.now() + '.ps1');
      // BOM: EF BB BF，让 PowerShell 5.1 正确识别为 UTF-8
      fs.writeFileSync(tmpFile, '﻿' + psScript, 'utf8');

      const ps = require('child_process').spawn('powershell', [
        '-NoProfile',              // 不加载 profile，加速启动
        '-NonInteractive',         // 非交互模式
        '-ExecutionPolicy', 'Bypass',  // 绕过执行策略限制
        '-File', tmpFile
      ]);

      let stdout = '';
      let stderr = '';

      ps.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      ps.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

      const cleanup = () => {
        clearTimeout(timer);
        // 执行完删除临时脚本
        try { if (tmpFile) fs.unlinkSync(tmpFile); } catch (e) { }
      };

      const timer = setTimeout(() => {
        ps.kill('SIGKILL');
        cleanup();
        resolve({
          success: false,
          message: 'PowerShell 执行超时（' + (timeoutMs / 1000) + '秒）',
          stdout, stderr
        });
      }, timeoutMs);

      ps.on('error', (err) => {
        cleanup();
        resolve({ success: false, message: '无法启动 PowerShell：' + err.message, stdout, stderr });
      });

      ps.on('close', (code) => {
        cleanup();
        resolve({
          success: code === 0,
          message: code === 0
            ? '执行完成（exit 0）'
            : '脚本返回非零退出码: ' + code,
          exitCode: code,
          stdout: stdout.trim(),
          stderr: stderr.trim()
        });
      });
    } catch (err) {
      try { if (tmpFile) fs.unlinkSync(tmpFile); } catch (e) { }
      resolve({ success: false, message: '启动异常：' + err.message });
    }
  });
}

/**
 * 启动外部 .exe 程序
 * 用 exec('start ...') 而非 spawn：start 创建独立进程组，对 Electron 托盘应用兼容性更好
 * （部分 Electron 应用用 spawn 启动会立即退出，但 start 方式正常）
 * @returns {{success: boolean, pid?: number, message?: string}}
 */
function launchExe(exePath, args = [], options = {}) {
  return new Promise((resolve) => {
    try {
      let cmd = (options.minimized ? 'start /min "" "' : 'start "" "') + exePath + '"';
      if (args && args.length > 0) {
        cmd += ' ' + args.map(a => '"' + a + '"').join(' ');
      }
      const execOpts = { windowsHide: true };
      if (options.env) execOpts.env = options.env;
      require('child_process').exec(cmd, execOpts, (err) => {
        if (err) {
          resolve({ success: false, message: err.message });
        } else {
          resolve({ success: true });
        }
      });
    } catch (err) {
      resolve({ success: false, message: err.message });
    }
  });
}

/**
 * 检测某个 exe 是否正在运行
 * 用系统自带 tasklist 查询，零依赖
 * @param {string} exeName 例如 "Hyperdown.exe"
 */
function isProcessRunning(exeName) {
  return new Promise((resolve) => {
    try {
      const child = require('child_process').spawn(
        'tasklist',
        ['/FI', 'IMAGENAME eq ' + exeName, '/NH', '/FO', 'CSV'],
        { windowsHide: true }
      );
      let data = '';
      child.stdout.on('data', (d) => { data += d.toString(); });
      child.on('error', () => resolve(false));
      child.on('close', () => {
        // 匹配到 "Hyperdown.exe" 字样说明在运行；"信息: 没有运行..." 则未运行
        resolve(data.toLowerCase().indexOf(exeName.toLowerCase()) !== -1);
      });
    } catch (err) {
      resolve(false);
    }
  });
}

/**
 * 生成「激活窗口」PowerShell 脚本
 * 通过进程名找到主窗口句柄：
 *   - ShowWindow(SW_RESTORE=9)：从最小化/托盘恢复
 *   - SetForegroundWindow：置顶为前台窗口（SendKeys 才能发对地方）
 */
function buildActivateScript(procName) {
  return [
    'Add-Type @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public class WinApi {',
    '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
    '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
    '}',
    '"@',
    '$p = Get-Process -Name "' + procName + '" -ErrorAction SilentlyContinue |',
    '  Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } |',
    '  Select-Object -First 1',
    'if ($p) {',
    '  [WinApi]::ShowWindow($p.MainWindowHandle, 9) | Out-Null',
    '  [WinApi]::SetForegroundWindow($p.MainWindowHandle) | Out-Null',
    '  Write-Host "已激活窗口 PID=$($p.Id)"',
    '} else {',
    '  Write-Host "未找到主窗口句柄（程序可能还在启动或最小化到托盘）"',
    '}'
  ].join('\n');
}

/**
 * 生成「等待程序就绪」PowerShell 脚本
 *
 * 桌面程序没有 DOM 可以轮询，用三个 Windows 层面信号判断"完全打开"：
 *   1. 主窗口句柄出现（MainWindowHandle != 0）
 *      —— 程序从启动画面/托盘阶段进入真实主窗口
 *   2. 窗口矩形连续 2 次轮询不变（约 1 秒稳定）
 *      —— 开屏动画、窗口还原、布局加载已结束
 *   3. （可选）窗口标题包含指定关键词
 *      —— 最精准：标题通常在主界面数据加载完才定型
 * 同时过滤掉宽高 < 200px 的小窗口（启动 Splash 画面）。
 *
 * @param {string} procName 进程名（不带 .exe）
 * @param {string} titleKeyword 可选，窗口标题关键词
 * @param {number} timeoutMs 最长等待毫秒
 */
function buildWaitReadyScript(procName, titleKeyword = '', timeoutMs = 30000) {
  // PowerShell 里转义双引号：关键词中的 " 替换为 ""
  const safeTitle = String(titleKeyword || '').replace(/"/g, '""');
  return [
    'Add-Type @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public class WaitWin {',
    '  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);',
    '  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }',
    '}',
    '"@',
    '$procName = "' + procName + '"',
    '$titleKw = "' + safeTitle + '"',
    '$timeoutMs = ' + timeoutMs,
    '$start = Get-Date',
    '$lastRect = ""',
    '$stable = 0',
    '$ready = $false',
    '',
    'while (((Get-Date) - $start).TotalMilliseconds -lt $timeoutMs) {',
    '  $p = Get-Process -Name $procName -ErrorAction SilentlyContinue |',
    '    Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } |',
    '    Select-Object -First 1',
    '  if ($p) {',
    '    $r = New-Object WaitWin+RECT',
    '    [WaitWin]::GetWindowRect($p.MainWindowHandle, [ref]$r) | Out-Null',
    '    $w = $r.Right - $r.Left; $h = $r.Bottom - $r.Top',
    '    $key = "$($r.Left),$($r.Top),$($r.Right),$($r.Bottom)"',
    '    # 标题关键词检查（未配置则跳过）',
    '    $titleOk = $true',
    '    if ($titleKw -ne "") { $titleOk = ($p.MainWindowTitle -like "*$titleKw*") }',
    '    # 过滤启动画面：宽高都要 > 200px',
    '    if ($titleOk -and $w -gt 200 -and $h -gt 200) {',
    '      if ($key -eq $lastRect) {',
    '        $stable++',
    '        if ($stable -ge 2) { $ready = $true; break }   # 连续 2 次（~1s）不变 = 稳定',
    '      } else {',
    '        $stable = 0',
    '        $lastRect = $key',
    '      }',
    '    }',
    '  }',
    '  Start-Sleep -Milliseconds 500',
    '}',
    '',
    '$elapsed = [int]((Get-Date) - $start).TotalMilliseconds',
    'if ($ready) {',
    '  Write-Host "READY after ${elapsed}ms title=$($p.MainWindowTitle)"',
    '  exit 0',
    '} else {',
    '  Write-Host "READY_TIMEOUT after ${elapsed}ms"',
    '  exit 1',
    '}'
  ].join('\n');
}

/**
 * 生成「关闭程序」PowerShell 脚本
 * Stop-Process 的 -Name 不带 .exe 后缀
 */
function buildCloseScript(procName) {
  return [
    '$procs = Get-Process -Name "' + procName + '" -ErrorAction SilentlyContinue',
    'if ($procs) {',
    '  $procs | Stop-Process -Force -ErrorAction SilentlyContinue',
    '  Write-Host "已关闭进程 ' + procName + '"',
    '} else {',
    '  Write-Host "进程不存在，无需关闭"',
    '}'
  ].join('\n');
}

/**
 * 桌面程序一键签到主入口
 *
 * 执行流程：
 *   1. 检测目标程序是否已在运行
 *      - 已运行（单实例软件重复启动会失败）→ 跳过启动，直接激活已有窗口
 *      - 未运行 → 启动 exe
 *   2. 等待程序就绪
 *      - waitMode='auto'：轮询主窗口句柄出现 + 窗口矩形稳定 + 可选标题关键词
 *      - waitMode='fixed'：固定等待 launchDelay 毫秒
 *   3. 激活窗口到前台（恢复最小化/托盘状态）
 *   4. 执行用户写的 PowerShell 自动化脚本
 *   5. （可选）执行校验脚本
 *   6. （可选）签到后自动关闭目标程序
 */
ipcMain.handle('sign:execute-desktop', async (event, {
  exePath,
  exeArgs = [],
  launchDelay = 3000,
  waitMode = 'auto',          // 'auto' = 智能等待窗口就绪；'fixed' = 固定延迟
  waitWindowTitle = '',       // 可选：窗口标题关键词（auto 模式下最精准）
  waitTimeout = 30000,        // 智能等待最长毫秒
  psScript = '',
  verifyScript = '',
  closeAfterSign = false
}) => {
  const results = [];
  let procName = '';
  let launchedFresh = false;

  // --- 步骤 1：检测进程状态，已运行则不重复启动 ---
  if (exePath) {
    if (!fs.existsSync(exePath)) {
      return { success: false, message: '可执行文件不存在：' + exePath };
    }
    const exeName = path.basename(exePath);              // Hyperdown.exe
    procName = exeName.replace(/\.exe$/i, '');            // Hyperdown

    const running = await isProcessRunning(exeName);
    if (running) {
      // 单实例软件（QQ/微信/编辑器等）二次 spawn 会立即退出，
      // 所以这里直接复用已有实例，稍后激活它的窗口
      results.push({
        step: 'launch',
        success: true,
        alreadyRunning: true,
        message: '程序已在后台运行，将激活现有窗口'
      });
    } else {
      const launchRes = await launchExe(exePath, exeArgs);
      results.push({ step: 'launch', ...launchRes });
      if (!launchRes.success) {
        return { success: false, message: '启动失败：' + launchRes.message, results };
      }
      launchedFresh = true;
    }

    // --- 步骤 2：等待程序就绪 ---
    // auto：轮询窗口句柄 + 窗口矩形稳定 + 可选标题匹配
    // fixed：固定等待 launchDelay 毫秒
    // 已在后台运行的实例也走一次 auto（通常 1~2 秒内就判定就绪）
    if (waitMode === 'auto') {
      const waitRes = await runPowerShell(
        buildWaitReadyScript(procName, waitWindowTitle, waitTimeout),
        waitTimeout + 10000
      );
      results.push({ step: 'wait', ...waitRes });
      if (waitRes.success) {
        // 解析等待耗时，例如 stdout: "READY after 4200ms title=..."
        const m = /READY after (\d+)ms/.exec(waitRes.stdout || '');
        waitRes.waitedMs = m ? parseInt(m[1]) : null;
      }
    } else if (launchedFresh && launchDelay > 0) {
      await new Promise(r => setTimeout(r, launchDelay));
      results.push({ step: 'wait', success: true, message: '固定等待 ' + launchDelay + 'ms' });
    }
  }

  // --- 步骤 3：激活窗口到前台（恢复最小化/托盘，保证 SendKeys 发送目标正确） ---
  if (procName) {
    const activateRes = await runPowerShell(buildActivateScript(procName), 10000);
    results.push({ step: 'activate', ...activateRes });
    await new Promise(r => setTimeout(r, 600));
  }

  // --- 步骤 4：执行用户自动化脚本 ---
  let psResult = null;
  if (psScript && psScript.trim()) {
    psResult = await runPowerShell(psScript);
    results.push({ step: 'automation', ...psResult });
  }

  // --- 步骤 5：执行校验脚本（可选） ---
  let verifyResult = null;
  if (verifyScript && verifyScript.trim()) {
    verifyResult = await runPowerShell(verifyScript, 15000);
    results.push({ step: 'verify', ...verifyResult });
  }

  // --- 步骤 6：签到后自动关闭目标程序 ---
  let closeResult = null;
  if (closeAfterSign && procName) {
    // 等待签到请求/界面反馈完成，再关闭
    await new Promise(r => setTimeout(r, 1500));
    closeResult = await runPowerShell(buildCloseScript(procName), 10000);
    results.push({ step: 'close', ...closeResult });
  }

  // --- 汇总结果 ---
  const success =
    (!psResult || psResult.success) &&
    (!verifyResult || verifyResult.success) &&
    (!closeResult || closeResult.success);

  const parts = [];
  const launched = results.find(r => r.step === 'launch');
  if (launched?.alreadyRunning) parts.push('已激活后台运行的程序');
  else if (exePath) parts.push('程序已启动');

  // 就绪等待结果（超时不算失败，仍尝试执行，但给出提示）
  const waitRes = results.find(r => r.step === 'wait');
  if (waitRes && waitMode === 'auto') {
    if (waitRes.success) {
      parts.push(waitRes.waitedMs != null
        ? '窗口已就绪（' + (waitRes.waitedMs / 1000).toFixed(1) + 's）'
        : '窗口已就绪');
    } else {
      parts.push('就绪检测超时，仍尝试执行');
    }
  }

  if (psScript) parts.push(psResult?.success ? '签到操作执行成功' : '脚本执行出错');
  else parts.push('未配置自动化脚本');
  if (closeResult) parts.push(closeResult.success ? '程序已自动关闭' : '关闭程序失败');

  let message = parts.join('，');
  if (!success && psResult && !psResult.success) {
    message = '脚本执行出错：' + (psResult.stderr || psResult.message || '未知错误');
  }

  return { success, message, results };
});

// UI Automation 签到（不碰鼠标，通过 Windows UIA 程序化触发按钮 Invoke）
// 适用：Wails/WebView2、Electron 等 UIA 可访问的桌面应用
// 优势：无需 PowerShell、不移动鼠标、不抢焦点、客户端自己生成安全校验

ipcMain.handle('sign:execute-uia', async (event, params) => {
  let {
    exePath,
    exeArgs = [],
    launchDelay = 3000,
    waitMode = 'auto',
    waitWindowTitle = '',
    waitTimeout = 30000,
    procName = '',
    closeAfterSign = false,
    btnKeywords = '',
    doneKeywords = '',
    successKeywords = '',
    navName = '',
    forceRelaunch = false,
    launchMinimized = false
  } = params || {};
  const results = [];
  let targetProc = procName;

  // --- 步骤 1：检测/启动目标程序 ---
  if (exePath) {
    if (!fs.existsSync(exePath)) {
      // 跨电脑迁移：记录的路径在本机不存在时，按进程名自动定位
      // （apps.json 快捷启动 / 开始菜单 / 常见安装路径）
      const resolved = resolveExePath(targetProc || procName, exePath);
      if (resolved) {
        exePath = resolved;
      } else {
        return { success: false, message: '可执行文件不存在：' + exePath + '，且未能自动定位，请在任务编辑里重新选择程序位置' };
      }
    }
    const exeName = path.basename(exePath);
    if (!targetProc) targetProc = exeName.replace(/\.exe$/i, '');

    const running = await isProcessRunning(exeName);
    if (running && forceRelaunch) {
      // 强制重启：杀掉已有进程，用特殊启动参数重新启动。
      // 用于 Electron 等需要 --force-renderer-accessibility 才能暴露完整 UIA 树的应用。
      try {
        require('child_process').execSync('taskkill /F /IM ' + exeName, { windowsHide: true, stdio: 'ignore' });
      } catch (e) {}
      await new Promise(r => setTimeout(r, 2500));
      const launchRes = await launchExe(exePath, exeArgs, { minimized: launchMinimized });
      results.push({ step: 'launch', ...launchRes, forceRelaunched: true });
      if (!launchRes.success) {
        return { success: false, message: '强制重启失败：' + launchRes.message, results };
      }
    } else if (running) {
      // P0-3: 程序已在运行，跳过 launchExe 唤起和 2s 等待
      // UIA helper（uia-checkin.exe）按 procName 找窗口，不要求窗口在前台
      // 后续 wait 步骤对已运行实例跳过固定等待；auto 模式由 PS 脚本快速确认就绪
      results.push({ step: 'launch', success: true, alreadyRunning: true, message: '程序已在运行，直接复用' });
    } else if (targetProc === 'Hyperdown') {
      // Hyperdown 未运行：最小化启动后继续签到
      // （CDP 静默签到失败时的回退路线；CDP 已启动则走上面的 alreadyRunning 分支）
      // WebView2 需 --force-renderer-accessibility 才能暴露完整 UIA 树供 helper 查找按钮
      const hdEnv = Object.assign({}, process.env, {
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--force-renderer-accessibility'
      });
      const launchRes = await launchExe(exePath, exeArgs, { minimized: true, env: hdEnv });
      results.push({ step: 'launch', ...launchRes, autoLaunched: true });
      if (!launchRes.success) {
        return { success: false, message: '启动 Hyperdown 失败：' + launchRes.message, results };
      }
    } else {
      const launchRes = await launchExe(exePath, exeArgs, { minimized: launchMinimized });
      results.push({ step: 'launch', ...launchRes });
      if (!launchRes.success) {
        return { success: false, message: '启动失败：' + launchRes.message, results };
      }
    }

    // --- 步骤 2：等待程序就绪 ---
    const _uiaAlreadyRunning = results.some(r => r.step === 'launch' && r.alreadyRunning);
    if (_uiaAlreadyRunning && waitMode !== 'auto') {
      // P0-3: 已运行实例跳过固定等待（程序已就绪）
      results.push({ step: 'wait', success: true, message: '已运行，跳过等待' });
    } else if (waitMode === 'auto') {
      const waitRes = await runPowerShell(
        buildWaitReadyScript(targetProc, waitWindowTitle, waitTimeout),
        waitTimeout + 10000
      );
      results.push({ step: 'wait', ...waitRes });
    } else {
      await new Promise(r => setTimeout(r, launchDelay));
      results.push({ step: 'wait', success: true, message: '固定等待 ' + launchDelay + 'ms' });
    }
  }

  if (!targetProc) {
    return { success: false, message: '未指定目标进程名，且无法从 exePath 推导', results };
  }

  // --- 步骤 3：运行 UIA 签到 helper ---
  const helperPath = path.join(DATA_DIR, 'uia', 'uia-checkin.exe');
  if (!fs.existsSync(helperPath)) {
    return { success: false, message: 'UIA helper 不存在：' + helperPath, results };
  }

  const uiaResult = await new Promise((resolve) => {
    try {
      const { execFile } = require('child_process');
      const uiaArgs = [
        targetProc,
        btnKeywords || '签到|打卡',
        doneKeywords || '已签',
        successKeywords || '签到成功|今日已签|已签到|领取成功|已领取',
        navName || ''
      ];
      const child = execFile(helperPath, uiaArgs, {
        timeout: 60000,
        windowsHide: true,
        maxBuffer: 1024 * 1024
      }, (err, stdout, stderr) => {
        if (err && err.killed) {
          resolve({ success: false, message: 'UIA helper 执行超时（60s）' });
          return;
        }
        const out = (stdout || '').trim();
        try {
          const parsed = JSON.parse(out);
          resolve(parsed);
        } catch (e) {
          resolve({ success: false, message: 'UIA helper 输出解析失败: ' + out.slice(0, 200) });
        }
      });
    } catch (err) {
      resolve({ success: false, message: '启动 UIA helper 失败: ' + err.message });
    }
  });

  results.push({ step: 'uia-checkin', ...uiaResult });

  // --- 步骤 4：签到后自动关闭目标程序 ---
  if (closeAfterSign && exePath) {
    await new Promise(r => setTimeout(r, 1500));
    const closeRes = await runPowerShell(buildCloseScript(targetProc), 10000);
    results.push({ step: 'close', ...closeRes });
  }

  const success = uiaResult.success && results.every(r => r.step !== 'close' || r.success);
  const parts = [];
  const launched = results.find(r => r.step === 'launch');
  if (launched?.alreadyRunning) parts.push('程序已在运行');
  else if (exePath) parts.push('程序已启动');
  let uiaMsg = uiaResult.message || (uiaResult.success ? '签到成功' : '签到失败');
  // Hyperdown 已运行但 UIA 失败：WebView2 可能未开启辅助功能，提示关闭重试
  if (!success && targetProc === 'Hyperdown' && launched && launched.alreadyRunning) {
    uiaMsg += '（请关闭 Hyperdown 后重试，签到将以辅助功能模式启动）';
  }
  parts.push(uiaMsg);

  return { success, message: parts.join('，'), results };
});

// 坐标拾取器（全屏透明置顶窗口，鼠标点哪就抓哪个屏幕坐标）

let pickerWindow = null;

/**
 * 创建全屏透明拾取窗口
 * 机制：
 *   1. 创建一个无边框、透明、置顶的全屏 BrowserWindow
 *   2. 加载 picker.html（十字线 + 实时坐标显示）
 *   3. 用户点击左键 → 渲染进程发 picker:confirm →
 *      主进程用 screen.getCursorScreenPoint() 取【物理鼠标位置】
 *      （比渲染层的 clientX 更准，天然适配多显示器）
 *   4. ESC / 右键 → picker:cancel
 */
function createPickerWindow() {
  if (pickerWindow && !pickerWindow.isDestroyed()) {
    pickerWindow.focus();
    return pickerWindow;
  }

  // 计算所有显示器组成的「虚拟屏幕」总区域
  // （多显示器时副屏可能在主屏左侧/上方，坐标为负，必须取并集）
  // 注意：不能用 fullscreen:true —— Windows 上 fullscreen + transparent
  // 组合会导致窗口只铺满主窗口大小而非整个屏幕。
  const displays = screen.getAllDisplays();
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  displays.forEach(d => {
    minX = Math.min(minX, d.bounds.x);
    minY = Math.min(minY, d.bounds.y);
    maxX = Math.max(maxX, d.bounds.x + d.bounds.width);
    maxY = Math.max(maxY, d.bounds.y + d.bounds.height);
  });

  pickerWindow = new BrowserWindow({
    frame: false,
    transparent: true,
    x: minX,
    y: minY,
    width: maxX - minX,
    height: maxY - minY,
    show: false,                 // 加载完成后再显示，避免闪烁
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    enableLargerThanScreen: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  // screen-saver 层级：盖过所有普通窗口（包括目标程序）
  pickerWindow.setAlwaysOnTop(true, 'screen-saver');
  pickerWindow.loadFile(path.join(__dirname, 'picker.html'));

  pickerWindow.on('closed', () => { pickerWindow = null; });

  return pickerWindow;
}

ipcMain.handle('sign:pick-coordinate', async () => {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      ipcMain.removeListener('picker:confirm', onConfirm);
      ipcMain.removeListener('picker:cancel', onCancel);
      if (pickerWindow && !pickerWindow.isDestroyed()) {
        pickerWindow.close();
        pickerWindow = null;
      }
      resolve(result);
    };

    // 左键确认：坐标以主进程 screen API 为准（多显示器/DPI 更可靠）
    const onConfirm = () => {
      // getCursorScreenPoint 返回 DIP（与分辨率无关的逻辑坐标），
      // 而 PowerShell 里 SetProcessDPIAware() 后的 SetCursorPos
      // 使用【物理像素】，125%/150% 缩放屏下两者不一致，必须转换。
      const dip = screen.getCursorScreenPoint();
      const disp = screen.getDisplayNearestPoint(dip);
      const sf = (disp && disp.scaleFactor) || 1;
      finish({
        success: true,
        x: Math.round(dip.x * sf),   // 物理像素（写入 PowerShell 脚本）
        y: Math.round(dip.y * sf),
        dipX: dip.x, dipY: dip.y,   // DIP 坐标（调试参考）
        scaleFactor: sf
      });
    };
    const onCancel = () => {
      finish({ success: false, cancelled: true });
    };

    ipcMain.on('picker:confirm', onConfirm);
    ipcMain.on('picker:cancel', onCancel);

    const win = createPickerWindow();
    let shown = false;
    const forceShow = () => {
      if (shown) return;
      shown = true;
      if (win && !win.isDestroyed()) {
        win.show();
        win.focus();
      }
    };
    win.webContents.once('did-finish-load', forceShow);
    // 加载失败兜底：preload/asar 加载异常时页面脚本未绑定，用户无法点击/ESC，
    // 直接按取消处理，避免透明置顶窗口"隐形盖屏"锁死整个桌面
    win.webContents.once('did-fail-load', (e, errorCode, errorDescription) => {
      console.error('[picker] 加载失败:', errorCode, errorDescription);
      finish({ success: false, cancelled: true });
    });
    // 超时兜底：3 秒内无论加载结果如何都强制 show，防止 did-finish-load 静默不触发
    setTimeout(forceShow, 3000);
    // 兜底：窗口被意外关闭（如 Alt+F4）时按取消处理
    win.on('closed', () => finish({ success: false, cancelled: true }));
  });
});

/**
 * 获取内置 PowerShell 脚本模板（给前端下拉选择用）
 */
ipcMain.handle('sign:ps-templates', async () => {
  return [
    {
      id: 'activate-sendkeys',
      name: '激活窗口 + 发送按键',
      desc: '先把目标程序窗口设为前台，再发送一个或多个按键（如 Alt+S）',
      script: [
        'Add-Type -AssemblyName System.Windows.Forms',
        '# 把引号里的窗口标题改成你程序的标题（窗口上显示的名字）',
        '$wshell = New-Object -ComObject WScript.Shell',
        '$wshell.AppActivate("窗口标题")  # ← 改成你的程序窗口标题',
        'Start-Sleep -Milliseconds 300',
        '# 发送按键：^ = Ctrl, ! = Alt, + = Shift, {ENTER} = 回车',
        '# 例如：发送 Alt+S 然后回车',
        '[System.Windows.Forms.SendKeys]::SendWait("!s")',
        'Start-Sleep -Milliseconds 200',
        '[System.Windows.Forms.SendKeys]::SendWait("{ENTER}")',
        'Write-Host "按键已发送"'
      ].join('\n')
    },
    {
      id: 'coordinate-click',
      name: '精确坐标点击',
      desc: '用 user32.dll 在指定屏幕坐标点击（坐标用「拾取屏幕坐标」按钮抓取，含高 DPI 适配）',
      script: [
        '# === 高 DPI 适配：防止 125%/150% 缩放屏坐标偏移 ===',
        'Add-Type @"',
        'using System;',
        'using System.Runtime.InteropServices;',
        'public class Mouse {',
        '  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();',
        '  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);',
        '  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);',
        '}',
        '"@',
        '[Mouse]::SetProcessDPIAware() | Out-Null',
        '',
        '# === 可选：先激活目标程序窗口（把引号里改成窗口标题）===',
        '# $wshell = New-Object -ComObject WScript.Shell',
        '# $wshell.AppActivate("窗口标题")',
        '# Start-Sleep -Milliseconds 500',
        '',
        '# === 坐标：用表单里的「拾取屏幕坐标」按钮自动抓取（物理像素，已按缩放转换）===',
        '$x = 500; $y = 300',
        '[Mouse]::SetCursorPos($x, $y)',
        'Start-Sleep -Milliseconds 200',
        '[Mouse]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)  # 左键按下',
        '[Mouse]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)  # 左键抬起',
        'Write-Host "已点击 ($x, $y)"'
      ].join('\n')
    },
    {
      id: 'shortcut',
      name: '发送快捷键组合',
      desc: '直接发送快捷键，不关心窗口激活（适合窗口已经在前台的情况）',
      script: [
        'Add-Type -AssemblyName System.Windows.Forms',
        '# 把引号里改成你要发送的快捷键组合',
        '# 语法：^ = Ctrl, ! = Alt, + = Shift, # = Win',
        '# 示例：Ctrl+Alt+S  → "^!s"',
        '# 示例：Ctrl+N      → "^n"',
        '[System.Windows.Forms.SendKeys]::SendWait("^!s")',
        'Write-Host "快捷键已发送"'
      ].join('\n')
    }
  ];
});

// 应用生命周期

// 当 Electron 初始化完成后创建窗口，并确保数据目录存在
/**
 * 构建中文应用菜单（替换 Electron 默认的 File/Edit/View/Window 英文菜单）
 * label 用中文，role 保留原有功能与快捷键
 */
function buildChineseMenu() {
  const template = [
    {
      label: '文件',
      submenu: [
        { role: 'quit', label: '退出' }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'pasteAndMatchStyle', label: '粘贴并匹配样式' },
        { role: 'delete', label: '删除' },
        { type: 'separator' },
        { role: 'selectAll', label: '全选' }
      ]
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'forceReload', label: '强制重新加载' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '重置缩放' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' }
      ]
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'maximize', label: '最大化' },
        { role: 'close', label: '关闭窗口' }
      ]
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '关于',
          click: () => {
            dialog.showMessageBox({
              type: 'info',
              title: '关于',
              message: '软件自动签到',
              detail: '软件自动签到桌面应用'
            });
          }
        }
      ]
    }
  ];
  return Menu.buildFromTemplate(template);
}

// 单实例锁 + 外部协议拦截（bytedance:// 等）
// 抖音网页触发 bytedance:// 唤起 PC 客户端时，Windows 没有直接拦截外部协议的事件，
// 官方推荐方式：把协议注册给本应用，触发时由 second-instance 接收并静默忽略，
// Chromium 见有处理程序就不再弹"没有应用可打开此链接"提示

// 需要静默拦截的外部协议列表
const BLOCKED_PROTOCOLS = ['bytedance', 'snssdk', 'aweme'];

// 单实例锁：确保只运行一个实例，bytedance:// 触发时走 second-instance 而非新窗口
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  // 第二实例启动时（bytedance:// 触发），检查命令行参数，静默忽略外部协议调用
  app.on('second-instance', (event, commandLine, workingDirectory) => {
    const hasBlocked = commandLine.some((arg) =>
      BLOCKED_PROTOCOLS.some((p) => arg.startsWith(p + '://'))
    );
    if (hasBlocked) return; // 静默忽略，不开新窗口
    showMainWindow();       // 非协议调用（双击图标），聚焦主窗口
  });
}

// ======================== 跨电脑：exe 路径自动定位 ========================

/**
 * 解析 .lnk 快捷方式指向的真实 exe 路径（PowerShell WScript.Shell，同步 5s 超时）
 * @param {string} lnkPath .lnk 文件完整路径
 * @returns {string|null} 目标 exe 路径（存在才返回），失败返回 null
 */
function resolveLnkTarget(lnkPath) {
  try {
    const { execFileSync } = require('child_process');
    const safe = lnkPath.replace(/'/g, "''");
    const out = execFileSync('powershell.exe',
      ['-NoProfile', '-Command', `(New-Object -ComObject WScript.Shell).CreateShortcut('${safe}').TargetPath`],
      { windowsHide: true, timeout: 5000, encoding: 'utf-8' });
    const target = (out || '').trim().split(/\r?\n/)[0].trim();
    if (target && fs.existsSync(target)) return target;
    return null;
  } catch (e) { return null; }
}

/**
 * 递归扫描开始菜单目录，找 <name>.exe 或 <name>.lnk（.lnk 解析为真实 exe）
 * @param {string} dir 起始目录
 * @param {string} name 程序名（不带 .exe）
 * @param {number} depth 最大递归深度
 * @returns {string|null} 找到的 exe 路径，找不到返回 null
 */
function scanShortcutForExe(dir, name, depth) {
  if (depth < 0 || !dir) return null;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return null; }
  const lower = name.toLowerCase();
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isFile()) {
      const base = ent.name.toLowerCase();
      if (base === lower + '.exe' && fs.existsSync(full)) return full;
      if (base === lower + '.lnk') {
        const t = resolveLnkTarget(full);
        if (t) return t;
      }
    } else if (ent.isDirectory()) {
      const r = scanShortcutForExe(full, name, depth - 1);
      if (r) return r;
    }
  }
  return null;
}

/**
 * 自动定位可执行文件路径（跨电脑迁移核心：任务里记录的路径在新机器不存在时调用）
 * 查找顺序：
 *   ① 已记录的 exePath 仍存在 → 直接用
 *   ② apps.json 快捷启动里同名项（.exe 直接用，.lnk 解析目标）
 *   ③ 开始菜单 .lnk / .exe 递归扫描
 *   ④ 常见安装路径候选
 * @param {string} procName 进程名（不带 .exe，如 Hyperdown）
 * @param {string} exePath 任务里记录的路径（可能不存在）
 * @returns {string|null} 找到的 exe 完整路径，找不到返回 null
 */
function resolveExePath(procName, exePath) {
  if (exePath && fs.existsSync(exePath)) return exePath;
  const name = (procName || '').trim();
  if (!name) return null;
  const lowerName = name.toLowerCase();

  // ② apps.json 快捷启动里同名项
  try {
    const apps = readData('apps.json');
    if (Array.isArray(apps)) {
      for (const a of apps) {
        if (!a || !a.path) continue;
        const base = path.basename(a.path).toLowerCase();
        const matchByName = a.name && String(a.name).toLowerCase().indexOf(lowerName) >= 0;
        const matchByBase = base === lowerName + '.exe';
        if (matchByName || matchByBase) {
          if (a.path.toLowerCase().endsWith('.exe') && fs.existsSync(a.path)) return a.path;
          if (a.path.toLowerCase().endsWith('.lnk')) {
            const t = resolveLnkTarget(a.path);
            if (t) return t;
          }
        }
      }
    }
  } catch (e) {}

  // ③ 开始菜单递归扫描
  const startMenus = [
    path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    path.join('C:', 'ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs')
  ];
  for (const root of startMenus) {
    const found = scanShortcutForExe(root, name, 3);
    if (found) return found;
  }

  // ④ 常见安装路径候选
  const candidates = [
    path.join(process.env.LOCALAPPDATA || '', 'Programs', name, name + '.exe'),
    path.join('C:', 'Program Files', name, name + '.exe'),
    path.join('C:', 'Program Files (x86)', name, name + '.exe'),
    path.join('D:', 'Program Files', name, name + '.exe'),
    path.join('D:', name, name + '.exe'),
    path.join('D:', 'DDL', name, name + '.exe'),
    path.join('E:', name, name + '.exe')
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

// ======================== 定时自动签到调度器 ========================

/**
 * 每天到点自动触发所有未签任务：主进程 node-schedule 定时 → 通知渲染进程执行 Sign._signAll()
 * 设计：签到逻辑全部在渲染进程 sign.js，主进程不重复实现，只负责"到点喊一声"。
 *       配合「关闭后继续后台运行」，窗口隐藏时渲染进程仍存活，可正常触发。
 */
const signScheduler = { job: null };

function startSignScheduler() {
  if (!scheduleLib) return;
  stopSignScheduler();
  const conf = readData('sign-schedule.json');
  if (!conf || !conf.enabled || !conf.time) return;
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(conf.time).trim());
  if (!m) { console.warn('[签到调度] 时间格式非法，已忽略:', conf.time); return; }
  const hour = parseInt(m[1], 10);
  const minute = parseInt(m[2], 10);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return;
  const cron = `${minute} ${hour} * * *`;
  signScheduler.job = scheduleLib.scheduleJob(cron, () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      console.log('[签到调度] 主窗口未就绪，跳过本次定时签到');
      return;
    }
    const tasks = readData('sign-tasks.json');
    const today = localDateStr();
    const pending = Array.isArray(tasks) ? tasks.filter(t => t.lastSignDate !== today) : [];
    if (pending.length === 0) {
      console.log('[签到调度] 今日全部已签，跳过');
      return;
    }
    console.log(`[签到调度] 到点触发，${pending.length} 个任务待签`);
    mainWindow.webContents.send('sign:auto-trigger');
  });
  console.log(`[签到调度] 已启动，每天 ${conf.time} 自动签到`);
}

function stopSignScheduler() {
  if (signScheduler.job) {
    signScheduler.job.cancel();
    signScheduler.job = null;
  }
}

/**
 * 华为云成长中心登录态保活：定期后台静默加载 grow 页面刷新 session
 * - 会话仍有效：顺手把最新 Cookie 落盘（会话级 Cookie 需要手动持久化）
 * - 会话已失效：用保存的票据静默续期，不打扰用户
 * 华为云网页会话通常只能活几小时，所以保活间隔从 4 小时缩短到 1 小时。
 */
let hwKeepAliveTimer = null;
function startHwGrowKeepAlive() {
  if (hwKeepAliveTimer) clearInterval(hwKeepAliveTimer);
  const doKeepAlive = async () => {
    try {
      const tasks = readData('sign-tasks.json');
      const hw = (Array.isArray(tasks) ? tasks : []).find((t) => t && t.taskType === 'hwgrow');
      if (!hw) return;
      const win = new BrowserWindow({ show: false, webPreferences: { session: getSignSession(), contextIsolation: true, nodeIntegration: false } });
      try {
        await win.loadURL(HW_GROW_URL);
        await new Promise((r) => setTimeout(r, 1500));
        const finalUrl = win.webContents.getURL();
        if (finalUrl.includes('developer.huaweicloud.com/grow')) {
          await _hwSaveSessionCookies();
        } else if (await _hwTrySilentRenew()) {
          console.log('[华为云保活] 登录态已过期，已用票据静默续期');
        }
      } finally {
        if (!win.isDestroyed()) win.destroy();
      }
    } catch (e) {}
  };
  doKeepAlive();
  hwKeepAliveTimer = setInterval(doKeepAlive, 60 * 60 * 1000);
}

// 定时签到配置读写 + exe 路径定位 IPC
ipcMain.handle('sign:schedule-get', async () => {
  return readData('sign-schedule.json');
});

ipcMain.handle('sign:schedule-set', async (event, conf) => {
  const next = {
    enabled: !!(conf && conf.enabled),
    time: (conf && conf.time) || '09:00'
  };
  writeData('sign-schedule.json', next);
  startSignScheduler();
  return { success: true, value: next };
});

/**
 * 记录一次签到结果：写入 data/sign-log.json（最新在前，最多保留 500 条）。
 * 失败时发 Windows 系统通知，同一任务同一天只通知一次（启动补签 + 定点签到可能重复触发）。
 */
ipcMain.handle('sign:log-result', async (event, entry) => {
  try {
    const logs = readData('sign-log.json');
    const list = Array.isArray(logs) ? logs.slice(0, 499) : [];
    const date = localDateStr();
    const time = new Date().toTimeString().slice(0, 8);
    const taskId = (entry && entry.taskId) || '';
    const taskName = (entry && entry.taskName) || '未命名任务';
    const success = !!(entry && entry.success);
    const message = String((entry && entry.message) || '');
    const hadFailureToday = list.some((x) => x && !x.success && x.taskId === taskId && x.date === date);
    list.unshift({ date, time, taskId, taskName, success, message });
    writeData('sign-log.json', list);
    if (!success && !hadFailureToday && Notification.isSupported()) {
      new Notification({
        title: `签到失败：${taskName}`,
        body: message.slice(0, 120) || '打开软件自动签到查看签到记录',
        silent: false
      }).show();
    }
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('sign:resolve-exe', async (event, { procName, exePath }) => {
  const found = resolveExePath(procName, exePath);
  return { found: !!found, path: found || '' };
});

/**
 * 自动检测 Hyperdown 安装并预置 UIA 签到任务（开箱即用）
 * 扫描常见安装路径，找到且尚无对应任务时自动添加一条 UIA 签到任务
 */
function autoDetectHyperdownSignTask() {
  try {
    const tasks = readData('sign-tasks.json');
    // 用户删除过该自动预置任务 → 永不再自动补回
    const removed = readData('sign-removed.json');
    if (Array.isArray(removed) && removed.includes('sign-hyperdown-auto')) {
      return;
    }
    // 已有 Hyperdown UIA 任务则跳过
    if (Array.isArray(tasks) && tasks.some(t => t.taskType === 'uia' && t.name && t.name.indexOf('Hyperdown') >= 0)) {
      return;
    }

    // 常见安装路径（按优先级排列）
    const candidates = [
      'D:\\DDL\\Hyperdown\\Hyperdown.exe',
      'C:\\Program Files\\Hyperdown\\Hyperdown.exe',
      'C:\\Program Files (x86)\\Hyperdown\\Hyperdown.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Hyperdown', 'Hyperdown.exe'),
      path.join(process.env.APPDATA || '', 'Hyperdown', 'Hyperdown.exe'),
      'D:\\Hyperdown\\Hyperdown.exe',
      'E:\\Hyperdown\\Hyperdown.exe'
    ];

    let foundPath = null;
    for (const p of candidates) {
      if (p && fs.existsSync(p)) { foundPath = p; break; }
    }
    if (!foundPath) return;

    const newTask = {
      id: 'sign-hyperdown-auto',
      taskType: 'uia',
      name: 'Hyperdown 签到',
      exePath: foundPath,
      procName: 'Hyperdown',
      closeAfterSign: false,
      lastSignDate: null
    };

    const updated = Array.isArray(tasks) ? [...tasks, newTask] : [newTask];
    writeData('sign-tasks.json', updated);
    console.log('[签到] 自动检测到 Hyperdown，已预置 UIA 签到任务:', foundPath);
  } catch (e) {
    console.warn('[签到] Hyperdown 自动检测失败:', e.message);
  }
}

/**
 * 自动检测 WorkBuddy 安装并预置 UIA 签到任务（开箱即用）
 * WorkBuddy 首页有"立即领取"按钮，点击后领取每日积分奖励
 */
function autoDetectWorkBuddySignTask() {
  try {
    const tasks = readData('sign-tasks.json');
    // 用户删除过该自动预置任务 → 永不再自动补回
    const removed = readData('sign-removed.json');
    if (Array.isArray(removed) && removed.includes('sign-workbuddy-auto')) {
      return;
    }
    // 已有 WorkBuddy 任务（uia 或 workbuddy 类型）则跳过，避免重复添加
    if (Array.isArray(tasks) && tasks.some(t =>
      (t && t.taskType === 'workbuddy') ||
      (t && t.taskType === 'uia' && t.name && t.name.toLowerCase().indexOf('workbuddy') >= 0)
    )) {
      return;
    }

    const candidates = [
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddy', 'WorkBuddy.exe'),
      'C:\\Program Files\\WorkBuddy\\WorkBuddy.exe',
      'C:\\Program Files (x86)\\WorkBuddy\\WorkBuddy.exe',
      'D:\\Program Files\\WorkBuddy\\WorkBuddy.exe'
    ];

    let foundPath = null;
    for (const p of candidates) {
      if (p && fs.existsSync(p)) { foundPath = p; break; }
    }
    if (!foundPath) return;

    const newTask = {
      id: 'sign-workbuddy-auto',
      taskType: 'uia',
      name: 'WorkBuddy 领取积分',
      exePath: foundPath,
      procName: 'WorkBuddy',
      closeAfterSign: false,
      btnKeywords: '立即领取',
      doneKeywords: '已领取',
      successKeywords: '领取成功|已领取',
      navName: '',
      lastSignDate: null
    };

    const updated = Array.isArray(tasks) ? [...tasks, newTask] : [newTask];
    writeData('sign-tasks.json', updated);
    console.log('[签到] 自动检测到 WorkBuddy，已预置 UIA 签到任务:', foundPath);
  } catch (e) {
    console.warn('[签到] WorkBuddy 自动检测失败:', e.message);
  }
}

app.whenReady().then(async () => {
  // Windows 通知需要明确的 AppUserModelID（开发模式 electron.exe 默认 ID 不归属本应用）
  if (process.platform === 'win32') {
    try { app.setAppUserModelId('com.jiaogongtai.workbench'); } catch (e) {}
  }

  // 注册外部协议给本应用，使 bytedance:// 等不再弹"没有应用"提示
  // 注意：开发模式下 process.execPath 是 electron.exe，若不传 args，协议触发时
  // electron.exe 会把协议 URL 当作应用路径加载 → "Error launching app"。
  // 必须传 [__dirname] 让命令变为 electron.exe <appDir> <protocol-url>，
  // electron.exe 先加载 appDir，协议 URL 走 second-instance 静默忽略。
  // 打包后 process.execPath 是应用 exe，直接注册即可。
  if (!app.isPackaged) {
    // 清理旧版本（无 args）残留的注册表项，避免协议触发时仍走旧的错误命令
    BLOCKED_PROTOCOLS.forEach((p) => {
      try { app.removeAsDefaultProtocolClient(p); } catch (e) {}
    });
  }
  BLOCKED_PROTOCOLS.forEach((p) => {
    try {
      if (app.isPackaged) {
        app.setAsDefaultProtocolClient(p);
      } else {
        app.setAsDefaultProtocolClient(p, process.execPath, [path.join(__dirname)]);
      }
    } catch (e) { console.warn('注册协议失败:', p, e.message); }
  });
  initDataDir();

  // 自动检测 Hyperdown / WorkBuddy 安装并预置 UIA 签到任务（开箱即用）
  // 延后到主窗口创建后再执行，避免磁盘扫描阻塞窗口首次显示
  setImmediate(() => {
    autoDetectHyperdownSignTask();
    autoDetectWorkBuddySignTask();
  });

  // 必应国际版：默认 session 加请求拦截，尽量打开国际版而非中国版(cn.bing.com)
  // 1) 主框架导航到 cn.bing.com 时改写回国际版 URL（对抗中国 IP 的 302 重定向）
  // 2) bing.com 请求加 Accept-Language: en-US，影响地域判断
  // 说明：若 Bing 服务器无视 cc=US 仍强制重定向，Chromium 会在多次重定向后报错而非无限循环
  const BING_INTL_URL = 'https://www.bing.com/?setmkt=en-US&setlang=en-US&cc=US';
  const bingSession = session.defaultSession;
  // 把默认 session 的 User-Agent 改为纯 Chrome UA（去掉 Electron 字样），
  // 避免 Bing 等站点识别为自动化工具触发人机验证(CAPTCHA)
  const chromeVer = process.versions.chrome || '130.0.0.0';
  bingSession.setUserAgent(
    `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer} Safari/537.36`
  );
  bingSession.webRequest.onBeforeRequest(
    { urls: ['https://cn.bing.com/*', 'http://cn.bing.com/*'] },
    (details, callback) => {
      if (details.resourceType === 'mainFrame') {
        // 保留原路径和查询参数（如搜索词 ?q=xxx），只把 cn.bing.com 换成 www.bing.com 并加国际版标记。
        // 避免粗暴改写回首页导致搜索词丢失、搜索后跳回首页。
        try {
          const u = new URL(details.url);
          u.hostname = 'www.bing.com';
          u.protocol = 'https:';
          u.searchParams.set('setmkt', 'en-US');
          u.searchParams.set('setlang', 'en-US');
          u.searchParams.set('cc', 'US');
          callback({ redirectURL: u.toString() });
        } catch (e) {
          callback({ redirectURL: BING_INTL_URL });
        }
        return;
      }
      callback({});
    }
  );
  bingSession.webRequest.onBeforeSendHeaders(
    { urls: ['https://*.bing.com/*', 'http://*.bing.com/*'] },
    (details, callback) => {
      const headers = Object.assign({}, details.requestHeaders);
      headers['Accept-Language'] = 'en-US,en;q=0.9';
      callback({ requestHeaders: headers });
    }
  );

  // 读取「关闭后继续后台运行」持久化状态
  const bgConf = readData('bg-run.json');
  backgroundRun = !!(bgConf && bgConf.enabled);
  Menu.setApplicationMenu(buildChineseMenu());
  createWindow();
  createTray();

  // 启动定时自动签到调度器（按 sign-schedule.json 配置，每天到点触发）
  startSignScheduler();

  // 回填上次退出时保存的签到 Cookie（含会话级 Cookie），实现「登录一次，重启免登录」
  await _hwRestoreSessionCookies();

  // 华为云成长中心登录态保活（定期后台静默刷新 session，减少签到时登录态失效）
  startHwGrowKeepAlive();

  // macOS 上点击 Dock 图标且没有窗口时，重新创建窗口（其他平台不触发）
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

// 真正退出前放行 close 拦截（托盘退出 / 菜单退出 / 系统退出都会触发）
app.on('before-quit', () => {
  quitting = true;
  // 退出前尽力再落盘一次签到 Cookie（会话级 Cookie 不会自动持久化）
  _hwSaveSessionCookies();
  // 清理注册的外部协议（避免注册表残留）
  // 注册时传了 args，清理时也必须传相同 args 才能匹配注册表项
  BLOCKED_PROTOCOLS.forEach((p) => {
    try {
      if (app.isPackaged) {
        app.removeAsDefaultProtocolClient(p);
      } else {
        app.removeAsDefaultProtocolClient(p, process.execPath, [path.join(__dirname)]);
      }
    } catch (e) {}
  });
});

// 所有窗口都关闭时退出应用（Windows / Linux 惯例；macOS 例外）
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});