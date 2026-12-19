// modules/sign.js —— 一键签到模块（HTTP 接口签到）
// 原理：一键登录抓取 Cookie → 由主进程代理向签到接口发 HTTP 请求，
//       按「HTTP 状态码」或「响应 JSON 字段」判定签到结果。
//       面向普通用户：登录即可用，技术参数收进「高级设置」折叠区。

window.Sign = {
  _tasks: [],
  _running: {},
  // 自动签到（定时 / 启动补签 / 网络恢复）去重：避免多个触发源并发重复执行
  _autoRunning: false,
  _lastAutoAt: 0,

  async init() {
    try {
      const saved = await window.workbench.loadSignTasks();
      // 移除旧版桌面任务（本次仅保留网页 HTTP 接口签到）
      this._tasks = Array.isArray(saved) ? saved.filter((t) => t && t.taskType !== 'desktop') : [];
    } catch (e) {
      this._tasks = [];
    }
    // 监听主进程定时触发：到点自动执行所有未签任务（配置在设置弹窗里）
    if (window.workbench.onSignAutoTrigger) {
      window.workbench.onSignAutoTrigger(() => {
        console.log('[签到] 收到定时触发，开始执行全部未签任务');
        UI.setToast('定时签到启动', 'info');
        this._autoSign('定时签到');
      });
    }
    // 启动补签：应用不是后台常驻，错过的签到靠打开应用时自动补上
    setTimeout(() => this._autoSign('启动补签', 60 * 1000, true), 3000);
    // 网络恢复补签（与启动补签做 1 分钟去重，避免网络刚连上时反复触发）
    window.addEventListener('online', () => this._autoSign('网络恢复补签', 60 * 1000, true));
    Store.onChange(() => this.render());
    this.render();
  },

  async _persist() {
    await window.workbench.saveSignTasks(this._tasks);
  },

  render() {
    const page = document.getElementById('page-sign');
    page.innerHTML = '';

    const section = UI.el('div', 'section');

    const title = UI.el('div', 'section-title');
    title.appendChild(UI.el('span', '', '一键签到'));
    if (this._tasks.length > 0) {
      const batchBtn = UI.el('button', 'btn btn-primary btn-sm sign-batch-btn');
      batchBtn.appendChild(UI.icon('play', 14));
      batchBtn.appendChild(UI.el('span', '', '一键全签到'));
      batchBtn.addEventListener('click', () => this._autoSign('手动全签到'));
      title.appendChild(batchBtn);
    }
    const addBtn = UI.el('button', 'btn btn-primary btn-sm');
    addBtn.appendChild(UI.icon('plus', 14));
    addBtn.appendChild(UI.el('span', '', '添加任务'));
    addBtn.addEventListener('click', () => this._openPresetPopover(addBtn));
    title.appendChild(addBtn);
    const logBtn = UI.el('button', 'btn btn-ghost btn-sm');
    logBtn.appendChild(UI.icon('clock', 14));
    logBtn.appendChild(UI.el('span', '', '记录'));
    logBtn.addEventListener('click', () => this._openLogModal());
    title.appendChild(logBtn);
    section.appendChild(title);

    section.appendChild(UI.el('div', 'sf-desc',
      '选要签到的程序，登录一次后每天自动签到'
    ));

    const list = UI.el('div', 'sign-list');
    if (this._tasks.length === 0) {
      list.appendChild(UI.el('div', 'empty-tip', '暂无签到任务，点击「添加任务」开始'));
    } else {
      this._tasks.forEach((task) => list.appendChild(this._buildTaskCard(task)));
    }
    section.appendChild(list);

    page.appendChild(section);
  },

  _buildTaskCard(task) {
    const card = UI.el('div', 'skill-card sign-card');
    const signedToday = task.lastSignDate === DateUtil.today();
    // 今日签到失败且尚未成功补签：卡片红边 + 失败标签，成功后自动消除
    const failedToday = !signedToday && task.lastErrorDate === DateUtil.today();
    if (failedToday) card.classList.add('sign-card-failed');

    const head = UI.el('div', 'sign-card-head');
    head.appendChild(UI.el('div', 'sign-name', task.name));

    const right = UI.el('div', 'sign-card-right');

    if (task.lastSignDate) {
      right.appendChild(UI.el('span', 'sign-last-time', task.lastSignDate));
    } else {
      right.appendChild(UI.el('span', 'sign-last-time sign-last-time-empty', '未签到'));
    }
    if (failedToday) {
      const failTag = UI.el('span', 'sign-fail-tag', '签到失败');
      failTag.title = task.lastError || '';
      right.appendChild(failTag);
    }

    const signBtn = UI.el('button', 'btn btn-primary btn-sm sign-card-sign');
    if (signedToday) signBtn.classList.add('sign-btn-done');
    signBtn.textContent = signedToday ? '已签到' : (failedToday ? '重试' : '签到');
    signBtn.disabled = !!this._running[task.id] || signedToday;
    signBtn.addEventListener('click', () => this._doSign(task));
    right.appendChild(signBtn);

    const moreBtn = UI.el('button', 'sign-more-icon');
    moreBtn.appendChild(UI.icon('more', 16));
    moreBtn.addEventListener('click', () => this._openEditModal(task));
    right.appendChild(moreBtn);

    head.appendChild(right);
    card.appendChild(head);

    return card;
  },

  async _doSign(task) {
    if (this._running[task.id]) return;
    // 今日已签到（lastSignDate 持久化于 data/sign-tasks.json）：不重复请求
    if (task.lastSignDate === DateUtil.today()) {
      if (task.taskType === 'workbuddy') {
        const re = await window.workbench.workbuddyStatus({ procName: task.procName || 'WorkBuddy' });
        if (re && re.ok && re.todayCheckedIn) {
          UI.setToast(`「${task.name}」服务端已记录今日已签，无需重复`, 'success');
          task.lastSignDate = DateUtil.today();
          await this._persist();
          return;
        }
        UI.setToast(`「${task.name}」本地标记已签但服务端未签，重新执行签到`, 'info');
        task.lastSignDate = '';
        await this._persist();
      } else {
        UI.setToast(`「${task.name}」今日已签到，无需重复签到`, 'info');
        return;
      }
    }
    this._running[task.id] = { success: false, message: '' };
    this.render();

    UI.setToast(`正在签到「${task.name}」...`, 'info');

    let verdict;
    try {
      // UI Automation 桌面应用签到（不碰鼠标，程序化 Invoke 按钮）
      if (task.taskType === 'uia') {
        const uiaParams = {
          exePath: task.exePath || '',
          procName: task.procName || '',
          exeArgs: task.exeArgs || [],
          forceRelaunch: task.forceRelaunch || false,
          waitMode: task.waitMode || 'auto',
          closeAfterSign: task.closeAfterSign || false,
          launchMinimized: task.launchMinimized || false,
          btnKeywords: task.btnKeywords || '',
          doneKeywords: task.doneKeywords || '',
          successKeywords: task.successKeywords || '',
          navName: task.navName || ''
        };
        const _uiaFallback = async () => {
          const res = await window.workbench.executeUiaSign(uiaParams);
          return { success: res.success, message: res.message || (res.success ? '签到成功' : '签到失败') };
        };
        if ((task.procName || '').toLowerCase() === 'hyperdown' && window.workbench.executeHyperdownCdpSign) {
          try {
            const cdpRes = await window.workbench.executeHyperdownCdpSign({ exePath: task.exePath || '' });
            if (cdpRes.success) {
              verdict = { success: true, message: cdpRes.message || '签到成功' };
            } else {
              verdict = await _uiaFallback();
            }
          } catch (e) {
            verdict = await _uiaFallback();
          }
        } else {
          verdict = await _uiaFallback();
        }
      } else if (task.taskType === 'wps') {
        const res = await window.workbench.executeWpsSign({ cookie: task.cookie || '' });
        verdict = {
          success: res.ok,
          message: res.message || (res.ok ? '签到成功' : '签到失败')
        };
      } else if (task.taskType === 'workbuddy') {
        const res = await window.workbench.executeWorkbuddySign({ procName: task.procName || 'WorkBuddy', exePath: task.exePath || '' });
        verdict = {
          success: res.ok,
          message: res.message || res.error || (res.ok ? '签到成功' : '签到失败')
        };
      } else if (task.taskType === 'panghebox') {
        const res = await window.workbench.executePangheboxSign();
        verdict = {
          success: res.ok,
          message: res.message || (res.ok ? '签到成功' : '签到失败')
        };
      } else if (task.taskType === 'hwgrow') {
        const res = await window.workbench.executeHwgrowSign({ cookie: task.cookie || '' });
        if (res && res.ok && res.cookie) {
          task.cookie = res.cookie;
          await this._persist();
        }
        verdict = {
          success: res.ok,
          message: res.message || (res.ok ? '签到成功' : '签到失败')
        };
      } else if (task.taskType === 'guangya') {
        const res = await window.workbench.executeGuangyaSign({ cookie: task.cookie || '' });
        if (res && res.ok && res.cookie) {
          task.cookie = res.cookie;
          await this._persist();
        }
        verdict = {
          success: !!(res && res.ok),
          message: (res && res.message) || (res && res.ok ? '签到成功' : '签到失败')
        };
      } else if (task.taskType === 'guangyashe') {
        const res = await window.workbench.executeGuangyasheSign({ cookie: task.cookie || '' });
        if (res && res.ok && res.cookie) {
          task.cookie = res.cookie;
          await this._persist();
        }
        verdict = {
          success: !!(res && res.ok),
          message: (res && res.message) || (res && res.ok ? '签到成功' : '签到失败')
        };
      } else {
        // 通用 HTTP 接口签到
        const res = await window.workbench.executeHttpSign({
          url: task.url,
          method: task.method || 'GET',
          cookie: task.cookie || '',
          extraHeaders: task.extraHeaders || '',
          body: task.body || ''
        });
        verdict = this._judge(task, res);
      }
    } catch (err) {
      verdict = { success: false, message: '异常：' + err.message };
    }

    if (verdict.success) {
      task.lastSignDate = DateUtil.today();
      task.lastError = '';
      task.lastErrorDate = '';
      await this._persist();
      UI.setToast(`「${task.name}」${verdict.message}`, 'success');
    } else {
      task.lastError = verdict.message;
      task.lastErrorDate = DateUtil.today();
      await this._persist();
      UI.setToast(`「${task.name}」签到失败：${verdict.message}`, 'error');
    }
    // 写签到记录；失败时主进程发系统通知（同任务同天只发一次）
    try {
      await window.workbench.logSignResult({
        taskId: task.id,
        taskName: task.name,
        success: verdict.success,
        message: verdict.message
      });
    } catch (e) {}

    delete this._running[task.id];
    this.render();
  },

  /**
   * 判定签到结果
   * @param {object} task 任务配置
   * @param {{ok: boolean, statusCode?: number, body?: string, error?: string}} res 主进程返回
   * @returns {{success: boolean, message: string}}
   */
  _judge(task, res) {
    if (!res || !res.ok) {
      return { success: false, message: (res && res.error) || '请求失败' };
    }
    // JSON 字段判定：响应 JSON 的某个字段值 == 期望值（如 code == 0）
    if (task.successType === 'json') {
      try {
        const data = JSON.parse(res.body);
        const field = task.successField || 'code';
        const val = this._digPath(data, field);
        if (String(val) === String(task.successValue ?? '')) {
          return { success: true, message: '签到成功（' + field + '=' + val + '）' };
        }
        return { success: false, message: '判定失败：' + field + '=' + (val ?? '空') + '，期望 ' + task.successValue };
      } catch (e) {
        return { success: false, message: '响应非 JSON：' + String(res.body).slice(0, 80) };
      }
    }
    // 状态码判定：HTTP 状态码 == 期望值（默认 200）
    const expect = parseInt(task.successStatus ?? 200, 10);
    if (res.statusCode === expect) {
      return { success: true, message: '签到成功（HTTP ' + res.statusCode + '）' };
    }
    return { success: false, message: 'HTTP ' + res.statusCode + '：' + String(res.body).slice(0, 80) };
  },

  /** 取 JSON 嵌套字段（点路径，如 data.code） */
  _digPath(obj, path) {
    try {
      return String(path).split('.').reduce((acc, k) => (acc == null ? acc : acc[k]), obj);
    } catch (e) {
      return undefined;
    }
  },

  /**
   * 自动签到统一入口：定时 / 启动补签 / 网络恢复都走这里，防止并发重入与短时间重复触发
   * @param {string} reason 触发原因（仅用于日志）
   * @param {number} minGapMs 与上次自动签到的最小间隔（0 表示不限制）
   * @param {boolean} silent 是否静默（补签不打扰用户，定时触发仍给 Toast）
   */
  async _autoSign(reason, minGapMs = 0, silent = false) {
    if (this._autoRunning) return;
    const now = Date.now();
    if (minGapMs && this._lastAutoAt && now - this._lastAutoAt < minGapMs) return;
    this._lastAutoAt = now;
    this._autoRunning = true;
    try {
      console.log(`[签到] ${reason}：检查未签任务`);
      await this._signAll(silent);
    } finally {
      this._autoRunning = false;
    }
  },

  async _signAll(silent = false) {
    // 跳过今日已签的任务（lastSignDate 持久化记录）
    const today = DateUtil.today();
    const pending = this._tasks.filter((t) => t.lastSignDate !== today);
    if (pending.length === 0) {
      if (!silent) UI.setToast('所有任务今日均已签到', 'info');
      return;
    }
    for (const task of pending) {
      await this._doSign(task);
      await new Promise(r => setTimeout(r, 500));
    }
    if (!silent) UI.setToast('全部签到任务执行完毕', 'success');
  },

  async _calibrateWorkbuddy(task) {
    if (this._running[task.id]) return;
    UI.setToast(`正在校准「${task.name}」状态...`, 'info');
    try {
      const re = await window.workbench.workbuddyStatus({ procName: task.procName || 'WorkBuddy' });
      if (!re || !re.ok) {
        UI.setToast(`校准失败：${(re && re.error) || '查询失败'}`, 'error');
        return;
      }
      if (re.todayCheckedIn) {
        task.lastSignDate = DateUtil.today();
        await this._persist();
        UI.setToast(`校准完成：服务端已记录今日已签${re.streakDays != null ? '（连续' + re.streakDays + '天）' : ''}`, 'success');
      } else {
        task.lastSignDate = '';
        await this._persist();
        UI.setToast('校准完成：服务端记录今日未签到，已清除本地假成功标记', 'info');
      }
      this.render();
    } catch (e) {
      UI.setToast('校准异常：' + e.message, 'error');
    }
  },

  async _removeTask(task) {
    const wrap = UI.el('div', 'sign-confirm-modal');
    wrap.appendChild(UI.el('div', 'sign-confirm-text', `确定删除签到任务「${task.name}」吗？`));
    wrap.appendChild(UI.el('div', 'sign-confirm-sub', '删除后无法恢复'));

    const actions = UI.el('div', 'form-actions');
    const cancelBtn = UI.el('button', 'btn btn-ghost', '取消');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => UI.closeModal());
    const confirmBtn = UI.el('button', 'btn btn-primary sign-confirm-del', '删除');
    confirmBtn.type = 'button';
    confirmBtn.addEventListener('click', async () => {
      // 走主进程删除：同时写入「已删除名单」，自动预置逻辑下次启动不会再补回来
      try {
        await window.workbench.removeSignTask(task.id);
      } catch (e) {}
      this._tasks = this._tasks.filter(t => t.id !== task.id);
      UI.closeModal();
      this.render();
      UI.setToast(`已删除「${task.name}」`, 'success');
    });
    actions.appendChild(cancelBtn);
    actions.appendChild(confirmBtn);
    wrap.appendChild(actions);

    UI.openModal('删除确认', wrap);
  },

  /** 签到记录弹窗：展示成功/失败历史（最新在前） */
  async _openLogModal() {
    let logs = [];
    try {
      const saved = await window.workbench.readData('sign-log.json');
      logs = Array.isArray(saved) ? saved : [];
    } catch (e) {}

    const wrap = UI.el('div', 'sign-log-modal');
    if (logs.length === 0) {
      wrap.appendChild(UI.el('div', 'empty-tip', '暂无签到记录'));
    } else {
      const list = UI.el('div', 'sign-log-list');
      logs.slice(0, 100).forEach((item) => {
        const row = UI.el('div', 'sign-log-row');
        const main = UI.el('div', 'sign-log-main');
        main.appendChild(UI.el('span', 'sign-log-name', item.taskName || '未命名任务'));
        main.appendChild(UI.el('span', 'sign-log-time', `${item.date || ''} ${item.time || ''}`.trim()));
        row.appendChild(main);
        row.appendChild(UI.el('span',
          'sign-log-badge ' + (item.success ? 'ok' : 'fail'),
          item.success ? '成功' : '失败'));
        row.appendChild(UI.el('div', 'sign-log-msg', item.message || ''));
        list.appendChild(row);
      });
      wrap.appendChild(list);
    }
    UI.openModal('签到记录', wrap);
  },

  _openEditModal(task) { this._openFormModal(task); },

  _openPresetPopover(anchorBtn) {
    this._closePresetPopover();
    const rect = anchorBtn.getBoundingClientRect();

    const presets = [
      { value: 'wps', label: 'WPS 每日签到', desc: '自动加密签到' },
      { value: 'hyperdown', label: 'Hyperdown 签到', desc: '桌面应用 UIA 自动触发' },
      { value: 'workbuddy', label: 'WorkBuddy 领积分', desc: '从进程内存提取 token' },
      { value: 'panghebox', label: '胖盒云电脑', desc: 'HTTP 接口静默签到' },
      { value: 'hwgrow', label: '华为云开发者社区', desc: '每日签到领成长值' },
      { value: 'guangya', label: '光鸭·臻影社', desc: '每日签到领积分' },
      { value: 'guangyashe', label: '光鸭社', desc: '论坛每日签到' },
      { value: 'custom', label: '高级：自定义接口', desc: '手动配置 HTTP 接口' },
    ];

    const overlay = UI.el('div', 'sign-preset-overlay');
    overlay.addEventListener('click', () => this._closePresetPopover());

    const popover = UI.el('div', 'sign-preset-popover');
    popover.style.top = (rect.bottom + 6) + 'px';
    popover.style.right = (window.innerWidth - rect.right) + 'px';

    presets.forEach(p => {
      const item = UI.el('div', 'sign-preset-item');
      item.appendChild(UI.el('div', 'sign-preset-label', p.label));
      item.appendChild(UI.el('div', 'sign-preset-desc', p.desc));
      item.addEventListener('click', () => {
        this._closePresetPopover();
        this._openFormModal(null, p.value);
      });
      popover.appendChild(item);
    });

    document.body.appendChild(overlay);
    document.body.appendChild(popover);
  },

  _closePresetPopover() {
    const popover = document.querySelector('.sign-preset-popover');
    const overlay = document.querySelector('.sign-preset-overlay');
    if (popover) popover.remove();
    if (overlay) overlay.remove();
  },

  _openFormModal(task, preset) {
    const editing = !!task;
    const form = UI.el('form', '');

    // 所有输入控件引用统一声明在函数顶层作用域，避免块级作用域访问不到
    let urlInput, cookieInput, loginBtn, cookieStatus;
    let methodSelect, bodyInput, headerInput;
    let ruleSelect, statusInput, fieldInput, valueInput;
    let bodyItem, statusRow, fieldItem;
    let urlItem, advanced;
    let exePathInput, procNameInput, closeAfterCheckbox, uiaItem;
    let btnKwInput, doneKwInput, successKwInput, navNameInput;

    // ---- 选择要签到的程序 ----
    const tplItem = UI.el('div', 'form-item');
    tplItem.appendChild(UI.el('label', '', '选择程序'));
    const templateSelect = document.createElement('select');
    const optWps = UI.el('option', '', 'WPS 每日签到');
    optWps.value = 'wps';
    const optHyperdown = UI.el('option', '', 'Hyperdown 签到');
    optHyperdown.value = 'hyperdown';
    const optWorkbuddy = UI.el('option', '', 'WorkBuddy 领积分');
    optWorkbuddy.value = 'workbuddy';
    const optPanghebox = UI.el('option', '', '胖盒云电脑');
    optPanghebox.value = 'panghebox';
    const optHwgrow = UI.el('option', '', '华为云开发者社区签到');
    optHwgrow.value = 'hwgrow';
    const optGuangya = UI.el('option', '', '光鸭·臻影社签到');
    optGuangya.value = 'guangya';
    const optGuangyashe = UI.el('option', '', '光鸭社签到');
    optGuangyashe.value = 'guangyashe';
    const optCustom = UI.el('option', '', '高级：自定义接口');
    optCustom.value = 'custom';
    templateSelect.appendChild(optWps);
    templateSelect.appendChild(optHyperdown);
    templateSelect.appendChild(optWorkbuddy);
    templateSelect.appendChild(optPanghebox);
    templateSelect.appendChild(optHwgrow);
    templateSelect.appendChild(optGuangya);
    templateSelect.appendChild(optGuangyashe);
    templateSelect.appendChild(optCustom);
    // 回填：编辑已有任务时根据 taskType / procName 选对应预设；新增时用 popover 传入的 preset
    let initTpl = preset || 'wps';
    if (task?.taskType === 'uia') {
      const pn = (task.procName || '').toLowerCase();
      initTpl = pn === 'hyperdown' ? 'hyperdown' : (pn.indexOf('workbuddy') >= 0 ? 'workbuddy' : 'hyperdown');
    } else if (task?.taskType === 'workbuddy') {
      initTpl = 'workbuddy';
    } else if (task?.taskType === 'panghebox') {
      initTpl = 'panghebox';
    } else if (task?.taskType === 'hwgrow') {
      initTpl = 'hwgrow';
    } else if (task?.taskType === 'guangya') {
      initTpl = 'guangya';
    } else if (task?.taskType === 'guangyashe') {
      initTpl = 'guangyashe';
    } else if (task?.taskType === 'web') {
      initTpl = 'custom';
    }
    templateSelect.value = initTpl;
    tplItem.appendChild(templateSelect);
    tplItem.appendChild(UI.el('div', 'sf-api-note', '选你想签到的程序'));
    form.appendChild(tplItem);

    // ---- 任务名称 ----
    const nameItem = UI.el('div', 'form-item');
    nameItem.appendChild(UI.el('label', '', '任务名称'));
    const nameInput = UI.el('input', '');
    nameInput.placeholder = '例如：GLaDOS 签到 / 掘金签到';
    nameInput.value = task?.name || '';
    nameItem.appendChild(nameInput);
    form.appendChild(nameItem);

    // ---- 签到接口地址（自定义模式才显示） ----
    urlItem = UI.el('div', 'form-item');
    urlItem.appendChild(UI.el('label', '', '签到接口地址'));
    urlInput = UI.el('input', '');
    urlInput.placeholder = 'https://example.com/api/user/checkin';
    urlInput.value = task?.url || '';
    urlItem.appendChild(urlInput);
    urlItem.appendChild(UI.el('div', 'sf-api-note', '就是点「签到」时后台请求的那个网址，一般和网站域名相同。'));
    form.appendChild(urlItem);

    // ---- 程序位置（仅 Hyperdown 显示） ----
    uiaItem = UI.el('div', 'form-item');
    uiaItem.appendChild(UI.el('label', '', '程序位置'));
    const exeRow = UI.el('div', 'sign-cookie-row');
    exePathInput = UI.el('input', '');
    exePathInput.placeholder = '点右边按钮选择';
    exePathInput.value = task?.exePath || '';
    exePathInput.style.flex = '1';
    const autoFindBtn = UI.el('button', 'btn btn-ghost', '自动查找');
    autoFindBtn.type = 'button';
    autoFindBtn.addEventListener('click', async () => {
      autoFindBtn.disabled = true;
      autoFindBtn.textContent = '查找中…';
      try {
        const r = await window.workbench.resolveExe({ procName: 'Hyperdown', exePath: exePathInput.value.trim() });
        if (r && r.found) {
          exePathInput.value = r.path;
          UI.setToast('已找到 Hyperdown', 'success');
        } else {
          UI.setToast('没找到，请点「浏览」手动选', 'info');
        }
      } finally {
        autoFindBtn.disabled = false;
        autoFindBtn.textContent = '自动查找';
      }
    });
    const browseBtn = UI.el('button', 'btn btn-ghost', '浏览…');
    browseBtn.type = 'button';
    browseBtn.addEventListener('click', async () => {
      const res = await window.workbench.selectPath('file');
      if (res && !res.canceled && res.path) exePathInput.value = res.path;
    });
    exeRow.appendChild(exePathInput);
    exeRow.appendChild(autoFindBtn);
    exeRow.appendChild(browseBtn);
    uiaItem.appendChild(exeRow);
    uiaItem.appendChild(UI.el('div', 'sf-api-note', '不知道装在哪就点「自动查找」'));

    const procItem = UI.el('div', 'form-item');
    procItem.appendChild(UI.el('label', '', '进程名（可选，不填自动从路径推导）'));
    procNameInput = UI.el('input', '');
    procNameInput.placeholder = 'Hyperdown';
    procNameInput.value = task?.procName || '';
    procItem.appendChild(procNameInput);
    uiaItem.appendChild(procItem);

    const closeItem = UI.el('div', 'form-item');
    const closeLabel = UI.el('label', '');
    closeAfterCheckbox = UI.el('input', '');
    closeAfterCheckbox.type = 'checkbox';
    closeAfterCheckbox.checked = task?.closeAfterSign || false;
    closeAfterCheckbox.style.marginRight = '6px';
    closeLabel.appendChild(closeAfterCheckbox);
    closeLabel.appendChild(document.createTextNode('签到后自动关闭目标程序'));
    closeItem.appendChild(closeLabel);
    uiaItem.appendChild(closeItem);

    // UIA 按钮匹配参数（高级，一般自动检测已预置）
    const uiaAdv = document.createElement('details');
    uiaAdv.className = 'sign-advanced';
    const uiaAdvSummary = document.createElement('summary');
    uiaAdvSummary.textContent = '按钮匹配设置（高级，一般不用改）';
    uiaAdv.appendChild(uiaAdvSummary);

    const btnKwItem = UI.el('div', 'form-item');
    btnKwItem.appendChild(UI.el('label', '', '按钮关键词（管道分隔，默认 签到|打卡）'));
    btnKwInput = UI.el('input', '');
    btnKwInput.placeholder = '签到|打卡';
    btnKwInput.value = task?.btnKeywords || '';
    btnKwItem.appendChild(btnKwInput);
    uiaAdv.appendChild(btnKwItem);

    const doneKwItem = UI.el('div', 'form-item');
    doneKwItem.appendChild(UI.el('label', '', '已完成关键词（管道分隔，默认 已签）'));
    doneKwInput = UI.el('input', '');
    doneKwInput.placeholder = '已签';
    doneKwInput.value = task?.doneKeywords || '';
    doneKwItem.appendChild(doneKwInput);
    uiaAdv.appendChild(doneKwItem);

    const successKwItem = UI.el('div', 'form-item');
    successKwItem.appendChild(UI.el('label', '', '成功关键词（管道分隔）'));
    successKwInput = UI.el('input', '');
    successKwInput.placeholder = '签到成功|今日已签|已签到|领取成功|已领取';
    successKwInput.value = task?.successKeywords || '';
    successKwItem.appendChild(successKwInput);
    uiaAdv.appendChild(successKwItem);

    const navNameItem = UI.el('div', 'form-item');
    navNameItem.appendChild(UI.el('label', '', '导航按钮名（空表示不需要导航）'));
    navNameInput = UI.el('input', '');
    navNameInput.placeholder = '首页';
    navNameInput.value = task?.navName ?? '首页';
    navNameItem.appendChild(navNameInput);
    uiaAdv.appendChild(navNameItem);

    uiaItem.appendChild(uiaAdv);

    form.appendChild(uiaItem);

    // ---- 登录状态（一键登录） ----
    const cookieItem = UI.el('div', 'form-item');
    cookieItem.appendChild(UI.el('label', '', '登录状态'));
    const cookieRow = UI.el('div', 'sign-cookie-row');
    loginBtn = UI.el('button', 'btn btn-primary', '一键登录');
    loginBtn.type = 'button';
    cookieStatus = UI.el('span', 'sign-cookie-status', task?.cookie ? '已配置 ✓' : '');
    cookieRow.appendChild(loginBtn);
    cookieRow.appendChild(cookieStatus);
    cookieItem.appendChild(cookieRow);
    cookieItem.appendChild(UI.el('div', 'sf-api-note', '点这里登录一次，关掉窗口就行'));
    form.appendChild(cookieItem);

    // ---- 高级设置（折叠，一般不用改；WPS 模式下隐藏） ----
    advanced = document.createElement('details');
    advanced.className = 'sign-advanced';
    const summary = document.createElement('summary');
    summary.textContent = '高级设置（选填，一般不用改）';
    advanced.appendChild(summary);

    // Cookie 文本（自动获取，也可手动编辑/粘贴）
    const cookieText = UI.el('div', 'form-item');
    cookieText.appendChild(UI.el('label', '', 'Cookie（一键登录自动填写，也可手动粘贴）'));
    cookieInput = UI.el('textarea', 'sign-textarea');
    cookieInput.placeholder = '一键登录会自动填写，也可以手动粘贴 F12 抓到的 Cookie';
    cookieInput.value = task?.cookie || '';
    cookieText.appendChild(cookieInput);
    advanced.appendChild(cookieText);

    // 请求方式
    const methodItem = UI.el('div', 'form-item');
    methodItem.appendChild(UI.el('label', '', '请求方式'));
    methodSelect = document.createElement('select');
    ['POST', 'GET'].forEach((m) => {
      const o = UI.el('option', '', m);
      o.value = m;
      methodSelect.appendChild(o);
    });
    methodSelect.value = task?.method || 'POST';
    methodItem.appendChild(methodSelect);
    advanced.appendChild(methodItem);

    // 请求体
    bodyItem = UI.el('div', 'form-item');
    bodyItem.appendChild(UI.el('label', '', '请求体（POST 时填写）'));
    bodyInput = UI.el('textarea', 'sign-textarea');
    bodyInput.placeholder = '{"token":"example.com"}   或   key1=value1&key2=value2';
    bodyInput.value = task?.body || '';
    bodyItem.appendChild(bodyInput);
    advanced.appendChild(bodyItem);

    // 额外请求头
    const headerItem = UI.el('div', 'form-item');
    headerItem.appendChild(UI.el('label', '', '额外请求头（每行 Key: Value）'));
    headerInput = UI.el('textarea', 'sign-textarea');
    headerInput.placeholder = 'authorization: Bearer xxx';
    headerInput.value = task?.extraHeaders || '';
    headerItem.appendChild(headerInput);
    advanced.appendChild(headerItem);

    // 成功判定方式
    const ruleItem = UI.el('div', 'form-item');
    ruleItem.appendChild(UI.el('label', '', '怎样算签到成功'));
    ruleSelect = document.createElement('select');
    const optStatus = UI.el('option', '', '网址返回 200 就算成功（默认）');
    optStatus.value = 'status';
    const optJson = UI.el('option', '', '返回内容里某个字段等于某个值');
    optJson.value = 'json';
    ruleSelect.appendChild(optStatus);
    ruleSelect.appendChild(optJson);
    ruleSelect.value = task?.successType || 'status';
    ruleItem.appendChild(ruleSelect);
    advanced.appendChild(ruleItem);

    // 期望状态码
    statusRow = UI.el('div', 'form-item');
    statusRow.appendChild(UI.el('label', '', '期望状态码'));
    statusInput = UI.el('input', '');
    statusInput.type = 'number';
    statusInput.value = task?.successStatus ?? 200;
    statusRow.appendChild(statusInput);
    advanced.appendChild(statusRow);

    // JSON 字段判定
    fieldItem = UI.el('div', 'form-item');
    fieldItem.appendChild(UI.el('label', '', '判定字段 + 期望值'));
    const fieldRow = UI.el('div', 'sign-rule-row');
    fieldInput = UI.el('input', '');
    fieldInput.placeholder = '字段，如 code';
    fieldInput.value = task?.successField || 'code';
    valueInput = UI.el('input', '');
    valueInput.placeholder = '期望值，如 0';
    valueInput.value = task?.successValue ?? '0';
    fieldRow.appendChild(fieldInput);
    fieldRow.appendChild(valueInput);
    fieldItem.appendChild(fieldRow);
    advanced.appendChild(fieldItem);

    form.appendChild(advanced);

    // 切换显隐：POST 才显示请求体；json 判定才显示字段配置
    const applyRule = () => {
      const isJson = ruleSelect.value === 'json';
      statusRow.style.display = isJson ? 'none' : '';
      fieldItem.style.display = isJson ? '' : 'none';
      bodyItem.style.display = methodSelect.value === 'POST' ? '' : 'none';
    };
    methodSelect.addEventListener('change', applyRule);
    ruleSelect.addEventListener('change', applyRule);
    applyRule();

    // 切换模板：按所选程序显隐对应字段
    const applyTemplate = () => {
      const tpl = templateSelect.value;
      const wps = tpl === 'wps';
      const hyperdown = tpl === 'hyperdown';
      const workbuddy = tpl === 'workbuddy';
      const panghebox = tpl === 'panghebox';
      const hwgrow = tpl === 'hwgrow';
      const guangya = tpl === 'guangya';
      const guangyashe = tpl === 'guangyashe';
      const custom = tpl === 'custom';
      const needPath = hyperdown;          // 仅 Hyperdown 需要选程序位置
      const needLogin = wps || custom || hwgrow || guangya || guangyashe;     // WPS/华为云/光鸭/光鸭社/自定义需要登录
      urlItem.style.display = custom ? '' : 'none';
      advanced.style.display = custom ? '' : 'none';
      uiaItem.style.display = needPath ? '' : 'none';
      cookieItem.style.display = needLogin ? '' : 'none';
      if (wps && !nameInput.value.trim()) nameInput.value = 'WPS';
      if (hyperdown && !nameInput.value.trim()) nameInput.value = 'Hyperdown 签到';
      if (hyperdown && !procNameInput.value.trim()) procNameInput.value = 'Hyperdown';
      if (workbuddy && !nameInput.value.trim()) nameInput.value = 'WorkBuddy 领积分';
      if (panghebox && !nameInput.value.trim()) nameInput.value = '胖盒云电脑';
      if (hwgrow && !nameInput.value.trim()) nameInput.value = '华为云开发者社区';
      if (guangya && !nameInput.value.trim()) nameInput.value = '光鸭·臻影社';
      if (guangyashe && !nameInput.value.trim()) nameInput.value = '光鸭社';
    };
    templateSelect.addEventListener('change', applyTemplate);
    applyTemplate();

    // 一键登录：打开窗口 → 轮询抓 cookie
    loginBtn.addEventListener('click', async () => {
      const wps = templateSelect.value === 'wps';
      const hwgrow = templateSelect.value === 'hwgrow';
      const guangya = templateSelect.value === 'guangya';
      const guangyashe = templateSelect.value === 'guangyashe';
      // WPS/华为云/光鸭/光鸭社模式用固定登录地址，自定义模式用用户填的 URL
      const loginUrl = wps ? 'https://personal-act.wps.cn' : (hwgrow ? 'https://developer.huaweicloud.com/grow' : (guangya ? 'https://www.guangya.net/user-sign?tab=signin' : (guangyashe ? 'https://guangyashe.com/user-login.htm' : urlInput.value.trim())));
      if (!/^https?:\/\//i.test(loginUrl)) { UI.setToast('请先填写正确的签到接口地址', 'error'); return; }
      loginBtn.disabled = true;
      cookieStatus.style.color = 'var(--text-muted)';
      cookieStatus.textContent = '请在弹出网页中登录，登录后关掉窗口…';
      try {
        const openRes = await window.workbench.openSignLogin({ url: loginUrl, fullUrl: hwgrow || guangya || guangyashe });
        if (!openRes || !openRes.success) {
          cookieStatus.textContent = '打开登录页失败';
          UI.setToast(openRes && openRes.message ? openRes.message : '打开失败', 'error');
          return;
        }
        let lastCount = -1, stable = 0;
        for (let i = 0; i < 80; i++) {
          await new Promise(r => setTimeout(r, 1500));
          // WPS 抓所有 .wps.cn，华为云抓 .huaweicloud.com，光鸭抓 guangya.net（需带 WP 登录态），光鸭社抓 guangyashe.com（需带登录 token），自定义按 URL 域名过滤
          const res = wps
            ? await window.workbench.fetchSignCookieWps()
            : (hwgrow ? await window.workbench.fetchSignCookieHwgrow() : (guangya ? await window.workbench.fetchSignCookieGuangya() : (guangyashe ? await window.workbench.fetchSignCookieGuangyashe() : await window.workbench.fetchSignCookie({ url: loginUrl }))));
          const needToken = guangya || guangyashe;
          const hasLogin = !!(res && res.success && (needToken ? res.loggedIn : res.count > 0));
          if (hasLogin) {
            if (res.count === lastCount) stable++; else { stable = 0; lastCount = res.count; }
            cookieStatus.textContent = '检测到登录（' + res.count + ' 项）…';
            if (stable >= 2) {
              cookieInput.value = res.cookie;
              cookieStatus.style.color = '#52c41a';
              cookieStatus.textContent = '已登录 ✓（' + res.count + ' 项）';
              UI.setToast('已获取登录状态', 'success');
              break;
            }
          } else {
            cookieStatus.textContent = '等待登录…';
          }
        }
        if (!cookieInput.value) {
          cookieStatus.style.color = 'var(--danger)';
          cookieStatus.textContent = '未检测到登录，请确认已登录后重试';
        }
      } catch (err) {
        cookieStatus.style.color = 'var(--danger)';
        cookieStatus.textContent = '异常：' + err.message;
        UI.setToast('登录异常：' + err.message, 'error');
      } finally {
        loginBtn.disabled = false;
      }
    });

    // ---- 按钮 ----
    const actions = UI.el('div', 'form-actions');
    const cancelBtn = UI.el('button', 'btn btn-ghost', '取消');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => UI.closeModal());
    const saveBtn = UI.el('button', 'btn btn-primary', editing ? '保存' : '添加');
    saveBtn.type = 'submit';
    actions.appendChild(cancelBtn);
    if (editing) {
      if (task.taskType === 'workbuddy') {
        const calBtn = UI.el('button', 'btn btn-ghost', '校准');
        calBtn.type = 'button';
        calBtn.addEventListener('click', () => {
          UI.closeModal();
          this._calibrateWorkbuddy(task);
        });
        actions.appendChild(calBtn);
      }
      const delBtn = UI.el('button', 'btn btn-ghost sign-del', '删除');
      delBtn.type = 'button';
      delBtn.addEventListener('click', () => {
        UI.closeModal();
        this._removeTask(task);
      });
      actions.appendChild(delBtn);
    }
    actions.appendChild(saveBtn);
    form.appendChild(actions);

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = nameInput.value.trim();
      if (!name) { UI.setToast('请填写任务名称', 'error'); return; }

      const tpl = templateSelect.value;
      const needLogin = tpl === 'wps' || tpl === 'custom' || tpl === 'hwgrow' || tpl === 'guangya' || tpl === 'guangyashe';
      const cookie = cookieInput.value.trim();
      if (needLogin && !cookie) { UI.setToast('请先点「一键登录」', 'error'); return; }

      UI.setBtnLoading(saveBtn, true, '保存中…');
      try {
        let data;

        if (tpl === 'hyperdown') {
          // Hyperdown 签到：需要程序位置
          let exePath = exePathInput.value.trim();
          if (!exePath) {
            // 路径空：尝试自动定位
            const r = await window.workbench.resolveExe({ procName: 'Hyperdown' });
            if (r && r.found) {
              exePath = r.path;
              exePathInput.value = r.path;
            } else {
              UI.setToast('请点「浏览」或「自动查找」选择位置', 'error');
              return;
            }
          }
          data = {
            taskType: 'uia',
            name,
            exePath,
            procName: 'Hyperdown',
            exeArgs: task?.exeArgs || [],
            forceRelaunch: task?.forceRelaunch || false,
            closeAfterSign: closeAfterCheckbox.checked,
            btnKeywords: btnKwInput.value.trim(),
            doneKeywords: doneKwInput.value.trim(),
            successKeywords: successKwInput.value.trim(),
            navName: navNameInput.value.trim()
          };
        } else if (tpl === 'workbuddy') {
          // WorkBuddy 领积分：不需要路径/登录
          data = { taskType: 'workbuddy', name, procName: 'WorkBuddy' };
        } else if (tpl === 'wps') {
          // WPS 每日签到：只需名称 + Cookie
          data = { taskType: 'wps', name, cookie };
        } else if (tpl === 'hwgrow') {
          // 华为云开发者社区签到：只需名称 + Cookie（账号名签到时自动获取）
          data = { taskType: 'hwgrow', name, cookie };
        } else if (tpl === 'guangya') {
          // 光鸭·臻影社签到：只需名称 + Cookie（页面内点击签到，Cookie 用于回填登录态）
          data = { taskType: 'guangya', name, cookie };
        } else if (tpl === 'guangyashe') {
          // 光鸭社签到：只需名称 + Cookie（隐藏窗口点「每日签到」→「立即签到」）
          data = { taskType: 'guangyashe', name, cookie };
        } else {
          // 高级：自定义 HTTP 接口签到
          const url = urlInput.value.trim();
          if (!url) { UI.setToast('请填写签到接口地址', 'error'); return; }
          if (!/^https?:\/\//i.test(url)) { UI.setToast('网址需以 http:// 或 https:// 开头', 'error'); return; }
          data = {
            taskType: 'web',
            name,
            url,
            method: methodSelect.value,
            cookie,
            extraHeaders: headerInput.value.trim(),
            body: bodyInput.value.trim(),
            successType: ruleSelect.value,
            successStatus: parseInt(statusInput.value, 10) || 200,
            successField: fieldInput.value.trim() || 'code',
            successValue: valueInput.value.trim()
          };
        }

        if (editing) {
          // 编辑时清理旧字段（如从自定义切换到 WPS）
          Object.keys(task).forEach((k) => { if (!(k in data) && k !== 'id' && k !== 'lastSignDate') delete task[k]; });
          Object.assign(task, data);
        } else {
          this._tasks.push({ id: 'sign-' + Date.now(), ...data, lastSignDate: null });
        }

        await this._persist();
        UI.closeModal();
        this.render();
        UI.setToast(editing ? '已保存' : '已添加', 'success');
      } finally {
        UI.setBtnLoading(saveBtn, false);
      }
    });

    UI.openModal(editing ? '编辑签到任务' : '添加签到任务', form);
    nameInput.focus();
  }
};