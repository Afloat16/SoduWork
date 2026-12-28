(function (global) {
  'use strict';
  function normalizeSingleLineInput(input) {
    const raw = String(input.value || '');
    const clean = raw.replace(/[\r\n]/g, '');
    if (clean === raw) return;
    const start = typeof input.selectionStart === 'number' ? input.selectionStart : raw.length;
    const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : start;
    const removedBeforeStart = (raw.slice(0, start).match(/[\r\n]/g) || []).length;
    const removedBeforeEnd = (raw.slice(0, end).match(/[\r\n]/g) || []).length;
    input.value = clean;
    try {
      input.setSelectionRange(
        Math.max(0, Math.min(clean.length, start - removedBeforeStart)),
        Math.max(0, Math.min(clean.length, end - removedBeforeEnd))
      );
    } catch (_) { /* Some native input implementations do not expose selection APIs. */ }
  }
  function bindSingleLineInput(input) {
    input.addEventListener('beforeinput', event => {
      if (event.inputType === 'insertLineBreak' || event.inputType === 'insertParagraph') event.preventDefault();
    });
    input.addEventListener('input', () => normalizeSingleLineInput(input));
  }
  function transitionMessage(error) {
    if (error?.code === 'AUTH_TRANSITION_PENDING') return '正在完成账号切换，请稍后重试登录。';
    if (['STALE_AUTH_OPERATION', 'STALE_TASK_SCOPE'].includes(error?.code) ||
        (error?.error || error?.message) === '账号或服务已变化，请重新打开这条对话')
      return '账号或服务已变化，请重新登录。';
    return '';
  }
  // A fold of light on each side of the form. Only focus and pointer positions
  // drive the animation. The artwork never reads a field's value.
  function mountLight(gate) {
    const canvas = gate.querySelector('.ac-tide');
    if (!canvas?.getContext || !global.ResizeObserver) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const mark = gate.querySelector('.ac-mark');
    const motion = global.matchMedia('(prefers-reduced-motion: reduce)');
    const contrast = global.matchMedia('(forced-colors: active)');
    const events = new AbortController();
    const options = { signal: events.signal };
    const style = global.getComputedStyle(gate);
    const color = key => style.getPropertyValue('--tide-' + key).trim();
    let shades;
    let frame = 0, start = 0, last = 0, width = 0, height = 0, scale = 1;
    let x = 0, y = 0, fold = 0, targetX = 0, targetY = 0, targetFold = 0;

    // A family of cubic sections creates a bright seam where adjacent strands
    // meet. Reflect the second surface, varying the pitch to avoid symmetry.
    function surface(right, phase) {
      const [sea, ice, deep, mist, clear] = shades;
      const narrow = width < 830;
      const dir = right ? -1 : 1;
      const span = narrow ? width * .59 : Math.min(width * .51, (width - 180) * .5);
      const rise = narrow ? Math.min(325, height * .39, width * .68) : Math.min(height, width * .76);
      const center = narrow ? height * .239 : height * .42;
      const drift = dir * x * .064 + phase * (right ? -.078 : .074);
      const pitch = (y * .084 + fold * .11 + phase * .065) * (narrow ? .56 : 1);
      const turn = (narrow && right) ? -.8 : 1;
      ctx.save();
      ctx.translate(right ? width : 0, center);
      ctx.scale(dir, turn);
      const paint = ctx.createLinearGradient(0, 0, span, 0);
      paint.addColorStop(0, right ? sea : deep);
      const flare = .48 + drift + fold * .115;
      paint.addColorStop(flare - .22, right ? ice : sea);
      paint.addColorStop(flare, right ? deep : ice);
      paint.addColorStop(flare + .15, right ? sea : deep);
      paint.addColorStop(.87, mist);
      paint.addColorStop(1, clear);
      ctx.strokeStyle = paint;
      const count = narrow ? 76 : 122;
      for (let i = 0; i <= count; i++) {
        const fraction = i / count;
        const t = fraction - .096 * Math.sin(fraction * Math.PI * 2);
        const u = Math.sin(t * Math.PI);
        const curl = Math.cos(t * Math.PI + phase * .65 + dir * .48);
        const waist = (.49 + drift + .18 * curl - fold * .06) * span;
        const crest = ((right ? .038 : -.085) + pitch + t * .145 - u * .11) * rise;
        const dx = .19 * span, dy = (.21 * curl + .135) * rise;
        const reach = (.92 + .08 * t) * span;
        const tail = narrow ? .015 : .14;
        ctx.beginPath();
        ctx.moveTo(-.03 * span, ((right ? -.176 : .05) + t * .37 + pitch * .4) * rise);
        ctx.bezierCurveTo(span * .17, (-.24 + .41 * t + pitch + dir * .114) * rise,
          waist - dx, crest - dy, waist, crest);
        ctx.bezierCurveTo(waist + dx, crest + dy,
          span * .79, (tail + .12 + t * .14 - u * .23 + pitch) * rise,
          reach, (tail + t * .095 + pitch * .5) * rise);
        ctx.globalAlpha = (.09 + .41 * u * u + .27 * Math.pow(t, 10)) * (narrow ? .78 : 1);
        ctx.lineWidth = i % 9 === 0 ? .98 : .62;
        ctx.stroke();
      }
      ctx.restore();
    }

    function draw(now) {
      frame = 0;
      if (document.hidden || !width || !height || !shades?.every(Boolean) || contrast.matches) return;
      const still = motion.matches;
      if (!still && now - last < 32) { requestDraw(); return; }
      const ease = still ? 1 : 1 - Math.exp(-Math.min(now - last, 80) / 170);
      last = now;
      x += (targetX - x) * ease;
      y += (targetY - y) * ease;
      fold = still ? 0 : fold + (targetFold - fold) * ease;
      const progress = still ? 1 : Math.min(1, Math.max(0, (now - start) / 4300));
      const phase = Math.sin(progress * 2 * Math.PI) * (1 - progress * progress);
      ctx.setTransform(scale, 0, 0, scale, 0, 0);
      ctx.clearRect(0, 0, width, height);
      surface(false, phase);
      surface(true, phase);
      if (!still) {
        mark.style.transform = 'perspective(420px) rotateX(' + (-y * 11) + 'deg) rotateY(' +
          (x * 16) + 'deg) translateY(' + (phase * -7 + fold * 3) + 'px)';
        if (progress < 1 || Math.abs(x - targetX) + Math.abs(y - targetY) +
            Math.abs(fold - targetFold) > .002) requestDraw();
      }
    }
    function requestDraw() {
      if (!frame) frame = global.requestAnimationFrame(draw);
    }
    function refreshShades() {
      if (!width || !height) return;
      shades = ['sea', 'ice', 'deep', 'mist', 'clear'].map(color);
      requestDraw();
    }
    function resize() {
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      if (!width || !height) return;
      scale = Math.min(global.devicePixelRatio || 1, 2, 2400 / width, 1700 / height);
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      if (!start) start = global.performance.now();
      refreshShades();
    }
    function reset() {
      targetX = targetY = 0;
      if (motion.matches) mark.style.removeProperty('transform');
      requestDraw();
    }
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    // The skin can change without resizing the canvas.
    const themeObserver = new MutationObserver(refreshShades);
    themeObserver.observe(document.documentElement, {
      attributeFilter: ['data-theme', 'data-character', 'data-skin', 'style']
    });
    gate.addEventListener('pointermove', event => {
      if (motion.matches || event.pointerType === 'touch' || !width || !height) return;
      targetX = event.clientX / width * 2 - 1;
      targetY = event.clientY / height * 2 - 1;
      requestDraw();
    }, options);
    gate.addEventListener('pointerleave', reset, options);
    function focusChanged() {
      targetFold = gate.querySelector('[data-auth-password]:focus-within, [data-auth-confirm]:focus-within') ? 1 : 0;
      requestDraw();
    }
    gate.addEventListener('focusin', focusChanged, options);
    gate.addEventListener('focusout', focusChanged, options);
    motion.addEventListener('change', reset, options);
    contrast.addEventListener('change', resize, options);
    document.addEventListener('visibilitychange', requestDraw, options);
    return () => {
      observer.disconnect();
      themeObserver.disconnect();
      events.abort();
      global.cancelAnimationFrame(frame);
    };
  }

  function mount(gate, hooks) {
    const ui = global.AccountUI;
    // Established accounts may use a username, employee number, or email.
    // Email verification is an explicit registration / recovery flow instead
    // of the default login mode.
    let mode = 'password', policy = null, revision = 0, busy = false, sending = null, submission = null;
    let policyError = false;
    let legalLocales = {};
    let challenge = null, cooldownUntil = 0, clock = null;
    let delivery = null, deliveryTimer = null, disposed = false, statusSource = '';
    let fieldError = null;
    gate.classList.add('ac-auth');
    gate.innerHTML = '<main class="soduwork-auth-card ac-auth-card">' +
      '<canvas class="ac-tide" aria-hidden="true"></canvas>' +
      '<div class="ac-auth-tools">' +
      '<button type="button" class="ac-service-toggle" popovertarget="acAuthService">服务连接</button>' +
      '<div id="acAuthService" class="ac-service-menu" popover>' +
      '<span class="soduwork-auth-hub" id="acAuthServer">连接 <b></b></span>' +
      '<button type="button" class="ac-link" data-edit-hub aria-describedby="acAuthServer" aria-haspopup="dialog" hidden>更改地址</button>' +
      '<div class="soduwork-auth-recovery" hidden><button type="button" class="soduwork-auth-retry" hidden>重试连接</button></div>' +
      '</div></div>' +
      '<section class="ac-auth-content" aria-labelledby="soduWorkAuthTitle">' +
      '<header class="ac-auth-heading"><div class="ac-wordmark"><span class="ac-mark" aria-hidden="true"><img src="icon.png" alt="" width="88" height="88" draggable="false"><i></i><i></i></span><b>SoduWork</b></div>' +
      '<p class="ac-tagline"></p><h1 id="soduWorkAuthTitle">登录 SoduWork</h1><p class="ac-auth-intro" hidden></p></header>' +
      '<form class="soduwork-auth-form ac-auth-form" novalidate>' +
      '<label class="ac-account-field"><span class="ac-account-label">账号</span><input id="soduWorkAuthAccount" name="username" type="text" autocomplete="username" maxlength="254" placeholder="输入账号" aria-describedby="acAccountError acAccountErrorHint" required>' +
      '<span id="acAccountError" class="ac-field-error" aria-live="polite" hidden></span><span id="acAccountErrorHint" class="ac-status ac-field-hint" hidden></span></label>' +
      '<label data-auth-code><span>邮箱验证码</span><span class="ac-code-row"><input id="acEmailCode" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" placeholder="6 位验证码" aria-describedby="acCodeError">' +
      '<button type="button" class="ac-secondary" data-send-code>获取验证码</button></span>' +
      '<span id="acCodeError" class="ac-field-error" aria-live="polite" hidden></span></label>' +
      '<label data-auth-password hidden><span class="ac-password-label">密码</span><span class="ac-password-row"><input id="soduWorkAuthPassword" type="password" autocomplete="current-password" maxlength="128" placeholder="输入密码" aria-describedby="acPasswordError">' +
      '<button type="button" class="ac-text" data-password-toggle="soduWorkAuthPassword" aria-label="显示密码" aria-pressed="false">显示</button></span><span id="acPasswordRequirements" class="ac-status" hidden></span>' +
      '<span id="acPasswordError" class="ac-field-error" aria-live="polite" hidden></span></label>' +
      '<label data-auth-confirm hidden><span>确认密码</span><input id="acConfirmPassword" type="password" autocomplete="new-password" maxlength="128" placeholder="再次输入密码" aria-describedby="acConfirmError">' +
      '<span id="acConfirmError" class="ac-field-error" aria-live="polite" hidden></span></label>' +
      '<div class="ac-consent" data-auth-consent hidden><label><input id="acConsent" type="checkbox"><span>我已阅读并同意</span></label>' +
      '<button type="button" class="ac-link" data-legal="terms">《用户协议》</button><span data-consent-and>和</span><button type="button" class="ac-link" data-legal="privacy">《隐私政策》</button></div>' +
      '<div class="soduwork-auth-status" role="status" aria-live="polite"></div>' +
      '<div class="ac-status" data-mail-availability hidden><span data-mail-message></span> ' +
      '<button type="button" class="ac-link" data-recheck-policy>重新检查</button></div>' +
      '<button class="soduwork-auth-submit sw-btn sw-btn-primary" type="submit"><span>登录</span></button></form>' +
      '<nav class="ac-auth-links"><button type="button" class="ac-link" data-auth-mode="resetPassword">忘记密码</button>' +
      '<button type="button" class="ac-link" data-auth-mode="register">创建账号</button></nav>' +
      '<button type="button" class="ac-link ac-auth-back" data-auth-mode="password" hidden>返回登录</button></section>' +
      '<footer class="ac-auth-footer"><button type="button" class="ac-link" data-legal="terms">用户协议</button>' +
      '<button type="button" class="ac-link" data-legal="privacy">隐私政策</button></footer></main>';
    const form = gate.querySelector('form'), account = gate.querySelector('#soduWorkAuthAccount');
    const password = gate.querySelector('#soduWorkAuthPassword'), confirm = gate.querySelector('#acConfirmPassword');
    const code = gate.querySelector('#acEmailCode'), consent = gate.querySelector('#acConsent');
    const status = gate.querySelector('.soduwork-auth-status'), submit = gate.querySelector('[type="submit"]');
    const send = gate.querySelector('[data-send-code]');
    const fieldErrors = new Map([
      [account, gate.querySelector('#acAccountError')],
      [code, gate.querySelector('#acCodeError')],
      [password, gate.querySelector('#acPasswordError')],
      [confirm, gate.querySelector('#acConfirmError')]
    ]);
    const accountErrorHint = gate.querySelector('#acAccountErrorHint');
    const consentRequiredMessage = '请阅读并同意用户协议和隐私政策。';
    const api = () => hooks.api();
    const tx = value => (global.SoduWorkI18n && typeof global.SoduWorkI18n.translateText === 'function')
      ? global.SoduWorkI18n.translateText(String(value || '')) : String(value || '');
    function passwordRequirements() {
      return '密码需为 {min} 至 {max} 个字符。'.replace('{min}', policy?.passwordMinLength || 8).replace('{max}', password.maxLength || 128);
    }
    function refreshPasswordRequirements() {
      const hint = gate.querySelector('#acPasswordRequirements');
      // Referenced hidden text is still read as an accessible description.
      hint.hidden = mode === 'password' || fieldError?.input === password;
      password.setAttribute('aria-describedby', hint.hidden ? 'acPasswordError' : 'acPasswordRequirements');
      hint.textContent = tx(passwordRequirements());
    }
    function setStatus(message, kind) {
      clearFieldError();
      statusSource = String(message || '');
      status.textContent = tx(statusSource);
      status.className = 'soduwork-auth-status' + (kind ? ' is-' + kind : '');
    }
    function clearFieldError() {
      const wasPassword = fieldError?.input === password;
      fieldError = null;
      if (wasPassword) refreshPasswordRequirements();
      for (const [input, error] of fieldErrors) {
        input.removeAttribute('aria-invalid');
        error.hidden = true;
        error.textContent = '';
      }
      accountErrorHint.hidden = true;
      accountErrorHint.textContent = '';
    }
    function refreshFieldError() {
      if (!fieldError) return;
      const { input, message, hint } = fieldError;
      const error = fieldErrors.get(input);
      error.hidden = false;
      error.textContent = tx(message);
      if (input === password) refreshPasswordRequirements();
      accountErrorHint.hidden = !hint;
      accountErrorHint.textContent = hint ? tx(hint) : '';
    }
    function showFieldError(input, message, hint = '') {
      setStatus('');
      fieldError = { input, message, hint };
      input.setAttribute('aria-invalid', 'true');
      refreshFieldError();
      input.focus();
    }
    function modeCopy() {
      return mode === 'register'
        ? { title: '创建你的账号', intro: '验证邮箱后即可使用，无需等待审核' }
        : mode === 'resetPassword'
          ? { title: '找回密码', intro: '验证邮箱后，设置新的登录密码' }
          : { title: '登录 SoduWork', intro: '' };
    }
    function refreshLocale() {
      const copy = modeCopy();
      const text = (selector, source) => {
        const node = gate.querySelector(selector);
        if (node) node.textContent = tx(source);
      };
      text('.ac-service-toggle', '服务连接');
      text('.ac-tagline', '你的 AI 协作工作台');
      text('h1', copy.title); text('.ac-auth-intro', copy.intro);
      text('[data-auth-code] > span', '邮箱验证码');
      text('[data-send-code]', '获取验证码');
      text('.ac-password-label', mode === 'password' ? '密码' : '设置密码');
      text('[data-auth-confirm] > span', '确认密码');
      const toggle = gate.querySelector('[data-password-toggle]');
      if (toggle) {
        const shown = password.type === 'text';
        toggle.textContent = tx(shown ? '隐藏' : '显示');
        toggle.setAttribute('aria-label', tx(shown ? '隐藏密码' : '显示密码'));
        toggle.setAttribute('aria-pressed', String(shown));
      }
      const passwordLogin = mode === 'password';
      text('.ac-account-label', passwordLogin ? '账号' : '邮箱');
      account.placeholder = tx(passwordLogin ? '账号' : 'name@example.com');
      password.placeholder = tx(passwordLogin ? '密码' : '输入密码');
      confirm.placeholder = tx('再次输入密码');
      const consentText = gate.querySelector('.ac-consent label span');
      if (consentText) consentText.textContent = tx('我已阅读并同意');
      text('[data-consent-and]', '和');
      gate.querySelectorAll('[data-legal]').forEach(node => {
        node.textContent = tx(node.dataset.legal === 'privacy' ? '隐私政策' : '用户协议');
      });
      text('[data-recheck-policy]', '重新检查');
      text('.soduwork-auth-retry', '重试连接');
      text('[data-auth-mode="register"]', '创建账号');
      text('[data-auth-mode="resetPassword"]', '忘记密码');
      text('.ac-auth-back', '返回登录');
      text('[data-edit-hub]', '更改地址');
      gate.querySelector('[data-edit-hub]').title = tx('更改地址');
      gate.querySelector('.soduwork-auth-retry').title = tx('重试连接');
      text('#acHubTitle', '服务连接');
      text('.ac-hub-dialog label', 'SoduWork 服务地址');
      text('.ac-hub-dialog .soduwork-auth-connect', '保存并连接');
      text('.ac-hub-cancel', '取消');
      const hub = gate.querySelector('.soduwork-auth-hub');
      if (hub && hub.firstChild && hub.firstChild.nodeType === 3) hub.firstChild.nodeValue = tx('连接 ');
      if (!busy) text('.soduwork-auth-submit span', actionLabel());
      refreshCooldown(); refreshAvailability(); refreshPasswordRequirements(); refreshFieldError();
      if (statusSource) status.textContent = tx(statusSource);
    }
    function actionLabel() { return mode === 'register' ? '注册并进入工作区' : mode === 'resetPassword' ? '重置密码' : '登录'; }
    function supportsEmail() { return typeof policy?.mailReady === 'boolean'; }
    function canMail() { return !policyError && policy?.mailReady === true; }
    function refreshAvailability() {
      const unavailable = policyError || !!policy && !canMail();
      gate.querySelector('[data-mail-availability]').hidden = mode === 'password' || !unavailable;
      gate.querySelector('[data-mail-message]').textContent = tx(policyError
        ? '暂时无法读取邮件服务状态，请重新检查。'
        : !unavailable ? '' : !supportsEmail()
        ? '当前服务版本不支持邮箱验证，请更新服务或使用密码登录。'
        : '管理员尚未配置或启用邮件服务，请联系管理员，或使用密码登录。');
    }
    function identityScope() {
      const bridge = api(), identity = bridge?.clientAuthSnapshot?.() || {};
      return JSON.stringify([bridge?.hubBase?.() || '', identity.clientId || '', identity.user?.id || '']);
    }
    function current(state, authenticated = false) { return !disposed && gate.hidden !== true && gate.isConnected !== false &&
      state.revision === revision && (authenticated ? state.hub === api()?.hubBase?.() : state.scope === identityScope()) &&
      state.email === account.value.trim(); }
    function stamp() { return { revision, email: account.value.trim(), scope: identityScope(), hub: api()?.hubBase?.() }; }
    function stopDelivery() {
      delivery = null;
      if (deliveryTimer !== null) clearTimeout(deliveryTimer);
      deliveryTimer = null;
    }
    function deliveryMessage(result) {
      if (result.deliveryState === 'sent') return '邮件服务已发送验证码，请查看邮箱（包括垃圾邮件）。';
      if (result.deliveryState === 'expired') return '验证码已过期，请重新获取。';
      if (['MAIL_NOT_READY', 'SMTP_AUTH_FAILED', 'SMTP_TLS_FAILED', 'MAIL_INTERNAL_ERROR'].includes(result.errorCode))
        return '邮件服务暂不可用，请联系管理员检查邮件配置。';
      if (result.errorCode === 'SMTP_RECIPIENT_REJECTED') return '收件邮箱拒收了验证码，请核对邮箱地址后稍后重试。';
      if (result.deliveryState === 'failed') return '验证码邮件发送失败，请稍后重试；持续失败请联系管理员。';
      return '暂未确认邮件发送结果，请先查看邮箱（包括垃圾邮件），未收到可稍后重试。';
    }
    function finishDelivery(result) {
      stopDelivery();
      if (['failed', 'expired'].includes(result.deliveryState)) challenge = null;
      setStatus(deliveryMessage(result), result.deliveryState === 'sent' ? 'success' :
        ['failed', 'expired'].includes(result.deliveryState) ? 'error' : 'working');
    }
    function watchDelivery(state, result) {
      stopDelivery();
      if (!['queued', 'sending', 'retry'].includes(result.deliveryState)) return;
      const request = delivery = { state, id: result.challengeId, until: Date.now() + 60000, attempts: 0 };
      async function poll() {
        deliveryTimer = null;
        if (delivery !== request || !current(state) || busy) { if (delivery === request) stopDelivery(); return; }
        if (Date.now() >= request.until || request.attempts >= 20) { finishDelivery({ deliveryState: 'unknown' }); return; }
        request.attempts++;
        try {
          const latest = await api().clientAccountAction('emailChallengeStatus', { challengeId: request.id });
          if (delivery !== request || !current(state) || busy) { if (delivery === request) stopDelivery(); return; }
          if (!latest?.ok) {
            // Old Hubs and unavailable challenges stop here; never loop on 404 or a lost identity.
            if ([400, 401, 403, 404, 405].includes(latest?.status)) { finishDelivery({ deliveryState: 'unknown' }); return; }
          } else if (latest.challengeId !== request.id || !latest.deliveryState) {
            finishDelivery({ deliveryState: 'unknown' }); return;
          } else if (!['queued', 'sending', 'retry'].includes(latest.deliveryState)) {
            finishDelivery(latest); return;
          }
        } catch (_) {
          if (delivery !== request || !current(state) || busy) { if (delivery === request) stopDelivery(); return; }
        }
        deliveryTimer = setTimeout(poll, Math.min(3000, Math.max(0, request.until - Date.now())));
      }
      deliveryTimer = setTimeout(poll, 1000);
    }
    function refreshCooldown() {
      const seconds = Math.max(0, Math.ceil((cooldownUntil - Date.now()) / 1000));
      send.textContent = sending ? tx('正在发送…') : seconds ? seconds + ' ' + tx('秒后重发') : tx('获取验证码');
      send.disabled = mode === 'password' || busy || sending || seconds > 0 || !canMail();
      if (!seconds && clock) { clearInterval(clock); clock = null; }
    }
    function setBusy(value, label) {
      busy = !!value;
      if (busy) stopDelivery();
      else form.classList.remove('is-masking-password');
      form.querySelectorAll('input,button').forEach(el => { el.disabled = busy; });
      gate.querySelectorAll('[data-edit-hub], .soduwork-auth-retry, .ac-hub-dialog input, .ac-hub-dialog button').forEach(el => { el.disabled = busy; });
      gate.querySelectorAll('[data-auth-mode]').forEach(el => { el.disabled = busy || (el.dataset.authMode === 'register' && policy?.allowSelfRegistration === false); });
      submit.querySelector('span').textContent = tx(label || (busy ? '正在处理…' : actionLabel()));
      submit.classList.toggle('is-busy', busy); refreshCooldown();
    }
    function finishSubmission(state) {
      if (submission !== state) return;
      submission = null;
      setBusy(false);
    }
    function invalidate() {
      stopDelivery(); revision++; challenge = null; submission = null; sending = null;
      cooldownUntil = 0;
      if (clock) clearInterval(clock);
      clock = null;
      password.value = ''; confirm.value = ''; code.value = ''; password.type = 'password';
      consent.checked = false; legalLocales = {};
      setBusy(false); setStatus(''); refreshLocale();
    }
    function changeMode(next) {
      if (busy || !['password', 'register', 'resetPassword'].includes(next)) return;
      stopDelivery();
      revision++; mode = next; challenge = null; code.value = ''; password.value = ''; confirm.value = '';
      password.type = 'password'; consent.checked = false;
      gate.querySelector('[data-password-toggle]').textContent = tx('显示');
      const login = mode === 'password';
      gate.querySelector('.ac-auth-links').hidden = !login;
      gate.querySelector('[data-auth-mode="resetPassword"]').hidden = !login;
      gate.querySelector('.ac-auth-back').hidden = login;
      gate.querySelector('.ac-auth-intro').hidden = login;
      gate.querySelector('[data-auth-code]').hidden = mode === 'password';
      gate.querySelector('[data-auth-password]').hidden = false;
      gate.querySelector('[data-auth-confirm]').hidden = !['register', 'resetPassword'].includes(mode);
      gate.querySelector('[data-auth-consent]').hidden = mode !== 'register';
      gate.querySelector('.ac-password-label').textContent = tx(mode === 'password' ? '密码' : '设置密码');
      const passwordLogin = mode === 'password';
      gate.querySelector('.ac-account-label').textContent = tx(passwordLogin ? '账号' : '邮箱');
      account.type = passwordLogin ? 'text' : 'email';
      account.maxLength = 254;
      account.placeholder = tx(passwordLogin ? '账号' : 'name@example.com');
      password.autocomplete = mode === 'password' ? 'current-password' : 'new-password';
      setStatus(''); refreshAvailability();
      setBusy(false); refreshLocale();
      if (!global.matchMedia?.('(pointer: coarse)').matches) account.focus({ preventScroll: true });
    }
    bindSingleLineInput(account);
    account.addEventListener('input', () => { stopDelivery(); revision++; challenge = null; code.value = ''; setStatus(''); });
    for (const input of [code, password, confirm]) {
      input.addEventListener('input', () => {
        if (fieldError?.input === input || (input === password && fieldError?.input === confirm)) clearFieldError();
      });
    }
    code.addEventListener('input', () => { code.value = code.value.replace(/\D/g, '').slice(0, 6); });
    consent.addEventListener('change', () => {
      if (mode === 'register' && consent.checked && policy?.requiredConsentVersions?.terms && policy?.requiredConsentVersions?.privacy &&
          status.classList.contains('is-error') && statusSource === consentRequiredMessage) setStatus('');
    });
    gate.querySelectorAll('[data-auth-mode]').forEach(button => button.addEventListener('click', () => changeMode(button.dataset.authMode)));
    gate.querySelectorAll('[data-legal]').forEach(button => button.addEventListener('click', () => ui.legal(gate, policy?.legalDocuments || [], button.dataset.legal, {
      returnLabel: mode === 'register' ? '返回注册' : mode === 'resetPassword' ? '返回找回密码' : '返回登录',
      requiredVersions: policy?.requiredConsentVersions,
      onSelection: doc => { if (doc?.key) legalLocales[doc.key] = { version: doc.version, locale: doc.locale || '' }; },
      getScope: identityScope,
      load: typeof api()?.clientAuthPolicy === 'function' ? () => api().clientAuthPolicy() : undefined,
      onLoaded: result => setPolicy(result)
    })));
    ui.bindPassword(gate);
    const visibilityToggle = gate.querySelector('[data-password-toggle]');
    function syncEyes(target) {
      // Preserve the expression when a click moves focus to Submit or disables the fields.
      if (busy || target === submit) return;
      const field = target === visibilityToggle ? password : target;
      form.classList.toggle('is-masking-password',
        (field === password || field === confirm) && field.type === 'password' && !field.matches(':placeholder-shown'));
    }
    form.addEventListener('focusin', event => syncEyes(event.target));
    form.addEventListener('focusout', event => syncEyes(event.relatedTarget));
    form.addEventListener('input', () => syncEyes(document.activeElement));
    visibilityToggle.addEventListener('click', () => syncEyes(visibilityToggle));
    form.addEventListener('keydown', event => {
      if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey || !confirm.getClientRects().length) return;
      // Keep the two password fields adjacent in keyboard order without removing
      // the visibility button from navigation or changing ordinary sign-in.
      const fields = [...form.querySelectorAll('input,button')].filter(node => !node.disabled && node.getClientRects().length);
      if (!fields.includes(confirm) || !fields.includes(visibilityToggle)) return;
      fields.splice(fields.indexOf(visibilityToggle), 1);
      fields.splice(fields.indexOf(confirm) + 1, 0, visibilityToggle);
      const index = fields.indexOf(event.target), next = fields[index + (event.shiftKey ? -1 : 1)];
      if (index < 0 || !next) return;
      event.preventDefault(); next.focus();
    });
    const menu = gate.querySelector('.ac-service-menu');
    menu.addEventListener('click', event => {
      if (!event.target.closest('button')) return;
      menu.hidePopover();
      gate.querySelector('.ac-service-toggle').focus({ preventScroll: true });
    }, true);
    gate.querySelector('.soduwork-auth-retry').addEventListener('click', hooks.retry);
    gate.querySelector('[data-recheck-policy]').addEventListener('click', () => {
      if (busy || sending) return;
      stopDelivery();
      revision++; challenge = null; code.value = '';
      hooks.retry();
    });
    send.addEventListener('click', async () => {
      if (mode === 'password') return;
      if (!ui.email(account.value)) return showFieldError(account, '请输入有效的邮箱地址。');
      if (!canMail() || sending || busy || cooldownUntil > Date.now()) return;
      const state = stamp(); sending = state; refreshCooldown(); setStatus('');
      try {
        const result = ui.check(await api().clientAccountAction('emailChallenge', {
          email: state.email, purpose: mode === 'register' ? 'register' : 'reset_password'
        }));
        if (!current(state)) return;
        challenge = { id: result.challengeId, email: state.email, expires: Date.now() + result.expiresIn * 1000 };
        cooldownUntil = Date.now() + result.retryAfter * 1000;
        setStatus('验证码发送请求已受理，正在确认发送结果…', 'working'); code.focus();
        if (['queued', 'sending', 'retry'].includes(result.deliveryState)) watchDelivery(state, result);
        else if (result.deliveryState) finishDelivery(result);
        else setStatus('验证码发送请求已受理，请查看邮箱（包括垃圾邮件）；未收到可稍后重试。', 'working');
        if (clock) clearInterval(clock);
        clock = setInterval(refreshCooldown, 1000);
      } catch (error) {
        if (!current(state)) return;
        setStatus(transitionMessage(error) || ui.error(error), 'error');
      }
      finally { if (sending === state) { sending = null; refreshCooldown(); } }
    });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (busy) return;
      const value = account.value.trim();
      if (mode === 'password' && value.length < 3) return showFieldError(account, '请输入有效的邮箱或账号。');
      if (mode !== 'password') {
        if (!ui.email(value)) return showFieldError(account, '请输入有效的邮箱地址。');
        if (!challenge || challenge.email !== value || challenge.expires <= Date.now()) {
          return showFieldError(code, '请先获取有效的邮箱验证码。');
        }
        if (!ui.code(code.value)) return showFieldError(code, '请输入 6 位验证码。');
      }
      if (!password.value) return showFieldError(password, '请输入密码。');
      if (['register', 'resetPassword'].includes(mode)) {
        if (password.value.length < (policy?.passwordMinLength || 8)) return showFieldError(password, passwordRequirements());
        if (password.value !== confirm.value) return showFieldError(confirm, '两次输入的密码不一致。');
      }
      if (mode === 'register' && (!consent.checked || !policy?.requiredConsentVersions?.terms || !policy?.requiredConsentVersions?.privacy)) {
        setStatus(consentRequiredMessage, 'error'); consent.focus(); return;
      }
      const state = stamp(), action = mode;
      const payload = { email: value, password: password.value, newPassword: password.value,
        challengeId: challenge?.id || '', code: code.value, consents: policy?.requiredConsentVersions || {} };
      if (action === 'register') payload.consentLocales = Object.fromEntries(['terms', 'privacy'].map(kind => {
        const selected = ui.legalSelection?.(policy?.legalDocuments || policy?.legalDocumentLocales, kind, global.SoduWorkI18n?.getLocale?.() || 'zh-CN', policy?.requiredConsentVersions?.[kind]).document;
        const read = legalLocales[kind];
        return [kind, (read?.version === policy?.requiredConsentVersions?.[kind] ? read.locale : selected?.locale) || ''];
      }));
      submission = state;
      let enteringWorkspace = false;
      setBusy(true); setStatus('');
      try {
        const result = ui.check(await (action === 'password' && (!ui.email(value) || (policy && !supportsEmail()))
          ? api().clientLogin({ account: value, password: password.value })
          : api().clientAccountAction(action, payload)));
        // The API fences concurrent auth changes; first login can also establish the real device ID.
        if (submission !== state || !current(state, true)) return;
        password.value = ''; confirm.value = ''; code.value = ''; password.type = 'password';
        if (action === 'resetPassword') {
          finishSubmission(state); changeMode('password'); setStatus('密码已重置，请用新密码登录。', 'success'); return;
        }
        setStatus('验证成功，正在进入工作区…', 'success');
        if (hooks.success(result) === false) throw new Error('暂未确认登录状态，请重试。');
        enteringWorkspace = true;
      } catch (error) {
        if (submission === state && current(state) && error?.code === 'CONSENT_REQUIRED') {
          consent.checked = false;
          try { const latest = await api().clientAuthPolicy(); if (submission === state && current(state)) setPolicy(latest); } catch (_) {}
        }
        if (submission === state && current(state)) {
          password.value = ''; confirm.value = ''; password.type = 'password';
          finishSubmission(state); refreshLocale();
          if (action === 'password' && mode === 'password' && ['ACCOUNT_NOT_FOUND', 'PASSWORD_INCORRECT'].includes(error?.code)) {
            if (error.code === 'ACCOUNT_NOT_FOUND') {
              showFieldError(account, '未找到该账号，请检查输入是否正确。', '如果你已注册，请确认服务地址是否正确。');
            } else showFieldError(password, '密码不正确，请重新输入。');
          } else setStatus(transitionMessage(error) || ui.error(error), 'error');
        }
      } finally {
        // A revoked request can retire its own lock, but cannot touch a new submission.
        if (submission === state && !enteringWorkspace) {
          if (current(state)) finishSubmission(state);
          else invalidate();
        }
      }
    });
    function setPolicy(next) {
      policyError = false;
      if (policy && ['terms', 'privacy'].some(kind => policy.requiredConsentVersions?.[kind] !== next?.requiredConsentVersions?.[kind])) {
        consent.checked = false; legalLocales = {};
      }
      policy = next || {};
      gate.querySelector('[data-auth-mode="register"]').hidden = policy.allowSelfRegistration === false;
      refreshAvailability(); refreshCooldown(); refreshPasswordRequirements();
    }
    function setPolicyError() {
      policyError = true;
      stopDelivery(); refreshAvailability(); refreshCooldown();
    }
    const onLocaleChange = () => refreshLocale();
    global.addEventListener?.('soduwork-locale-change', onLocaleChange);
    const stopLight = mountLight(gate);
    changeMode('password');
    return { form, accountInput: account, passwordInput: password, displayInput: null,
      statusNode: status, submitButton: submit, setBusy, setPolicy, setPolicyError, setStatus,
      invalidate,
      dispose() { stopLight?.(); stopDelivery(); disposed = true; revision++; if (clock) clearInterval(clock); global.removeEventListener?.('soduwork-locale-change', onLocaleChange); gate._accountUiPasswordLocaleDispose?.(); delete gate._accountUiPasswordLocaleDispose; } };
  }
  global.EmailAuth = { mount, transitionMessage };
})(window);
