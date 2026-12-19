// preload.js —— 预加载脚本（安全桥接层）
// 职责：
//   在隔离的上下文中，通过 contextBridge 向渲染进程暴露一组「白名单」API，
//   渲染进程只能通过这些 API 调用主进程，无法直接触碰 Node / Electron 能力。

const { contextBridge, ipcRenderer } = require('electron');

// 暴露到渲染进程 window.workbench 对象上的安全 API
contextBridge.exposeInMainWorld('workbench', {
  /**
   * 启动本地软件
   * @param {string} exePath 软件的可执行文件路径或命令名
   * @returns {Promise<{success: boolean, message: string}>} 启动结果
   */
  launchApp: (exePath) => ipcRenderer.invoke('launch-app', exePath),

  /**
   * 打开本地文件或文件夹（交给系统默认程序处理）
   * @param {string} targetPath 文件 / 文件夹路径
   * @returns {Promise<{success: boolean, message: string}>} 打开结果
   */
  openPath: (targetPath) => ipcRenderer.invoke('open-path', targetPath),

  /**
   * 打开外部网页链接（交给系统默认浏览器）
   * @param {string} url 目标网址
   * @returns {Promise<{success: boolean, message: string}>} 打开结果
   */
  openUrl: (url) => ipcRenderer.invoke('open-url', url),

  /**
   * 保存抖音 webview 截图（PNG）到 data/screenshots/ 并在文件管理器中定位
   * @param {string} dataUrl 截图的 data URL（data:image/png;base64,...）
   * @returns {Promise<{success: boolean, filename?: string, message?: string}>}
   */
  saveScreenshot: (dataUrl) => ipcRenderer.invoke('douyin:save-screenshot', dataUrl),

  /**
   * 用系统浏览器（Edge/Chrome/默认）打开指定 URL
   * @param {{browser: 'edge'|'chrome'|'default', url: string}} params
   * @returns {Promise<{success: boolean, name?: string, message?: string}>}
   */
  openInBrowser: (params) => ipcRenderer.invoke('browser:open-in', params),

  /**
   * 弹出系统文件选择对话框，让用户选择文件或文件夹
   * @param {'file'|'folder'} kind 选择类型：'folder' 选文件夹，其它选文件
   * @returns {Promise<{canceled: boolean, path?: string}>} 选择结果
   */
  selectPath: (kind) => ipcRenderer.invoke('select-path', kind),

  /**
   * 选择本地图片作为快捷方式图标（弹出对话框并转成 data URL）
   * @returns {Promise<{canceled: boolean, path?: string, success?: boolean, dataUrl?: string, message?: string}>}
   */
  selectImage: (hintPath) => ipcRenderer.invoke('select-image', hintPath),

  /**
   * 读取文件关联图标（默认用于 .exe 软件图标）
   * @param {string} filePath 文件完整路径
   * @returns {Promise<string>} PNG 图标的 data URL，失败时为空字符串
   */
  getFileIcon: (filePath) => ipcRenderer.invoke('get-file-icon', filePath),

  /**
   * 获取网页快捷方式的默认图标（网站 Favicon）
   * @param {string} url 目标网址
   * @returns {Promise<string>} favicon 的 data URL，失败时为空字符串
   */
  getWebFavicon: (url) => ipcRenderer.invoke('get-web-favicon', url),

  /**
   * 扫描系统已安装软件（开始菜单 .lnk + 卸载注册表，合并去重）
   * @returns {Promise<{success: boolean, apps: Array<{name: string, path: string}>, message?: string}>}
   */
  scanInstalledApps: () => ipcRenderer.invoke('scan-installed-apps'),

  // ======================== 设置 ========================

  /**
   * 读取开机自启动状态
   * @returns {Promise<boolean>} true 表示已开启
   */
  getAutoStart: () => ipcRenderer.invoke('settings:get-autostart'),

  /**
   * 设置开机自启动
   * @param {boolean} enabled true 开启 / false 关闭
   * @returns {Promise<boolean>} 设置后的实际状态
   */
  setAutoStart: (enabled) => ipcRenderer.invoke('settings:set-autostart', enabled),

  /**
   * 读取「关闭后继续后台运行」状态
   * @returns {Promise<boolean>} true 表示已开启
   */
  getBackgroundRun: () => ipcRenderer.invoke('settings:get-background'),

  /**
   * 设置「关闭后继续后台运行」
   * @param {boolean} enabled true 开启 / false 关闭
   * @returns {Promise<{success: boolean, value?: boolean, message?: string}>}
   */
  setBackgroundRun: (enabled) => ipcRenderer.invoke('settings:set-background', enabled),

  /**
   * 订阅主进程后台运行提示（如「已最小化到系统托盘」）
   * @param {(message: string) => void} callback 收到提示时回调
   */
  onBackgroundNotice: (callback) => ipcRenderer.on('bg-notice', (event, message) => callback(message)),

  /**
   * 读取某个数据文件的内容
   * @param {string} filename 数据文件名（如 'apps.json'）
   * @returns {Promise<*>} 文件解析后的数据
   */
  readData: (filename) => ipcRenderer.invoke('data:read', filename),

  /**
   * 写入某个数据文件
   * @param {string} filename 数据文件名
   * @param {*} data 要写入的数据
   * @returns {Promise<{success: boolean, message?: string}>} 写入结果
   */
  writeData: (filename, data) => ipcRenderer.invoke('data:write', filename, data),

  // ======================== 一键签到 ========================

  /**
   * 显示/隐藏签到专用 BrowserWindow（用户手动登录一次，cookie 持久化）
   * @param {{ taskId: string, url: string }} params
   * @returns {Promise<{success: boolean, visible?: boolean, message?: string}>}
   */
  toggleSignWindow: (params) => ipcRenderer.invoke('sign:toggle-window', params),

  /**
   * 执行签到自动化脚本（executeJavaScript 注入）
   * @param {{ taskId: string, url?: string, buttonSelector?: string, successText?: string }} params
   * @returns {Promise<{success: boolean, clicked?: boolean, message?: string, raw?: any}>}
   */
  executeSign: (params) => ipcRenderer.invoke('sign:execute', params),

  /**
   * 获取签到窗口的 cookie 状态
   * @param {{ taskId: string }} params
   * @returns {Promise<{success: boolean, count?: number, domains?: string[], message?: string}>}
   */
  getSignCookies: (params) => ipcRenderer.invoke('sign:get-cookies', params),

  /** 保存签到任务列表 */
  saveSignTasks: (tasks) => ipcRenderer.invoke('sign:save-tasks', tasks),
  /** 加载签到任务列表 */
  loadSignTasks: () => ipcRenderer.invoke('sign:load-tasks'),

  /**
   * HTTP 接口签到：主进程代理发起请求（规避渲染进程跨域限制）
   * @param {{ url: string, method?: string, cookie?: string, extraHeaders?: string, body?: string }} params
   * @returns {Promise<{ok: boolean, statusCode?: number, body?: string, error?: string}>}
   */
  executeHttpSign: (params) => ipcRenderer.invoke('sign:execute-http', params),

  /**
   * WorkBuddy 签到：从进程内存提取 token → 调用签到 API
   * @param {{ procName?: string }} params
   * @returns {Promise<{ok: boolean, message?: string, error?: string, alreadyCheckedIn?: boolean}>}
   */
  executeWorkbuddySign: (params) => ipcRenderer.invoke('sign:workbuddy-sign', params),

  /**
   * WorkBuddy 签到状态查询：只查服务端状态，不触发签到
   * @param {{ procName?: string }} params
   * @returns {Promise<{ok: boolean, todayCheckedIn?: boolean, streakDays?: number, message?: string, error?: string}>}
   */
  workbuddyStatus: (params) => ipcRenderer.invoke('sign:workbuddy-status', params),

  /**
   * 胖盒云电脑签到：读取本地凭证，纯 HTTP 后台静默签到
   * @returns {Promise<{ok: boolean, message?: string, error?: string, alreadyCheckedIn?: boolean}>}
   */
  executePangheboxSign: () => ipcRenderer.invoke('sign:panghebox-sign'),

  /**
   * 打开网页登录窗口（登录后 cookie 持久化，供一键抓取）
   * @param {{ url: string }} params 签到接口 URL
   * @returns {Promise<{success: boolean, loginUrl?: string, message?: string}>}
   */
  openSignLogin: (params) => ipcRenderer.invoke('sign:open-login', params),

  /**
   * 抓取指定站点当前登录 cookie
   * @param {{ url: string }} params 签到接口 URL
   * @returns {Promise<{success: boolean, cookie?: string, count?: number, message?: string}>}
   */
  fetchSignCookie: (params) => ipcRenderer.invoke('sign:fetch-cookie', params),

  /**
   * 执行 WPS 专用签到（RSA+AES 加密多步流程）
   * @param {{ cookie: string }} params 完整 WPS 登录 Cookie
   * @returns {Promise<{ok: boolean, message?: string, alreadySigned?: boolean}>}
   */
  executeWpsSign: (params) => ipcRenderer.invoke('sign:wps-sign', params),

  /**
   * 抓取所有 .wps.cn 域名的 Cookie（WPS 跨子域 Cookie）
   * @returns {Promise<{success: boolean, cookie?: string, count?: number, message?: string}>}
   */
  fetchSignCookieWps: () => ipcRenderer.invoke('sign:fetch-cookie-wps'),

  /**
   * 执行华为云开发者社区「成长中心」专用签到（自动获取账号名 + POST sign 接口）
   * @param {{ cookie: string }} params 完整的 .huaweicloud.com 登录 Cookie
   * @returns {{ok: boolean, message?: string, alreadySigned?: boolean}}
   */
  executeHwgrowSign: (params) => ipcRenderer.invoke('sign:hwgrow-sign', params),

  /**
   * 抓取所有 .huaweicloud.com 域名的 Cookie（华为云跨子域 Cookie）
   * @returns {Promise<{success: boolean, cookie?: string, count?: number, message?: string}>}
   */
  fetchSignCookieHwgrow: () => ipcRenderer.invoke('sign:fetch-cookie-hwgrow'),

  /**
   * 执行光鸭·臻影社每日签到（隐藏窗口过站点校验 → 点击站点签到按钮）
   * @param {{ cookie?: string }} params 任务里保存的 guangya.net Cookie 文本
   * @returns {Promise<{ok: boolean, message?: string, alreadySigned?: boolean, cookie?: string}>}
   */
  executeGuangyaSign: (params) => ipcRenderer.invoke('sign:guangya-sign', params),

  /**
   * 抓取所有 guangya.net 域名的 Cookie，并返回是否已带 WordPress 登录态
   * @returns {Promise<{success: boolean, loggedIn?: boolean, cookie?: string, count?: number, message?: string}>}
   */
  fetchSignCookieGuangya: () => ipcRenderer.invoke('sign:fetch-cookie-guangya'),

  /**
   * 执行光鸭社（Xiuno BBS 论坛）每日签到（隐藏窗口点「每日签到」入口 + 「立即签到」）
   * @param {{ cookie?: string }} params 任务里保存的 guangyashe.com Cookie 文本
   * @returns {Promise<{ok: boolean, message?: string, alreadySigned?: boolean, cookie?: string}>}
   */
  executeGuangyasheSign: (params) => ipcRenderer.invoke('sign:guangyashe-sign', params),

  /**
   * 抓取所有 guangyashe.com 域名的 Cookie，并返回是否已带登录 token
   * @returns {Promise<{success: boolean, loggedIn?: boolean, cookie?: string, count?: number, message?: string}>}
   */
  fetchSignCookieGuangyashe: () => ipcRenderer.invoke('sign:fetch-cookie-guangyashe'),

  /**
   * 删除签到任务（同时登记到「已删除名单」，自动预置逻辑不再补回）
   * @param {string} id 任务 id
   * @returns {Promise<{success: boolean, message?: string}>}
   */
  removeSignTask: (id) => ipcRenderer.invoke('sign:remove-task', id),

  /**
   * 读取定时自动签到配置
   * @returns {Promise<{enabled: boolean, time: string}>}
   */
  getSignSchedule: () => ipcRenderer.invoke('sign:schedule-get'),

  /**
   * 保存定时自动签到配置（主进程会立即刷新调度器）
   * @param {{enabled: boolean, time: string}} conf time 为 HH:MM 24 小时制
   * @returns {Promise<{success: boolean, value?: {enabled: boolean, time: string}}>}
   */
  setSignSchedule: (conf) => ipcRenderer.invoke('sign:schedule-set', conf),

  /**
   * 记录签到结果：写入签到记录文件，失败时由主进程发系统通知（同任务同天只通知一次）
   * @param {{taskId: string, taskName: string, success: boolean, message: string}} entry
   * @returns {Promise<{success: boolean, error?: string}>}
   */
  logSignResult: (entry) => ipcRenderer.invoke('sign:log-result', entry),

  /**
   * 按程序名自动定位 exe 路径（跨电脑迁移：任务里记录的路径不存在时兜底查找）
   * @param {{procName: string, exePath?: string}} params
   * @returns {Promise<{found: boolean, path: string}>}
   */
  resolveExe: (params) => ipcRenderer.invoke('sign:resolve-exe', params),

  /**
   * 订阅主进程定时签到触发（到点时主进程通知渲染进程执行 Sign._signAll）
   * @param {() => void} callback
   */
  onSignAutoTrigger: (callback) => ipcRenderer.on('sign:auto-trigger', () => callback()),

  // ======================== 桌面程序签到（PowerShell 自动化） ========================

  /**
   * 桌面程序一键签到：启动 exe → 等待加载 → 执行 PowerShell 自动化脚本
   * @param {{
   *   exePath: string,                // 可执行文件完整路径
   *   exeArgs?: string[],              // 启动参数
   *   launchDelay?: number,            // 启动后等待毫秒数（默认 3000）
   *   psScript?: string,              // 自动化 PowerShell 脚本
   *   verifyScript?: string           // 校验脚本（可选）
   * }} params
   * @returns {Promise<{success: boolean, message: string, results?: Array}>}
   */
  executeDesktopSign: (params) => ipcRenderer.invoke('sign:execute-desktop', params),

  /**
   * UI Automation 签到（不碰鼠标，通过 Windows UIA 程序化 Invoke 按钮）
   * @param {{
   *   exePath?: string,               // 可执行文件路径（不填则假定程序已运行）
   *   exeArgs?: string[],
   *   launchDelay?: number,
   *   waitMode?: 'auto'|'fixed',
   *   waitWindowTitle?: string,
   *   waitTimeout?: number,
   *   procName?: string,              // 进程名（不带 .exe），不填则从 exePath 推导
   *   closeAfterSign?: boolean
   * }} params
   * @returns {Promise<{success: boolean, message: string, results?: Array}>}
   */
  executeUiaSign: (params) => ipcRenderer.invoke('sign:execute-uia', params),

  /**
   * Hyperdown CDP 后台签到：开启 WebView2 远程调试端口 → CDP 注入 JS 点击签到按钮
   * 不打开前台页面，和 WorkBuddy 一样后台完成
   * @param {{ exePath?: string }} params
   * @returns {Promise<{success: boolean, message?: string, error?: string, alreadyCheckedIn?: boolean}>}
   */
  executeHyperdownCdpSign: (params) => ipcRenderer.invoke('sign:hyperdown-cdp-sign', params),

  /**
   * 获取内置 PowerShell 脚本模板
   * @returns {Promise<Array<{id: string, name: string, desc: string, script: string}>>}
   */
  getPsTemplates: () => ipcRenderer.invoke('sign:ps-templates'),

  // ======================== 抖音外部窗口 ========================

  /** 打开抖音独立全屏窗口（加载 douyin.com） */
  openDouyin: () => ipcRenderer.invoke('open-douyin'),

  // ======================== 坐标拾取器（桌面签到辅助） ========================

  /**
   * 启动全屏坐标拾取：用户在屏幕任意位置点击左键返回坐标，ESC/右键取消
   * @returns {Promise<{success: boolean, x?: number, y?: number, cancelled?: boolean}>}
   */
  pickCoordinate: () => ipcRenderer.invoke('sign:pick-coordinate'),
  /** 【拾取器页面内部用】左键确认 */
  _pickerConfirm: () => ipcRenderer.send('picker:confirm'),
  /** 【拾取器页面内部用】取消拾取 */
  _pickerCancel: () => ipcRenderer.send('picker:cancel'),

  // ======================== 标题栏窗口控制 ========================
  // 现使用系统原生 titleBarOverlay 按钮，拖拽/Aero Snap/双击最大化由系统接管。
  // 此处仅保留最大化状态查询/订阅（用于渲染进程切换 body.maximized 样式），
  // 以及最小/最大/关闭的 IPC 调用（供侧边栏/快捷键等非标题栏入口使用）。

  /** 最小化主窗口 */
  windowMinimize: () => ipcRenderer.invoke('window:minimize'),
  /** 切换最大化/还原，返回切换后是否处于最大化 */
  windowMaximizeToggle: () => ipcRenderer.invoke('window:maximize-toggle'),
  /** 关闭主窗口（受「关闭后继续后台运行」拦截规则约束） */
  windowClose: () => ipcRenderer.invoke('window:close'),
  /** 查询当前是否处于最大化状态 */
  windowIsMaximized: () => ipcRenderer.invoke('window:is-maximized'),
  /**
   * 同步系统标题栏按钮配色到指定主题（切换明暗时调用）
   * @param {'light'|'dark'} resolved 已解析的实际主题
   * @returns {Promise<{success: boolean}>}
   */
  setTitlebarTheme: (resolved) => ipcRenderer.invoke('window:set-titlebar-theme', resolved),
  /** 订阅主窗口最大化/还原事件（用于切换 body.maximized 样式） */
  onWindowMaximizeState: (callback) => ipcRenderer.on('window:maximize-state', (event, isMax) => callback(isMax))
});