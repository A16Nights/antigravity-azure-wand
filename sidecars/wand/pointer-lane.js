(() => {
  const timers = new Map();
  const pending = new Set();
  let root, key, writes = Promise.resolve(), polling = false;
  const post = (url, body = {}) => window.api(url, { method: 'POST', body: JSON.stringify(body) });
  const field = (name, label, type = 'text') => `<label class="stack">${label}
    <input data-field="${name}" type="${type}" ${type === 'number' ? 'min="1" max="2147483"' : ''}></label>`;
  const toggle = (name, label) => `<label class="row"><input type="checkbox" data-field="${name}">${label}</label>`;
  const button = (action, label) => `<button type="button" class="btn sm" data-action="${action}">${label}</button>`;
  const find = selector => root.querySelector(selector);

  function showStatus({ pointerSecretStatus: secret, pointerServiceStatus: service }) {
    if (secret) {
      window.state.pointerSecretStatus = secret;
      const suffix = secret.masked?.length > 4 ? secret.masked.slice(-4) : '';
      find('#pointer-secret').textContent = secret.hasKey
        ? `已配置 ••••${suffix}${secret.source === 'env' ? '（环境变量优先）' : ''}` : '未配置';
    }
    if (service) {
      window.state.pointerServiceStatus = service;
      const idle = service.idleRemainingSec == null ? '' : ` · ${service.idleRemainingSec}s 后释放`;
      const badge = find('#pointer-service');
      badge.textContent = (service.healthy ? '● 在线' : service.running ? '◐ 未就绪' : '○ 离线') +
        (service.managedByUs ? ` · PID ${service.pid}` : service.running ? ' · 非托管' : '') + idle;
      badge.title = service.lastError || '';
    }
  }

  function enqueue(task) {
    writes = writes.then(task).catch(() => window.showToast('视觉定位设置更新失败，请重试'));
  }

  function save(input) {
    clearTimeout(timers.get(input));
    timers.delete(input);
    if (input === key) {
      const apiKey = key.value.trim();
      if (!apiKey) return;
      enqueue(async () => {
        showStatus({ pointerSecretStatus: await post('/api/pointer/key', { apiKey }) });
        window.showToast('本地密钥已更新');
      });
      return;
    }
    if (input.type === 'number' && (!input.value || !input.checkValidity())) {
      window.showToast('空闲秒数应为 1 至 2147483 的整数');
      return;
    }
    const path = input.dataset.field;
    const value = input.type === 'checkbox' ? input.checked : input.type === 'number' ? input.valueAsNumber : input.value;
    const patch = path.split('.').reduceRight((child, name) => ({ [name]: child }), value);
    const ticket = { input };
    pending.add(ticket);
    enqueue(async () => {
      try {
        const result = await post('/api/config', patch);
        for (const config of [window.draft, window.state.config]) {
          config.pointerLane = structuredClone(result.config.pointerLane);
          config.actionDiffDefault = result.config.actionDiffDefault;
        }
        showStatus(result);
        window.showToast(path === 'pointerLane.mode' ? '视觉定位模式已切换' : '设置已生效');
      } finally {
        pending.delete(ticket);
        syncFields();
      }
    });
  }

  function syncFields() {
    for (const input of root.querySelectorAll('[data-field]')) {
      if (timers.has(input) || [...pending].some(item => item.input === input) ||
          (input === document.activeElement && ['text', 'number'].includes(input.type))) continue;
      const value = input.dataset.field.split('.').reduce((obj, name) => obj[name], window.draft);
      if (input.type === 'checkbox') input.checked = value;
      else input.value = value;
    }
  }

  async function refresh(silent = true) {
    if (polling) return;
    polling = true;
    try {
      showStatus(await window.api('/api/pointer/status'));
      if (!silent) window.showToast('状态已刷新');
    } catch {
      find('#pointer-service').textContent = '状态获取失败';
    } finally { polling = false; }
  }

  async function run(btn) {
    const action = btn.dataset.action;
    if (action === 'clear') {
      clearTimeout(timers.get(key));
      timers.delete(key);
      key.value = '';
      enqueue(async () => {
        showStatus({ pointerSecretStatus: await post('/api/pointer/key/clear') });
        window.showToast('本地密钥已清除');
      });
      return;
    }
    for (const input of [...timers.keys()]) save(input);
    btn.disabled = true;
    const output = find('#pointer-result');
    if (action === 'test') output.textContent = '测试中…';
    try {
      await writes;
      if (action === 'status') return await refresh(false);
      const result = await post('/api/pointer/' + action);
      if (action === 'test') {
        output.textContent = `${result.ok ? '成功' : '未连通'} · ${result.latencyMs} ms · ${result.detail}`;
      } else {
        showStatus(result);
        window.showToast(result.detail);
      }
    } catch {
      if (action === 'test') output.textContent = '测试请求失败';
      else window.showToast('服务操作失败');
    } finally { btn.disabled = false; }
  }

  function mount() {
    root = document.getElementById('pointer-lane-card');
    root.className = 'card stack';
    root.innerHTML = `
      <div class="card-title">🎯 视觉定位通道 · Pointer Lane</div>
      <label class="row between">模式<select data-field="pointerLane.mode">
        <option value="off">关闭</option><option value="local_dexter">本地 Dexter-1</option>
        <option value="external_api">外部视觉 API</option><option value="auto">自动回退</option>
      </select></label>
      ${toggle('pointerLane.autoFallbackToOcr', '视觉定位未命中时自动回退 OCR/UIA')}
      ${toggle('actionDiffDefault', '动作默认附带变化回执 (Action-with-Diff)')}
      <div class="row between"><strong>本地 Dexter-1</strong><span class="badge" id="pointer-service"></span></div>
      ${field('pointerLane.localDexter.url', '服务地址')}
      ${field('pointerLane.localDexter.healthUrl', '健康检查地址')}
      ${field('pointerLane.localDexter.startCommand', '启动命令（请勿写入密钥）')}
      ${toggle('pointerLane.localDexter.autoStart', '按需自动拉起')}
      ${toggle('pointerLane.localDexter.idleReleaseEnabled', '空闲自动释放显存')}
      ${field('pointerLane.localDexter.idleReleaseSeconds', '空闲秒数', 'number')}
      <div class="row">${button('start', '启动服务')}${button('stop', '停止释放显存')}${button('status', '刷新状态')}</div>
      <strong>外部视觉 API</strong>
      <div class="muted">兼容苍蓝中枢、OpenRouter、OpenAI 和 Ollama</div>
      ${field('pointerLane.externalApi.baseUrl', 'Base URL')}
      ${field('pointerLane.externalApi.model', 'Model 名称')}
      <label class="row between">坐标尺度<select data-field="pointerLane.externalApi.coordScale">
        <option>auto</option><option>1000</option><option>pixel</option>
      </select></label>
      <label class="stack">API Key <span class="muted" id="pointer-secret"></span>
        <input type="password" autocomplete="new-password" spellcheck="false" placeholder="输入新密钥以替换">
      </label>
      <div class="row">${button('clear', '清除密钥')}${button('test', '测试连通性')}</div>
      <div class="muted" id="pointer-result" role="status"></div>`;
    key = find('input[type=password]');
    root.addEventListener('input', ({ target }) => {
      if (!['text', 'number', 'password'].includes(target.type)) return;
      clearTimeout(timers.get(target));
      timers.set(target, setTimeout(() => save(target), 260));
    });
    root.addEventListener('change', ({ target }) => {
      if (target.matches('select,input[type=checkbox]')) save(target);
    });
    key.addEventListener('blur', () => {
      if (timers.has(key)) save(key);
      key.value = '';
    });
    root.addEventListener('click', ({ target }) => {
      const btn = target.closest('[data-action]');
      if (btn) run(btn);
    });
    setInterval(() => {
      if (!document.hidden && root.getClientRects().length) refresh();
    }, 5000);
  }

  window.renderPointerLane = (reload = false) => {
    if (!window.draft?.pointerLane) return;
    if (!root) mount();
    syncFields();
    showStatus(window.state);
    if (reload) refresh();
  };
})();
