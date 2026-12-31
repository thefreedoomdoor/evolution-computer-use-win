/**
 * DSH 设置页：电脑操作模式 + 操作横幅 / 思考窗 / 审计窗外观 + 字体 + 按应用策略。
 *
 * 注册到 DSH 插件管理的两个插槽：
 *   plugins.row.config    —— 已安装插件列表里这一行右侧的配置控件（key = 包名#entry id）
 *   plugins.bundle.config —— 插件详情页里的配置区（key = 包名）
 *
 * 后端接口见 lib/index.js / lib/routes.js：
 *   GET  /read        POST /set          桌面模式与旧浮窗设置（兼容旧版）
 *   GET  /appearance  POST /appearance   三窗完整外观（契约见 docs/design/appearance.md）
 *   GET/POST/DELETE /fonts               字体列表、上传、删除
 *   GET  /apps                           运行中的窗口（仿 OBS 窗口捕捉）
 *   GET/POST /policies                   按应用的前后台策略
 *   GET/POST /thinking-effort            思考强度自定义档位池、角色、滞回规则与触发器
 *
 * 只用 require('react') 的 createElement，不引入构建步骤；样式全部内联，
 * 颜色 / 边框优先取 DSH 主题变量 --dsw-alias-*。
 */
window.__ModuleLoader__.load({
  id: 'evolution-computer-use-win',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    const react = require('react');
    const h = react.createElement;

    const API = '/api/dsh-evolution-desktop-mode';

    const MODES = [
      { value: 'off', label: '关闭', tip: '不控制电脑' },
      { value: 'background', label: '后台', tip: '只向目标窗口投递输入，不动用户的鼠标键盘' },
      { value: 'session', label: '子会话', tip: '独立子会话容器里用真实输入，不占主桌面键鼠；首次开启会请求管理员授权' },
      { value: 'foreground', label: '前台', tip: '真实鼠标键盘，切换时会请求管理员授权' },
    ];
    const SAVED_ONLY_HINT = '已保存，下次启动生效';

    const BANNER_POSITIONS = [
      { value: 'top-left', label: '左上' },
      { value: 'top-center', label: '顶部居中' },
      { value: 'top-right', label: '右上' },
      { value: 'custom', label: '自定义坐标' },
    ];
    const THOUGHT_POSITIONS = [
      { value: 'top-left', label: '左上' },
      { value: 'top-right', label: '右上' },
      { value: 'bottom-left', label: '左下' },
      { value: 'bottom-right', label: '右下' },
      { value: 'custom', label: '自定义坐标' },
    ];
    const AUDIT_POSITIONS = [
      { value: 'left-of-thought', label: '思考窗左侧' },
      { value: 'top-left', label: '左上' },
      { value: 'top-right', label: '右上' },
      { value: 'bottom-left', label: '左下' },
      { value: 'bottom-right', label: '右下' },
      { value: 'custom', label: '自定义坐标' },
    ];
    const ALIGNS = [
      { value: 'left', label: '左对齐' },
      { value: 'center', label: '居中' },
      { value: 'right', label: '右对齐' },
    ];
    const DEFAULT_FONT_FAMILIES = ['Microsoft YaHei UI', 'Segoe UI'];

    // 选中态背景用 brand-primary：深色主题里它是近白色，浅色（白天）主题里它是近黑色。
    // 选中态文字不能依赖 brand-foreground（浅色主题下它与背景同为深色，会黑底黑字），
    // 而是取页面底色变量 bg-base：浅色主题得到白字、深色主题得到深字，两种主题都能对比。
    const onBrandText = 'var(--dsw-alias-bg-base, #ffffff)';

    const buttonStyle = {
      fontSize: '11px',
      lineHeight: '18px',
      padding: '0 8px',
      border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.45))',
      borderRadius: '6px',
      background: 'transparent',
      color: 'inherit',
      cursor: 'pointer',
    };

    const rowStyle = { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' };
    const labelStyle = { fontSize: '12px', opacity: 0.8, minWidth: '56px' };
    const miniLabelStyle = { fontSize: '10px', lineHeight: '14px', opacity: 0.65, whiteSpace: 'nowrap' };
    const hintStyle = { fontSize: '11px', lineHeight: '16px', opacity: 0.62 };
    const errorStyle = { fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-state-error-primary, #e5484d)' };
    const boxStyle = {
      fontSize: '12px',
      lineHeight: '20px',
      padding: '1px 6px',
      border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.45))',
      borderRadius: '6px',
      background: 'transparent',
      color: 'inherit',
      minWidth: 0,
    };
    // 原生下拉弹层在 Electron 里不一定跟随 color-scheme：选项若只继承浅色文字、
    // 背景透明，会落成白底白字。显式给出随 DSH 主题变化的背景与文字色。
    const selectOptionStyle = {
      backgroundColor: 'var(--dsw-alias-bg-layer-2, #2c2c2e)',
      color: 'var(--dsw-alias-label-primary, #f9fafb)',
    };
    const cardStyle = {
      border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28))',
      borderRadius: '8px',
      padding: '10px 12px',
      background: 'var(--dsw-alias-bg-layer-1, rgba(128,128,128,.06))',
      display: 'flex',
      flexDirection: 'column',
      gap: '8px',
      minWidth: 0,
    };

    const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

    /** 与服务器 / 后端的深合并语义一致：只覆盖补丁里出现的键。 */
    function mergeDeep(base, patch) {
      const source = isObject(base) ? base : {};
      const result = Object.assign({}, source);
      if (!isObject(patch)) return result;
      Object.keys(patch).forEach((key) => {
        const next = patch[key];
        if (isObject(next)) result[key] = mergeDeep(source[key], next);
        else if (next !== undefined) result[key] = next;
      });
      return result;
    }

    function clampNumber(value, min, max, fallback) {
      const n = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(n)) return fallback;
      return Math.min(max, Math.max(min, n));
    }

    function Card(props) {
      return h('div', { style: cardStyle }, props.children);
    }

    function CardTitle(props) {
      return h(
        'div',
        { style: { fontSize: '12px', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
        props.children
      );
    }

    function ErrorLine(props) {
      return props.text ? h('div', { role: 'alert', style: errorStyle }, props.text) : null;
    }

    const SESSION_ENV_LABELS = { ready: '就绪', 'needs-repair': '需要修复', 'needs-restart': '需要重启', blocked: '不可用' };
    const SESSION_PREVIEW_FPS_OPTIONS = [0, 30, 60, 120];

    // 设置页「提示音」面板：开关、内置预设试听、上传自定义 WAV、音量、试听当前。
    function ForegroundSoundPanel() {
      const [settings, setSettings] = react.useState(null);
      const [presets, setPresets] = react.useState([]);
      const [hasCustom, setHasCustom] = react.useState(false);
      const [error, setError] = react.useState('');
      const [notice, setNotice] = react.useState('');
      const [busy, setBusy] = react.useState(false);
      const alive = react.useRef(true);
      const audioRef = react.useRef(null);
      const inputRef = react.useRef(null);

      const play = (which, volume) => {
        try {
          const url = API + '/foreground-sound/audio' + (which ? '?preset=' + encodeURIComponent(which) + '&t=' : '?t=') + Date.now();
          const audio = new Audio(url);
          audio.volume = clampNumber(volume == null ? 0.8 : volume, 0, 1, 0.8);
          if (audioRef.current) { try { audioRef.current.pause(); } catch (e) { /* ignore */ } }
          audioRef.current = audio;
          const p = audio.play();
          if (p && typeof p.catch === 'function') p.catch(() => { if (alive.current) setError('试听失败：浏览器没有允许播放音频，请先点击页面再试。'); });
        } catch (e) { setError('试听失败：' + (e && e.message ? e.message : '音频不可用')); }
      };

      const load = () => {
        setBusy(true); setError('');
        fetch(API + '/foreground-sound', { cache: 'no-store' })
          .then((response) => response.json())
          .then((data) => {
            if (!alive.current) return;
            if (data && data.ok && data.value) {
              setSettings(data.value.settings || null);
              setPresets(Array.isArray(data.value.presets) ? data.value.presets : []);
              setHasCustom(!!data.value.hasCustom);
            } else setError((data && data.message) || '读取提示音设置失败');
          })
          .catch(() => { if (alive.current) setError('读取提示音设置失败：本机接口没有响应'); })
          .finally(() => { if (alive.current) setBusy(false); });
      };

      react.useEffect(() => {
        alive.current = true;
        load();
        return () => { alive.current = false; if (audioRef.current) { try { audioRef.current.pause(); } catch (e) { /* ignore */ } } };
      }, []);

      const save = (patch) => {
        setError(''); setNotice('');
        fetch(API + '/foreground-sound', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch),
          cache: 'no-store',
        })
          .then((response) => response.json())
          .then((data) => {
            if (!alive.current) return;
            if (data && data.ok && data.value) {
              setSettings(data.value);
              if (Array.isArray(data.presets)) setPresets(data.presets);
              if (typeof data.hasCustom === 'boolean') setHasCustom(data.hasCustom);
              setNotice('已保存提示音设置。');
            } else setError((data && data.message) || '保存提示音设置失败');
          })
          .catch(() => { if (alive.current) setError('保存提示音设置失败：本机接口没有响应'); });
      };

      const upload = (file) => {
        if (!file) return;
        setError(''); setNotice('');
        if (!/\.wav$/i.test(file.name || '')) { setError('只能上传 WAV 音频文件（.wav）。'); return; }
        if (file.size > 2 * 1024 * 1024) { setError('音频文件不能超过 2MB。'); return; }
        setBusy(true);
        const reader = new FileReader();
        reader.onload = () => {
          const text = String(reader.result || '');
          const comma = text.indexOf(',');
          const dataBase64 = comma >= 0 ? text.slice(comma + 1) : text;
          fetch(API + '/foreground-sound/upload', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: file.name, dataBase64: dataBase64 }),
            cache: 'no-store',
          })
            .then((response) => response.json())
            .then((data) => {
              if (!alive.current) return;
              if (data && data.ok && data.value) {
                setSettings(data.value.settings || null);
                if (Array.isArray(data.presets)) setPresets(data.presets);
                setHasCustom(!!data.hasCustom);
                setNotice('已上传自定义提示音并启用：' + file.name);
              } else setError((data && data.message) || '上传提示音失败');
            })
            .catch(() => { if (alive.current) setError('上传提示音失败：本机接口没有响应'); })
            .finally(() => { if (alive.current) setBusy(false); });
        };
        reader.onerror = () => { if (alive.current) { setBusy(false); setError('读取音频文件失败。'); } };
        reader.readAsDataURL(file);
      };

      if (!settings) {
        return h(Card, null, h(CardTitle, null, '需要前台操作提示音'), h(ErrorLine, { text: error }), h('div', { style: hintStyle }, busy ? '正在读取提示音设置…' : '还没有读取到提示音设置。'));
      }

      const mode = settings.mode === 'custom' ? 'custom' : 'builtin';
      const presetButtons = presets.map((item) => {
        const active = mode === 'builtin' && settings.preset === item.id;
        return h(
          'div',
          { key: item.id, style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('button', {
            type: 'button',
            role: 'radio',
            'aria-checked': active ? 'true' : 'false',
            style: Object.assign({}, buttonStyle, active ? { background: 'var(--dsw-alias-brand-primary, #5b8def)', color: onBrandText, fontWeight: 600 } : null),
            onClick: () => save({ mode: 'builtin', preset: item.id }),
          }, item.label + '（' + item.id + '）'),
          h('span', { style: hintStyle }, item.description || ''),
          h('button', { type: 'button', style: buttonStyle, onClick: () => play(item.id, settings.volume) }, '试听')
        );
      });

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h(Card, null,
          h(CardTitle, null, '需要前台操作提示音'),
          h('div', { style: hintStyle }, '当模型需要请用户同意切到前台模式时，设置页会播放提示音提醒你。音频由插件自行合成，也可以上传自己的 WAV。'),
          error ? h(ErrorLine, { text: error }) : null,
          notice ? h('div', { role: 'status', style: hintStyle }, notice) : null,
          h('label', { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' } },
            h('input', { type: 'checkbox', checked: settings.enabled !== false, onChange: (event) => save({ enabled: !!event.target.checked }) }),
            '开启「需要前台操作」提示音'
          ),
          h(SliderField, {
            label: '音量',
            min: 0, max: 1, step: 0.05,
            value: settings.volume == null ? 0.8 : settings.volume,
            format: (v) => Math.round(v * 100) + '%',
            onChange: (v) => setSettings(Object.assign({}, settings, { volume: v })),
          }),
          h('div', { style: rowStyle },
            h('button', { type: 'button', style: buttonStyle, disabled: busy, onClick: () => save({ volume: settings.volume == null ? 0.8 : settings.volume }) }, '保存音量'),
            h('button', { type: 'button', style: buttonStyle, onClick: () => play(null, settings.volume) }, '试听当前')
          )
        ),
        h(Card, null,
          h(CardTitle, null, '内置提示音'),
          presetButtons.length ? presetButtons : h('div', { style: hintStyle }, '没有内置提示音。')
        ),
        h(Card, null,
          h(CardTitle, null, '自定义音频'),
          h('div', { style: hintStyle }, hasCustom ? '已上传自定义音频（custom.wav）。选择文件可替换。' : '还没有上传自定义音频。支持 .wav，不超过 2MB。'),
          h('div', { style: rowStyle },
            h('input', {
              ref: inputRef,
              type: 'file',
              accept: '.wav,audio/wav',
              disabled: busy,
              'aria-label': '上传提示音 WAV 文件',
              onChange: (event) => { const file = event.target.files && event.target.files[0]; upload(file); try { event.target.value = ''; } catch (e) { /* ignore */ } },
            }),
            hasCustom ? h('button', { type: 'button', style: buttonStyle, disabled: busy, onClick: () => save({ mode: 'custom' }) }, mode === 'custom' ? '当前使用中' : '使用自定义音频') : null,
            hasCustom ? h('button', { type: 'button', style: buttonStyle, onClick: () => play(null, settings.volume) }, '试听自定义') : null
          )
        )
      );
    }

    // 常驻轮询：页面加载后就开始监听服务端的提示音 cue，命中就播放。
    const FOREGROUND_SOUND_POLL_MS = 1500;
    // 多个标签页共享同一份 localStorage：同一个 cue 只让第一个标签页播放。
    // ack 分两阶段：播放前先占位（state=playing，短 TTL），play() 成功后才写 done（30 秒 TTL）；
    // 播放失败/被拦截会释放占位，下一次轮询仍会拿到这个 cue 并重试。
    // ack 记录 cue.id 与 cue.at 的组合，序号文件丢失导致 id 重用时，新 cue 不会被旧 ack 吞掉。
    const FOREGROUND_SOUND_ACK_KEY = 'evolution-computer-use:foreground-sound-ack';
    const FOREGROUND_SOUND_ACK_LOCK = 'evolution-computer-use:foreground-sound-ack';
    const FOREGROUND_SOUND_ACK_DONE_MS = 30000;
    const FOREGROUND_SOUND_ACK_PLAYING_MS = 5000;
    function foregroundCueKey(cue) {
      return String(cue.id) + '|' + (typeof cue.at === 'string' ? cue.at : '');
    }
    function hasForegroundAckStorage() {
      try { return typeof localStorage !== 'undefined' && !!localStorage; } catch (e) { return false; }
    }
    function readForegroundAck() {
      try {
        const raw = localStorage.getItem(FOREGROUND_SOUND_ACK_KEY);
        if (!raw) return null;
        const ack = JSON.parse(raw);
        return ack && typeof ack === 'object' ? ack : null;
      } catch (e) { return null; }
    }
    function writeForegroundAck(ack) {
      try { localStorage.setItem(FOREGROUND_SOUND_ACK_KEY, JSON.stringify(ack)); } catch (e) { /* ignore */ }
    }
    function foregroundAckState(ack, key) {
      if (!ack || ack.cue !== key) return 'none';
      const age = Date.now() - Number(ack.at || 0);
      if (age < 0) return 'none';
      if (ack.state === 'playing') return age < FOREGROUND_SOUND_ACK_PLAYING_MS ? 'playing' : 'none';
      if (ack.state === 'done') return age < FOREGROUND_SOUND_ACK_DONE_MS ? 'done' : 'none';
      // 兼容旧格式 {cue, at}：视为已播。
      return age < FOREGROUND_SOUND_ACK_DONE_MS ? 'done' : 'none';
    }
    // 跨标签页串行化 get+set：优先用 Web Locks（同一浏览器内跨标签页互斥），没有时退化为同步 get+set。
    function withForegroundAckLock(task) {
      try {
        const nav = typeof navigator !== 'undefined' ? navigator : null;
        const locks = nav && nav.locks && typeof nav.locks.request === 'function' ? nav.locks : null;
        if (locks) return locks.request(FOREGROUND_SOUND_ACK_LOCK, task);
      } catch (e) { /* 不支持 Web Locks 时走同步退化路径 */ }
      return Promise.resolve().then(task);
    }
    function claimForegroundCue(cue) {
      const key = foregroundCueKey(cue);
      if (!hasForegroundAckStorage()) return Promise.resolve({ ok: true, key, token: null, state: 'none' });
      const token = String(Date.now()) + '-' + Math.random().toString(36).slice(2, 10);
      return withForegroundAckLock(() => {
        const state = foregroundAckState(readForegroundAck(), key);
        if (state !== 'none') return { ok: false, key, token: null, state };
        writeForegroundAck({ cue: key, at: Date.now(), state: 'playing', token });
        return { ok: true, key, token, state: 'none' };
      }).catch(() => ({ ok: true, key, token: null, state: 'none' }));
    }
    function settleForegroundCue(claim, played) {
      if (!claim || !claim.token || !hasForegroundAckStorage()) return Promise.resolve();
      return withForegroundAckLock(() => {
        const ack = readForegroundAck();
        if (!ack || ack.cue !== claim.key || ack.token !== claim.token) return;
        if (played) writeForegroundAck({ cue: claim.key, at: Date.now(), state: 'done', token: claim.token });
        else writeForegroundAck({ cue: '', at: Date.now(), state: 'none', token: '' });
      }).catch(() => { /* ignore */ });
    }
    function startForegroundSoundWatcher() {
      // 首次成功响应只取基线（记住当前最新 cue 的 id，不播放），避免刷新/新开页面重放旧 cue。
      // 之后不再只认“id 大于 lastId”：服务端序号回退时会把更小 id 的 cue 送回来，客户端按 cue.id|cue.at 去重并接受。
      let primed = false;
      let lastId = 0;
      let lastKey = null;
      let pendingKey = null;
      let stopped = false;
      let timer = null;
      let current = null;
      const tick = () => {
        if (stopped) return;
        const url = API + '/foreground-sound' + (primed ? '?since=' + lastId : '');
        fetch(url, { cache: 'no-store' })
          .then((response) => response.json())
          .then((data) => {
            if (stopped || !data || !data.ok || !data.value) return;
            const cue = data.value.cue;
            const settings = data.value.settings || {};
            const cueId = cue && typeof cue.id === 'number' && Number.isFinite(cue.id) ? cue.id : null;
            if (!primed) {
              // 首次只建立基线：不播当前已有 cue，只记住它的 id 与 key（当前没有 cue 时从 0 开始）。
              primed = true;
              lastId = cueId === null ? 0 : cueId;
              lastKey = cueId === null ? null : foregroundCueKey(cue);
              return;
            }
            if (cueId === null) return;
            const key = foregroundCueKey(cue);
            // 已处理过或本页正在播放的 cue 不重复播放（也接受 id 小于 lastId 的回退 cue）。
            if (key === lastKey || key === pendingKey) return;
            if (settings.enabled === false) { lastId = cueId; lastKey = key; return; }
            claimForegroundCue(cue).then((claim) => {
              if (stopped || !claim) return;
              if (!claim.ok) {
                // 别的标签页已经播完：对齐基线；它还在播则先不推进，等它失败释放后本页还能重试。
                if (claim.state === 'done') { lastId = cueId; lastKey = key; }
                return;
              }
              pendingKey = key;
              let audio;
              try {
                if (current) { try { current.pause(); } catch (e) { /* ignore */ } }
                audio = new Audio(API + '/foreground-sound/audio?t=' + Date.now());
                audio.volume = clampNumber(settings.volume == null ? 0.8 : settings.volume, 0, 1, 0.8);
                current = audio;
              } catch (e) {
                pendingKey = null;
                settleForegroundCue(claim, false);
                return;
              }
              const done = (played) => {
                if (pendingKey === key) pendingKey = null;
                if (!played) { settleForegroundCue(claim, false); return; }
                settleForegroundCue(claim, true).then(() => {
                  if (stopped) return;
                  lastId = cueId;
                  lastKey = key;
                });
              };
              try {
                const p = audio.play();
                if (p && typeof p.then === 'function') p.then(() => done(true), () => done(false));
                else done(true);
              } catch (e) {
                done(false);
              }
            }).catch(() => { /* ignore */ });
          })
          .catch(() => { /* 接口没起来时静默重试 */ });
      };
      timer = setInterval(tick, FOREGROUND_SOUND_POLL_MS);
      tick();
      return () => { stopped = true; if (timer) clearInterval(timer); if (current) { try { current.pause(); } catch (e) { /* ignore */ } } };
    }

    // 子会话环境自检 / 一键修复（POST 前必须有用户确认）/ 预览开关与帧率 / 一键停下。
    function SessionPanel(props) {
      const mode = props && props.mode;
      const [report, setReport] = react.useState(null);
      // 首屏就当作检查中：环境探测要跑约 1.7 秒，期间 running 还不知道，不能拿初始的 false 去弹确认框。
      const [busy, setBusy] = react.useState(true);
      const [error, setError] = react.useState('');
      const [notice, setNotice] = react.useState('');
      const [asking, setAsking] = react.useState(false);
      const [confirmPreview, setConfirmPreview] = react.useState(false);
      const [running, setRunning] = react.useState(false);
      const [fps, setFps] = react.useState(60);
      const [preview, setPreview] = react.useState(false);
      const [previewBusy, setPreviewBusy] = react.useState(false);
      const previewBusyRef = react.useRef(false);
      const alive = react.useRef(true);

      const check = () => {
        setBusy(true); setError('');
        fetch(API + '/session/status', { cache: 'no-store' })
          .then((response) => response.json())
          .then((data) => {
            if (!alive.current) return;
            if (data && data.ok && data.value) { setReport(data.value); setRunning(data.running === true); }
            else setError((data && data.message) || '读取子会话环境失败');
          })
          .catch(() => { if (alive.current) setError('读取子会话环境失败：本机接口没有响应'); })
          .finally(() => { if (alive.current) setBusy(false); });
      };

      react.useEffect(() => {
        alive.current = true;
        check();
        return () => { alive.current = false; };
      }, [mode]);

      const repair = () => {
        setAsking(false); setBusy(true); setError(''); setNotice('');
        const payload = { confirm: true, ...(fps === 0 ? {} : { frameRate: fps }) };
        fetch(API + '/session/repair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
          .then((response) => response.json())
          .then((data) => {
            if (!alive.current) return;
            if (data && data.ok) setNotice(data.message || '修复完成。');
            else if (data && data.status === 'cancelled') setError(data.message || '用户取消了管理员权限确认（UAC 已取消），没有做任何修改。');
            else setError((data && data.message) || '子会话环境修复失败');
            check();
          })
          .catch(() => { if (alive.current) setError('子会话环境修复失败：本机接口没有响应'); })
          .finally(() => { if (alive.current) setBusy(false); });
      };

      const togglePreview = (visible, nextFps) => {
        if (previewBusyRef.current) return;
        setError('');
        setNotice('');
        const targetFps = nextFps === undefined ? fps : nextFps;
        if (visible && targetFps === 0) {
          setNotice('当前帧率为 0（不预览），请先选择 30/60/120 fps');
          return;
        }
        previewBusyRef.current = true;
        setPreviewBusy(true);
        setNotice(visible ? '正在打开子会话预览…' : '正在关闭子会话预览…');
        fetch(API + '/session/preview', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ visible: visible, fps: targetFps }) })
          .then((response) => response.json())
          .then((data) => {
            if (!alive.current) return;
            if (data && data.ok) {
              const shown = data.value && typeof data.value.visible === 'boolean' ? data.value.visible : (visible && targetFps > 0);
              setPreview(shown);
              if (data.value && typeof data.value.running === 'boolean') setRunning(data.value.running);
              else if (shown) setRunning(true);
              setNotice(shown ? '已打开子会话预览（' + targetFps + ' fps）。' : '已关闭子会话预览。');
            }
            else {
              setNotice('');
              if (data && data.status === 'not-running') { setPreview(false); setRunning(false); }
              setError((data && data.message) || '切换子会话预览失败');
            }
          })
          .catch(() => { if (alive.current) { setNotice(''); setError('切换子会话预览失败：本机接口没有响应'); } })
          .finally(() => {
            previewBusyRef.current = false;
            if (alive.current) setPreviewBusy(false);
          });
      };

      const stopSession = () => {
        setError('');
        fetch(API + '/session/stop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm: true }) })
          .then((response) => response.json())
          .then((data) => {
            if (!alive.current) return;
            if (data && data.ok) { setPreview(false); setRunning(false); setNotice(data.message || '已停止子会话。'); }
            else setError((data && data.message) || '停止子会话失败');
          })
          .catch(() => { if (alive.current) setError('停止子会话失败：本机接口没有响应'); });
      };

      const diagnosis = report && report.diagnosis ? report.diagnosis : null;
      // 没有活动子会话时先问一句；确认「是」才让常驻控制桥拉起临时预览会话。
      const requestPreview = () => {
        if (preview) { togglePreview(false); return; }
        if (fps === 0) { togglePreview(true); return; }
        // 状态还没查完时点击不弹确认框（按钮此时也禁用）；等结果回来再点。
        if (busy) return;
        if (!running) { setConfirmPreview(true); return; }
        togglePreview(true);
      };
      const confirmOpenPreview = () => { setConfirmPreview(false); togglePreview(true); };
      // 确认框已弹出后才查清「其实有运行中的子会话」：收掉确认框，直接兑现刚才的打开预览。
      react.useEffect(() => {
        if (confirmPreview && running && !busy) {
          setConfirmPreview(false);
          togglePreview(true);
        }
      }, [confirmPreview, running, busy]);
      const findings = diagnosis && Array.isArray(diagnosis.findings) ? diagnosis.findings : [];
      return h(
        Card,
        null,
        h(CardTitle, null, '子会话环境与预览'),
        h('div', { style: hintStyle }, '日常用后台/内置浏览器模式无需密码。子会话因 Windows 同用户回环 RDP 要求需要账户密码：不想开机输密码的玩家，本地账户可设密码并配合微软 Autologon（微软账户可用 PIN 解锁，子会话首次连接输一次密码并记住）。'),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('button', { type: 'button', style: buttonStyle, disabled: busy, onClick: check }, busy ? '检查中…' : '检查环境'),
          h('button', { type: 'button', style: buttonStyle, disabled: busy, onClick: () => setAsking(true) }, '一键修复'),
          h('span', { style: labelStyle }, '预览帧率'),
          h('select', {
            style: boxStyle,
            value: String(fps),
            disabled: busy,
            onChange: (event) => {
              const nextFps = Number(event.target.value);
              setFps(nextFps);
              if (preview) togglePreview(nextFps > 0, nextFps);
            },
          },
            SESSION_PREVIEW_FPS_OPTIONS.map((value) => h('option', { key: value, value: String(value), style: selectOptionStyle }, value === 0 ? '0（不预览）' : String(value) + ' fps'))),
          h('button', { type: 'button', style: buttonStyle, disabled: previewBusy || (busy && !preview), onClick: requestPreview }, previewBusy ? (preview ? '正在关闭…' : '正在打开…') : (preview ? '关闭预览' : '打开预览')),
          h('button', { type: 'button', style: buttonStyle, onClick: stopSession }, '一键停下')
        ),
        diagnosis
          ? h('div', { style: hintStyle },
              '子会话环境：' + (SESSION_ENV_LABELS[diagnosis.status] || diagnosis.status || '未知') + ' · ' + (diagnosis.summary || ''),
              findings.length ? h('div', null, findings.map((item, i) => h('div', { key: i, style: item.level === 'block' ? errorStyle : hintStyle }, '· ' + (item.message || item.code)))) : null,
              Array.isArray(diagnosis.guidance) && diagnosis.guidance.length ? h('div', null, diagnosis.guidance.map((line, i) => h('div', { key: 'g' + i }, '→ ' + line))) : null
            )
          : h('div', { style: hintStyle }, '还没检查过子会话环境：点「检查环境」看看当前机器是否具备子会话条件。'),
        asking
          ? h('div', { role: 'alertdialog', style: { ...cardStyle, padding: '8px 10px' } },
              h('div', null, '一键修复会请求一次管理员权限确认（UAC），可能改动子会话与终端服务相关的系统设置，并可能要求重启 Windows。确认继续？'),
              h('div', { style: rowStyle },
                h('button', { type: 'button', style: buttonStyle, onClick: repair }, '确认修复'),
                h('button', { type: 'button', style: buttonStyle, onClick: () => setAsking(false) }, '取消')
              )
            )
          : null,
        confirmPreview
          ? h('div', { role: 'alertdialog', style: { ...cardStyle, padding: '8px 10px' } },
              h('div', null, '当前没有运行中的子会话，是否要打开新预览会话？'),
              h('div', { style: rowStyle },
                h('button', { type: 'button', style: buttonStyle, onClick: confirmOpenPreview }, '是'),
                h('button', { type: 'button', style: buttonStyle, onClick: () => setConfirmPreview(false) }, '否')
              )
            )
          : null,
        notice ? h('div', { role: 'status', style: hintStyle }, notice) : null,
        h(ErrorLine, { text: error })
      );
    }

    function DesktopModeControl(props) {
      const compact = !props || props.view === 'summary';
      const [mode, setMode] = react.useState(null);
      const [runtimeMode, setRuntimeMode] = react.useState(null);
      const [savedOnly, setSavedOnly] = react.useState(false);
      const [notice, setNotice] = react.useState('');
      const [busy, setBusy] = react.useState(false);
      const [error, setError] = react.useState('');
      const [showOverlay, setShowOverlay] = react.useState(false);
      const buttons = react.useRef([]);
      const alive = react.useRef(true);

      const load = () => {
        setBusy(true);
        fetch(API + '/read', { cache: 'no-store' })
          .then((response) => response.json())
          .then((data) => {
            if (!alive.current) return;
            if (data && data.ok && data.value) {
              const saved = data.value.desktopMode;
              const live = typeof data.value.runtimeMode === 'string' ? data.value.runtimeMode : null;
              setMode(saved);
              setRuntimeMode(live);
              // 运行中的 MCP 服务器还在用另一个模式时，保存的选择不会立刻生效。
              setSavedOnly(live !== null && live !== saved);
              setNotice('');
              setError('');
            } else setError((data && data.message) || '读取模式失败');
          })
          .catch(() => {
            if (alive.current) setError('读取模式失败：本机接口没有响应');
          })
          .finally(() => {
            if (alive.current) setBusy(false);
          });
      };

      react.useEffect(() => {
        alive.current = true;
        load();
        return () => {
          alive.current = false;
        };
      }, []);

      const change = (next) => {
        if (busy || (next === mode && !savedOnly)) return;
        setBusy(true);
        setError('');
        setNotice('');
        fetch(API + '/set', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ desktopMode: next }),
        })
          .then((response) => response.json())
          .then((data) => {
            if (!alive.current) return;
            if (data && data.ok && data.value) {
              const savedOnlyNow = data.value.transport === 'saved-only';
              const nextMode = data.value.desktopMode || next;
              setMode(nextMode);
              if (!savedOnlyNow) setRuntimeMode(nextMode);
              setSavedOnly(savedOnlyNow);
              setNotice(savedOnlyNow && typeof data.value.message === 'string' ? data.value.message : '');
            } else setError((data && data.message) || '保存失败');
          })
          .catch((err) => {
            if (alive.current) setError(String(err && err.message ? err.message : err));
          })
          .finally(() => {
            if (alive.current) setBusy(false);
          });
      };

      const group = h(
        'div',
        {
          role: 'radiogroup',
          'aria-label': '电脑操作模式',
          style: {
            display: 'inline-flex',
            alignItems: 'stretch',
            border: '1px solid rgba(128,128,128,.45)',
            borderRadius: '7px',
            overflow: 'hidden',
            verticalAlign: 'middle',
          },
        },
        MODES.map((item, index) =>
          h(
            'button',
            {
              key: item.value,
              type: 'button',
              role: 'radio',
              'aria-checked': mode === item.value ? 'true' : 'false',
              title: item.tip,
              tabIndex: mode === null || mode === item.value ? 0 : -1,
              disabled: busy || mode === null,
              ref: (el) => {
                buttons.current[index] = el;
              },
              onClick: (event) => {
                event.stopPropagation();
                change(item.value);
              },
              onKeyDown: (event) => {
                const delta =
                  event.key === 'ArrowRight' || event.key === 'ArrowDown'
                    ? 1
                    : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
                      ? -1
                      : 0;
                if (!delta) return;
                event.preventDefault();
                const target = (index + delta + MODES.length) % MODES.length;
                change(MODES[target].value);
                const el = buttons.current[target];
                if (el) el.focus();
              },
              style: {
                fontSize: compact ? '12px' : '13px',
                lineHeight: compact ? '20px' : '24px',
                padding: compact ? '1px 9px' : '2px 14px',
                border: 'none',
                borderLeft: index === 0 ? 'none' : '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28))',
                background: mode === item.value ? 'var(--dsw-alias-brand-primary, rgba(59,130,246,.88))' : 'transparent',
                color: mode === item.value ? onBrandText : 'inherit',
                fontWeight: mode === item.value ? 600 : 400,
                cursor: busy ? 'progress' : 'pointer',
                whiteSpace: 'nowrap',
              },
            },
            item.label
          )
        )
      );

      const status = h(
        'span',
        {
          role: 'status',
          'aria-live': 'polite',
          style: {
            fontSize: '11px',
            opacity: error ? 1 : 0.75,
            fontWeight: error ? 600 : 400,
            color: error ? 'var(--dsw-alias-state-error-primary, inherit)' : undefined,
          },
        },
        busy ? '保存中…' : error ? error : mode === null ? '加载中…' : savedOnly ? (notice ? SAVED_ONLY_HINT + '：' + notice : SAVED_ONLY_HINT) : ''
      );

      const retry = error ? h('button', { type: 'button', style: buttonStyle, disabled: busy, onClick: load }, '重试') : null;
      const modeLabelOf = (value) => {
        const hit = MODES.find((item) => item.value === value);
        return hit ? hit.label : String(value || '');
      };
      const mismatchBanner = runtimeMode && mode && runtimeMode !== mode
        ? h(
            'div',
            {
              style: Object.assign({}, cardStyle, {
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                flexWrap: 'wrap',
                padding: '6px 10px',
                fontSize: '11px',
                borderColor: 'var(--dsw-alias-state-warning, #e0a33b)',
              }),
            },
            h('span', { style: { flex: '1 1 220px', lineHeight: '16px' } },
              '当前运行时：' + modeLabelOf(runtimeMode) + '（已保存：' + modeLabelOf(mode) + '）。为避免启动时误拉起子会话或前台授权，DSH 启动会自动回落到后台，点击按钮即可同步。'
            ),
            h('button', {
              type: 'button',
              style: buttonStyle,
              disabled: busy,
              onClick: (event) => {
                event.stopPropagation();
                change(runtimeMode);
              },
            }, '改为 ' + modeLabelOf(runtimeMode))
          )
        : null;

      const modeSection = h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
          h('span', { style: { fontSize: '13px', fontWeight: 600 } }, '电脑操作模式'),
          group,
          status,
          retry
        ),
        mismatchBanner,
        h(
          'div',
          { style: { fontSize: '11px', opacity: 0.75, lineHeight: '16px' } },
          '关闭＝不控制电脑；后台＝只向目标窗口投递输入，不动用户的鼠标键盘；子会话＝独立子会话容器里用真实输入，不占主桌面键鼠；前台＝真实鼠标键盘，切换时请求管理员授权。有运行中的 evolution-computer-use MCP 服务器时，设置页通过本机回环控制接口通知它直接切换，立即生效；没有可用的运行中服务器或切换超时时会先保存，下次启动生效。'
        ),
        h(
          'div',
          { style: { fontSize: '11px', opacity: 0.55, lineHeight: '16px' } },
          '「按应用」里的策略会覆盖这里的全局模式；没有策略的程序仍用这里的选择。'
        ),
        h(
          'div',
          { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '6px' } },
          MODES.map((item) =>
            h(
              'div',
              {
                key: 'mode-card-' + item.value,
                style: Object.assign({}, cardStyle, { padding: '6px 8px', border: mode === item.value ? '1px solid var(--dsw-alias-border-primary, #5B8DEF)' : cardStyle.border }),
              },
              h('div', { style: { fontSize: '12px', fontWeight: 600 } }, item.label),
              h('div', { style: { fontSize: '11px', opacity: 0.7, lineHeight: '16px' } }, item.tip)
            )
          )
        ),
        h(SessionPanel, { mode })
      );

      if (compact) {
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '6px' }, onClick: (event) => event.stopPropagation() },
          h(
            'div',
            { style: { display: 'inline-flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h('span', { style: { fontSize: '12px', opacity: 0.75 } }, '电脑操作模式'),
            group,
            status,
            retry,
            h(
              'button',
              {
                type: 'button',
                style: buttonStyle,
                'aria-expanded': showOverlay ? 'true' : 'false',
                onClick: (event) => {
                  event.stopPropagation();
                  setShowOverlay(!showOverlay);
                },
              },
              showOverlay ? '收起外观设置' : '外观设置'
            )
          ),
          showOverlay ? h(AppearanceSettings, { modeSection: modeSection, initialTab: 'banner' }) : null
        );
      }

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '4px 0' }, onClick: (event) => event.stopPropagation() },
        h(AppearanceSettings, { modeSection: modeSection, initialTab: 'mode' })
      );
    }


    // --- 颜色：HSV 调色板 ---------------------------------------------------

    const PRESET_COLORS = [
      '#0B0D12', '#111827', '#191D26', '#1F2430', '#252B38', '#2A3140',
      '#312E81', '#1E1B4B', '#0C4A6E', '#14532D', '#7F1D1D', '#7C2D12',
      '#F5F7FA', '#E6EAF2', '#B9C6D8', '#8A93A3', '#5B8DEF', '#408CFF',
      '#4ADE80', '#22C55E', '#C7B26B', '#F59E0B', '#EC4899', '#A855F7',
    ];

    function toHex2(value) {
      const n = Math.max(0, Math.min(255, Math.round(value)));
      return (n < 16 ? '0' : '') + n.toString(16).toUpperCase();
    }

    /** #RRGGBB / #AARRGGBB -> {a,r,g,b}；alpha 在前（appearance 契约）。 */
    function parseColor(value) {
      const body = String(value == null ? '' : value).trim().replace(/^#/, '').toUpperCase();
      if (/^[0-9A-F]{6}$/.test(body)) {
        return { a: 255, r: parseInt(body.slice(0, 2), 16), g: parseInt(body.slice(2, 4), 16), b: parseInt(body.slice(4, 6), 16) };
      }
      if (/^[0-9A-F]{8}$/.test(body)) {
        return {
          a: parseInt(body.slice(0, 2), 16),
          r: parseInt(body.slice(2, 4), 16),
          g: parseInt(body.slice(4, 6), 16),
          b: parseInt(body.slice(6, 8), 16),
        };
      }
      return null;
    }

    function formatColor(color, allowAlpha) {
      const body = toHex2(color.r) + toHex2(color.g) + toHex2(color.b);
      return allowAlpha ? '#' + toHex2(color.a) + body : '#' + body;
    }

    function rgbToHsv(r, g, b) {
      const rn = r / 255;
      const gn = g / 255;
      const bn = b / 255;
      const max = Math.max(rn, gn, bn);
      const min = Math.min(rn, gn, bn);
      const d = max - min;
      let hue = 0;
      if (d > 0) {
        if (max === rn) hue = ((gn - bn) / d) % 6;
        else if (max === gn) hue = (bn - rn) / d + 2;
        else hue = (rn - gn) / d + 4;
        hue *= 60;
        if (hue < 0) hue += 360;
      }
      return { h: hue, s: max === 0 ? 0 : d / max, v: max };
    }

    function hsvToRgb(hue, s, v) {
      const hh = ((hue % 360) + 360) % 360;
      const ss = Math.max(0, Math.min(1, s));
      const vv = Math.max(0, Math.min(1, v));
      const c = vv * ss;
      const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
      const m = vv - c;
      let r = 0;
      let g = 0;
      let b = 0;
      if (hh < 60) { r = c; g = x; }
      else if (hh < 120) { r = x; g = c; }
      else if (hh < 180) { g = c; b = x; }
      else if (hh < 240) { g = x; b = c; }
      else if (hh < 300) { r = x; b = c; }
      else { r = c; b = x; }
      return { r: Math.round((r + m) * 255), g: Math.round((g + m) * 255), b: Math.round((b + m) * 255) };
    }

    function hueColor(hue) {
      const rgb = hsvToRgb(hue, 1, 1);
      return 'rgb(' + rgb.r + ', ' + rgb.g + ', ' + rgb.b + ')';
    }

    function hasDarkText(color) {
      if (!color) return false;
      const y = (0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b) / 255;
      return y > 0.62;
    }

    /**
     * 一个颜色字段：色块 + hex 输入 + 展开的 HSV 调色板（色相条 + 饱和度/明度画布 + 预设色板）。
     * allowAlpha 用于 #AARRGGBB 形式的背景色，alpha 可以调，也可以直接用透明度滑杆表达。
     */
    function ColorField(props) {
      const allowAlpha = props.allowAlpha === true;
      const value = String(props.value == null ? '' : props.value);
      const parsed = parseColor(value) || { a: 255, r: 0, g: 0, b: 0 };
      const [openField, setOpenField] = react.useState(false);
      const [hsv, setHsv] = react.useState(() => rgbToHsv(parsed.r, parsed.g, parsed.b));
      const [hexText, setHexText] = react.useState(value);
      const dragging = react.useRef(false);

      react.useEffect(() => {
        if (!dragging.current) {
          const next = parseColor(value);
          if (next) setHsv(rgbToHsv(next.r, next.g, next.b));
        }
        setHexText(value);
      }, [value]);

      const emit = (nextHsv) => {
        const rgb = hsvToRgb(nextHsv.h, nextHsv.s, nextHsv.v);
        const current = parseColor(value) || parsed;
        props.onChange(formatColor({ a: current.a, r: rgb.r, g: rgb.g, b: rgb.b }, allowAlpha));
      };

      const pickSv = (event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width)));
        const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / Math.max(1, rect.height)));
        const next = { h: hsv.h, s: x, v: 1 - y };
        setHsv(next);
        emit(next);
      };

      const pickHue = (event) => {
        const rect = event.currentTarget.getBoundingClientRect();
        const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / Math.max(1, rect.height)));
        const next = { h: y * 359.9, s: hsv.s, v: hsv.v };
        setHsv(next);
        emit(next);
      };

      const begin = (handler) => (event) => {
        event.preventDefault();
        dragging.current = true;
        if (event.currentTarget.setPointerCapture) {
          try { event.currentTarget.setPointerCapture(event.pointerId); } catch (error) { /* 忽略不支持捕获的环境 */ }
        }
        handler(event);
      };
      const move = (handler) => (event) => {
        if (dragging.current) handler(event);
      };
      const end = () => {
        dragging.current = false;
      };

      // hex 只在回车 / 失焦时提交，避免输入 #AARRGGBB 的途中被规范化打断。
      // hex 里写了 8 位（#AARRGGBB）时用用户给的 alpha；只写 6 位时保留当前 alpha。
      const commitHex = (raw) => {
        const next = parseColor(raw);
        if (!next || !props.onChange) return;
        const current = parseColor(value) || parsed;
        const body = String(raw == null ? '' : raw).trim().replace(/^#/, '');
        const alpha = body.length === 8 ? next.a : current.a;
        const canonical = formatColor({ a: alpha, r: next.r, g: next.g, b: next.b }, allowAlpha);
        if (canonical !== value) props.onChange(canonical);
      };

      const setAlpha = (event) => {
        const alpha = Number(event.target.value);
        const current = parseColor(value) || parsed;
        props.onChange(formatColor({ a: alpha, r: current.r, g: current.g, b: current.b }, true));
      };

      const applyPreset = (preset) => {
        const next = parseColor(preset);
        if (!next) return;
        const current = parseColor(value) || parsed;
        props.onChange(formatColor({ a: current.a, r: next.r, g: next.g, b: next.b }, allowAlpha));
      };

      const swatch = h('span', {
        style: {
          width: '26px',
          height: '18px',
          borderRadius: '4px',
          border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.5))',
          background: cssColor(props.value),
          flex: '0 0 auto',
          display: 'inline-block',
        },
      });

      const palette = openField
        ? h(
            'div',
            {
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
                border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28))',
                borderRadius: '8px',
                padding: '8px',
                background: 'var(--dsw-alias-bg-base, rgba(0,0,0,.12))',
              },
            },
            h(
              'div',
              { style: { display: 'flex', gap: '8px', alignItems: 'stretch', flexWrap: 'wrap' } },
              h(
                'div',
                {
                  title: '饱和度 / 明度',
                  style: {
                    position: 'relative',
                    width: '150px',
                    height: '120px',
                    flex: '0 0 auto',
                    borderRadius: '4px',
                    cursor: 'crosshair',
                    touchAction: 'none',
                    backgroundColor: hueColor(hsv.h),
                    backgroundImage:
                      'linear-gradient(to top, #000, rgba(0,0,0,0)), linear-gradient(to right, #fff, rgba(255,255,255,0))',
                  },
                  onPointerDown: begin(pickSv),
                  onPointerMove: move(pickSv),
                  onPointerUp: end,
                  onPointerCancel: end,
                },
                h('span', {
                  style: {
                    position: 'absolute',
                    left: hsv.s * 100 + '%',
                    top: (1 - hsv.v) * 100 + '%',
                    width: '10px',
                    height: '10px',
                    borderRadius: '50%',
                    border: '2px solid #fff',
                    boxShadow: '0 0 0 1px rgba(0,0,0,.65)',
                    transform: 'translate(-50%, -50%)',
                    pointerEvents: 'none',
                  },
                })
              ),
              h(
                'div',
                {
                  title: '色相',
                  style: {
                    position: 'relative',
                    width: '16px',
                    height: '120px',
                    flex: '0 0 auto',
                    borderRadius: '4px',
                    cursor: 'pointer',
                    touchAction: 'none',
                    background:
                      'linear-gradient(to bottom, #ff0000 0%, #ffff00 17%, #00ff00 33%, #00ffff 50%, #0000ff 67%, #ff00ff 83%, #ff0000 100%)',
                  },
                  onPointerDown: begin(pickHue),
                  onPointerMove: move(pickHue),
                  onPointerUp: end,
                  onPointerCancel: end,
                },
                h('span', {
                  style: {
                    position: 'absolute',
                    left: '-3px',
                    right: '-3px',
                    top: (hsv.h / 360) * 100 + '%',
                    height: '4px',
                    borderRadius: '2px',
                    border: '1px solid #fff',
                    boxShadow: '0 0 0 1px rgba(0,0,0,.6)',
                    transform: 'translateY(-50%)',
                    pointerEvents: 'none',
                  },
                })
              ),
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '6px', flex: '1 1 120px', minWidth: '120px' } },
                h(
                  'div',
                  { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(18px, 1fr))', gap: '4px' } },
                  PRESET_COLORS.map((preset) =>
                    h('button', {
                      key: preset,
                      type: 'button',
                      title: preset,
                      onClick: () => applyPreset(preset),
                      style: {
                        height: '16px',
                        padding: 0,
                        borderRadius: '3px',
                        border: '1px solid rgba(128,128,128,.45)',
                        background: preset,
                        cursor: 'pointer',
                      },
                    })
                  )
                ),
                allowAlpha
                  ? h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: '6px' } },
                      h('span', { style: miniLabelStyle }, '背景不透明度'),
                      h('input', {
                        type: 'range',
                        min: 0,
                        max: 255,
                        value: parsed.a,
                        onChange: setAlpha,
                        'aria-label': '背景颜色 alpha',
                        style: { flex: '1 1 60px', accentColor: 'var(--dsw-alias-brand-primary, #5b8def)' },
                      }),
                      h('span', { style: { fontSize: '10px', opacity: 0.7, minWidth: '30px', textAlign: 'right' } },
                        Math.round((parsed.a / 255) * 100) + '%'
                      )
                    )
                  : null,
                h('div', { style: hintStyle },
                  allowAlpha ? 'alpha 在 hex 前两位（#AARRGGBB），也可以用上方的滑块。' : '拖动色相条和画布选色。'
                )
              )
            )
          )
        : null;

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '6px', flex: '1 1 220px', minWidth: '190px' } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
          h('button', {
            type: 'button',
            title: '打开调色板',
            'aria-label': props.label + ' 调色板',
            'aria-expanded': openField ? 'true' : 'false',
            onClick: () => setOpenField(!openField),
            style: { border: 'none', background: 'transparent', padding: 0, cursor: 'pointer', display: 'inline-flex' },
          }, swatch),
          h('span', { style: labelStyle }, props.label),
          h('input', {
            type: 'text',
            value: hexText,
            'aria-label': props.label + ' 颜色值',
            onChange: (event) => setHexText(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') {
                commitHex(hexText);
                event.currentTarget.blur();
              }
            },
            onBlur: () => {
              commitHex(hexText);
              setHexText(value);
            },
            style: Object.assign({}, boxStyle, { width: '104px', fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '11px' }),
          }),
          h('button', {
            type: 'button',
            style: buttonStyle,
            onClick: () => setOpenField(!openField),
          }, openField ? '收起' : '调色')
        ),
        palette
      );
    }


    // --- 通用字段 -----------------------------------------------------------

    function NumberField(props) {
      const [text, setText] = react.useState(() => String(props.value == null ? '' : props.value));
      const focused = react.useRef(false);
      react.useEffect(() => {
        if (!focused.current) setText(String(props.value == null ? '' : props.value));
      }, [props.value]);
      const commit = (raw) => {
        if (raw === '') return;
        const n = Number(raw);
        if (isFinite(n) && props.onChange) props.onChange(n);
      };
      return h(
        'label',
        { style: { display: 'flex', flexDirection: 'column', gap: '3px', flex: props.flex || '0 1 120px', minWidth: '96px' } },
        props.label ? h('span', { style: miniLabelStyle }, props.label) : null,
        h('input', {
          type: 'text',
          inputMode: 'decimal',
          value: text,
          'aria-label': props.label,
          onFocus: () => { focused.current = true; },
          onChange: (event) => {
            const raw = event.target.value;
            setText(raw);
            commit(raw);
          },
          onBlur: () => {
            focused.current = false;
            setText(String(props.value == null ? '' : props.value));
          },
          style: boxStyle,
        })
      );
    }

    function SliderField(props) {
      const value = Number(props.value == null ? props.min : props.value);
      const step = props.step == null ? 1 : props.step;
      const readout = typeof props.format === 'function'
        ? props.format(value)
        : String(Math.round(value * 100) / 100) + (props.suffix || '');
      return h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 190px', minWidth: '180px' } },
        h('span', { style: Object.assign({}, labelStyle, { minWidth: '68px' }) }, props.label),
        h('input', {
          type: 'range',
          min: props.min,
          max: props.max,
          step: step,
          value: value,
          'aria-label': props.label,
          onChange: (event) => {
            if (props.onChange) props.onChange(Number(event.target.value));
          },
          style: { flex: '1 1 80px', minWidth: '80px', accentColor: 'var(--dsw-alias-brand-primary, #5b8def)' },
        }),
        h('span', { style: { fontSize: '10px', opacity: 0.72, minWidth: '48px', textAlign: 'right' } }, readout)
      );
    }

    function TextField(props) {
      const common = {
        value: props.value == null ? '' : props.value,
        'aria-label': props.label,
        placeholder: props.placeholder,
        maxLength: props.maxLength,
        onChange: (event) => {
          if (props.onChange) props.onChange(event.target.value);
        },
        style: Object.assign({}, boxStyle, props.width ? { width: props.width } : null),
      };
      return h(
        'label',
        { style: { display: 'flex', flexDirection: 'column', gap: '3px', flex: props.flex || '1 1 200px', minWidth: '150px' } },
        props.label ? h('span', { style: miniLabelStyle }, props.label) : null,
        props.multiline ? h('textarea', Object.assign({ rows: props.rows || 2, resize: 'vertical' }, common)) : h('input', Object.assign({ type: 'text' }, common))
      );
    }

    function SelectField(props) {
      return h(
        'label',
        { style: { display: 'flex', flexDirection: 'column', gap: '3px', flex: props.flex || '0 1 180px', minWidth: '140px' } },
        props.label ? h('span', { style: miniLabelStyle }, props.label) : null,
        h(
          'select',
          {
            value: props.value == null ? '' : props.value,
            'aria-label': props.label,
            onChange: (event) => {
              if (props.onChange) props.onChange(event.target.value);
            },
            style: boxStyle,
          },
          props.options.map((option) => h('option', { key: option.value, value: option.value, style: selectOptionStyle }, option.label))
        )
      );
    }

    function CheckField(props) {
      return h(
        'label',
        { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', cursor: 'pointer', flex: '0 0 auto' } },
        h('input', {
          type: 'checkbox',
          checked: props.checked !== false,
          onChange: (event) => {
            if (props.onChange) props.onChange(event.target.checked);
          },
          style: { accentColor: 'var(--dsw-alias-brand-primary, #5b8def)', margin: 0 },
        }),
        h('span', null, props.label)
      );
    }

    function FieldGrid(props) {
      return h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'flex-end' } }, props.children);
    }

    // --- 字体 ---------------------------------------------------------------

    function cssColor(value) {
      const text = typeof value === 'string' ? value.trim() : '';
      const argb = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(text);
      if (!argb) return text;
      const a = Math.round((parseInt(argb[1], 16) / 255) * 1000) / 1000;
      const r = parseInt(argb[2], 16);
      const g = parseInt(argb[3], 16);
      const b = parseInt(argb[4], 16);
      return 'rgba(' + r + ', ' + g + ', ' + b + ', ' + a + ')';
    }

    function fontStack(family) {
      const picked = String(family || DEFAULT_FONT_FAMILIES[0]).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      return '"' + picked + '", "Microsoft YaHei UI", "Segoe UI", sans-serif';
    }

    function FontPicker(props) {
      const font = props.font || {};
      const fonts = props.fonts || { installed: [], uploaded: [] };
      const options = [];
      const seen = {};
      const push = (family, label) => {
        const key = String(family).toLowerCase();
        if (!family || seen[key]) return;
        seen[key] = true;
        options.push({ value: family, label: label });
      };
      DEFAULT_FONT_FAMILIES.forEach((family) => push(family, family + '（系统默认）'));
      (fonts.installed || []).forEach((item) => {
        if (item && item.free) push(item.family, item.family + '（免费商用）');
      });
      (fonts.uploaded || []).forEach((item) => push(item.family || item.file, (item.family || item.file) + '（已上传）'));
      push(font.family, font.family + '（当前）');
      return h(
        'div',
        { style: { display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'flex-end' } },
        h(SelectField, {
          label: props.label || '字体',
          value: font.family || DEFAULT_FONT_FAMILIES[0],
          options: options,
          flex: '1 1 220px',
          onChange: (family) => props.onPatch({ family: family }),
        }),
        h(NumberField, {
          label: '字号',
          value: font.size,
          flex: '0 1 84px',
          onChange: (size) => props.onPatch({ size: size }),
        }),
        h(CheckField, {
          label: '粗体',
          checked: font.bold !== false,
          onChange: (bold) => props.onPatch({ bold: bold }),
        })
      );
    }

    function FontsPanel(props) {
      const fonts = props.fonts || { installed: [], uploaded: [] };
      const [status, setStatus] = react.useState('');
      const [notice, setNotice] = react.useState('');
      const [uploading, setUploading] = react.useState(false);
      const inputRef = react.useRef(null);
      const freeFamilies = (fonts.installed || []).filter((item) => item && item.free).map((item) => item.family);
      const uploaded = fonts.uploaded || [];

      const pickFile = () => {
        if (inputRef.current) inputRef.current.click();
      };

      const onFile = (event) => {
        const file = event.target && event.target.files && event.target.files[0];
        event.target.value = '';
        if (!file) return;
        const name = String(file.name || '');
        if (!/\.(ttf|otf)$/i.test(name)) {
          setStatus('只支持 .ttf / .otf 字体文件');
          return;
        }
        if (file.size > 8 * 1024 * 1024) {
          setStatus('字体文件不能超过 8MB');
          return;
        }
        setUploading(true);
        setStatus('正在上传 ' + name + '…');
        const reader = new FileReader();
        reader.onerror = () => {
          setUploading(false);
          setStatus('读取字体文件失败');
        };
        reader.onload = () => {
          const text = String(reader.result || '');
          const comma = text.indexOf(',');
          const base64 = comma >= 0 ? text.slice(comma + 1) : text;
          Promise.resolve(props.onUpload({ name: name, dataBase64: base64 }))
            .then((result) => {
              if (result && result.ok === false) {
                setStatus(result.message || '上传失败');
                return;
              }
              const family = result && result.value ? result.value.family : '';
              setStatus(family ? '已上传：' + family : '已上传');
              setNotice('新字体已复制到 fonts 目录，刷新字体列表即可选择。');
              if (props.onRefresh) props.onRefresh(true);
            })
            .catch((error) => setStatus('上传失败：' + String(error && error.message ? error.message : error)))
            .then(() => setUploading(false));
        };
        reader.readAsDataURL(file);
      };

      const remove = (file) => {
        if (!file) return;
        setStatus('正在删除 ' + file + '…');
        Promise.resolve(props.onDelete(file))
          .then((result) => {
            if (result && result.ok === false) {
              setStatus(result.message || '删除失败');
              return;
            }
            setStatus('已删除 ' + file);
            if (props.onRefresh) props.onRefresh(true);
          })
          .catch((error) => setStatus('删除失败：' + String(error && error.message ? error.message : error)));
      };

      return h(
        Card,
        null,
        h(CardTitle, null, '字体'),
        h('div', { style: hintStyle },
          '上传的 .ttf / .otf 会复制到 ~/.evolution-computer-use/fonts/，浮窗用 PrivateFontCollection 加载。',
          '字体族未安装时会退回 Microsoft YaHei UI → Segoe UI。'
        ),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('button', { type: 'button', style: buttonStyle, onClick: pickFile, disabled: uploading }, uploading ? '上传中…' : '上传字体'),
          h('button', { type: 'button', style: buttonStyle, onClick: () => props.onRefresh && props.onRefresh(true) }, '刷新字体列表'),
          h('span', { style: { fontSize: '11px', opacity: 0.78 } },
            '免费商用（已安装 ' + freeFamilies.length + ' 个）：' + (freeFamilies.length ? freeFamilies.join('、') : '未检测到')
          ),
          h('input', {
            ref: inputRef,
            type: 'file',
            accept: '.ttf,.otf',
            style: { display: 'none' },
            onChange: onFile,
          })
        ),
        status
          ? h('div', {
              role: 'status',
              style: Object.assign({}, hintStyle, /失败|不能|只支持|错误/.test(status) ? { color: 'var(--dsw-alias-state-error-primary, #ff6b6b)' } : null),
            }, status)
          : null,
        notice ? h('div', { style: hintStyle }, notice) : null,
        uploaded.length
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
              uploaded.map((item) =>
                h(
                  'div',
                  { key: item.file, style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '11px' } },
                  h('span', { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                    (item.family || item.file) + ' · ' + item.file
                  ),
                  h('button', { type: 'button', style: buttonStyle, onClick: () => remove(item.file) }, '删除')
                )
              )
            )
          : h('div', { style: hintStyle }, '还没有上传的字体。')
      );
    }

    // --- 预览 ---------------------------------------------------------------

    function previewFrame(text) {
      return h('div', { style: { fontSize: '10px', opacity: 0.6, letterSpacing: '0.4px', textTransform: 'uppercase' } }, text);
    }

    function BannerPreview(props) {
      const banner = props.banner || {};
      const colors = banner.colors || {};
      const fonts = banner.fonts || {};
      const layout = banner.layout || {};
      const main = fonts.main || {};
      const hint = fonts.hint || {};
      const stop = fonts.stop || {};
      const height = Number(banner.height) || 38;
      const pad = Number(layout.padding) || 16;
      const gap = Number(layout.gap) || 10;
      const offsetX = Number(layout.offsetX) || 0;
      const offsetY = Number(layout.offsetY) || 0;
      const text = String(banner.text || '').replace('{app}', '微信');
      const justify = layout.align === 'left' ? 'flex-start' : layout.align === 'right' ? 'flex-end' : 'center';
      return h(
        'div',
        { style: { display: 'flex', justifyContent: justify, padding: '6px 0' } },
        h(
          'div',
          {
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: gap + 'px',
              height: height + 'px',
              boxSizing: 'border-box',
              padding: '0 ' + pad + 'px',
              borderRadius: Math.min(height / 2, 24) + 'px',
              background: cssColor(colors.bg || '#EC181A20'),
              border: '1px solid ' + cssColor(colors.border || 'transparent'),
              color: cssColor(colors.text || '#F5F7FA'),
              opacity: (Number(banner.opacity) || 100) / 100,
              transform: 'translate(' + offsetX * 0.4 + 'px, ' + offsetY * 0.4 + 'px)',
              maxWidth: '100%',
              overflow: 'hidden',
            },
          },
          h('span', {
            style: {
              width: '8px',
              height: '8px',
              borderRadius: '50%',
              background: colors.dot || '#408CFF',
              flex: '0 0 auto',
            },
          }),
          h('span', {
            style: {
              fontSize: Math.min(Number(main.size) || 14, 18) + 'px',
              fontFamily: fontStack(main.family),
              fontWeight: main.bold !== false ? 600 : 400,
              whiteSpace: 'nowrap',
            },
          }, text),
          h('span', {
            style: {
              fontSize: Math.min(Number(hint.size) || 12.5, 16) + 'px',
              fontFamily: fontStack(hint.family),
              fontWeight: hint.bold ? 600 : 400,
              color: colors.hint || '#969CA8',
              whiteSpace: 'nowrap',
            },
          }, banner.hint || ''),
          h('span', {
            style: {
              fontSize: Math.min(Number(stop.size) || 12.5, 16) + 'px',
              fontFamily: fontStack(stop.family),
              fontWeight: stop.bold ? 600 : 400,
              color: colors.stopText || '#F0F2F6',
              background: cssColor(colors.stopBg || '#22FFFFFF'),
              borderRadius: '999px',
              padding: '3px 10px',
              whiteSpace: 'nowrap',
            },
          }, banner.stop || '停下')
        )
      );
    }

    function ThoughtPreview(props) {
      const thought = props.thought || {};
      const colors = thought.colors || {};
      const fonts = thought.fonts || {};
      const title = fonts.title || {};
      const body = fonts.body || {};
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
        previewFrame('思考窗预览'),
        h(
          'div',
          {
            style: {
              width: Math.min(Number(thought.width) || 360, 420) + 'px',
              height: Math.min(Number(thought.height) || 240, 260) + 'px',
              maxWidth: '100%',
              boxSizing: 'border-box',
              borderRadius: '10px',
              border: '1px solid ' + cssColor(colors.border || '#75A1DA'),
              background: cssColor(colors.bg || '#99191D26'),
              opacity: (Number(thought.opacity) || 60) / 100,
              padding: '10px 12px',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
              overflow: 'hidden',
            },
          },
          h('div', {
            style: {
              fontSize: (Number(title.size) || 14) + 'px',
              fontFamily: fontStack(title.family),
              fontWeight: title.bold !== false ? 600 : 400,
              color: colors.text || '#F6F7FA',
              borderBottom: '1px solid ' + (colors.border || '#75A1DA'),
              paddingBottom: '6px',
            },
          }, '思考中…'),
          h('div', {
            style: {
              fontSize: (Number(body.size) || 14) + 'px',
              fontFamily: fontStack(body.family),
              fontWeight: body.bold ? 600 : 400,
              color: colors.text || '#F6F7FA',
              lineHeight: 1.5,
            },
          }, '先枚举当前可见的顶层窗口，再按标题匹配到目标窗口。'),
          h('div', {
            style: {
              fontSize: Math.max(10, (Number(body.size) || 14) * 0.82) + 'px',
              fontFamily: fontStack(body.family),
              color: colors.muted || '#B9C6D8',
            },
          }, '正在读取窗口列表…'),
          h('div', { style: { marginTop: 'auto', height: '3px', borderRadius: '2px', background: colors.accent || '#5B8DEF', width: '62%' } })
        )
      );
    }

    function AuditPreview(props) {
      const audit = props.audit || {};
      const colors = audit.colors || {};
      const fonts = audit.fonts || {};
      const layout = audit.layout || {};
      const title = fonts.title || {};
      const body = fonts.body || {};
      const rows = Math.max(3, Math.min(Number(layout.rows) || 12, 40));
      const sample = [];
      for (let i = 0; i < Math.min(rows, 6); i += 1) {
        sample.push({
          time: '14:0' + i + ':12',
          tool: i % 2 === 0 ? 'desktop' : 'page_open',
          reason: i === 0 ? 'exe:explorer.exe 命中策略' : '',
        });
      }
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
        previewFrame('审计窗预览'),
        h(
          'div',
          {
            style: {
              width: Math.min(Number(audit.width) || 420, 440) + 'px',
              height: Math.min(Number(audit.height) || 340, 300) + 'px',
              maxWidth: '100%',
              boxSizing: 'border-box',
              borderRadius: '10px',
              border: '1px solid ' + cssColor(colors.border || '#2A3140'),
              background: cssColor(colors.bg || '#EB0B0D12'),
              opacity: (Number(audit.opacity) || 88) / 100,
              padding: (Number(layout.padding) || 12) + 'px',
              display: 'flex',
              flexDirection: 'column',
              gap: (Number(layout.gap) || 6) + 'px',
              overflow: 'hidden',
            },
          },
          h('div', {
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              fontSize: (Number(title.size) || 13) + 'px',
              fontFamily: fontStack(title.family),
              fontWeight: title.bold !== false ? 600 : 400,
              color: colors.text || '#E6EAF2',
            },
          }, h('span', null, '操作审计'), h('span', { style: { color: colors.accent || '#4ADE80', fontSize: '11px' } }, '直播')),
          sample.map((row, index) =>
            h(
              'div',
              { key: index, style: { display: 'flex', alignItems: 'flex-start', gap: '6px', fontSize: (Number(body.size) || 12.5) + 'px', fontFamily: fontStack(body.family), color: colors.text || '#E6EAF2' } },
              layout.showThumb
                ? h('span', { style: { width: '24px', height: '16px', flex: '0 0 auto', borderRadius: '3px', background: colors.shot || '#5B8DEF', opacity: 0.6 } })
                : null,
              layout.showTime
                ? h('span', { style: { color: colors.muted || '#8A93A3', flex: '0 0 auto' } }, row.time)
                : null,
              h('span', { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.tool),
              layout.showReason && row.reason
                ? h('span', { style: { color: colors.reason || '#C7B26B', fontSize: '10px', flex: '0 0 auto' } }, row.reason)
                : null
            )
          )
        )
      );
    }


    // --- 各窗口的编辑器 -----------------------------------------------------

    function SectionNote(props) {
      return h('div', { style: hintStyle }, props.children);
    }

    function BannerEditor(props) {
      const banner = props.banner || {};
      const fonts = banner.fonts || {};
      const colors = banner.colors || {};
      const layout = banner.layout || {};
      const custom = banner.position === 'custom';
      const patchFont = (key, patch) => {
        const next = {};
        next[key] = Object.assign({}, fonts[key], patch);
        props.onPatch({ fonts: next });
      };
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h(
          Card,
          null,
          h(CardTitle, null, '文案'),
          h(
            FieldGrid,
            null,
            h(TextField, {
              label: '正文（{app} 会替换成程序名）',
              value: banner.text,
              maxLength: 120,
              flex: '2 1 320px',
              onChange: (text) => props.onPatch({ text: text }),
            }),
            h(TextField, {
              label: '提示文字',
              value: banner.hint,
              maxLength: 120,
              onChange: (hint) => props.onPatch({ hint: hint }),
            }),
            h(TextField, {
              label: '停止按钮',
              value: banner.stop,
              maxLength: 40,
              onChange: (stop) => props.onPatch({ stop: stop }),
            }),
            h(TextField, {
              label: '已停止文案',
              value: banner.stopped,
              maxLength: 40,
              onChange: (stopped) => props.onPatch({ stopped: stopped }),
            })
          )
        ),
        h(
          Card,
          null,
          h(CardTitle, null, '尺寸与位置'),
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: '10px' } },
            h(SliderField, {
              label: '宽度',
              value: banner.width,
              min: 0,
              max: 1600,
              step: 10,
              format: (value) => (value === 0 ? '自动' : value + ' px'),
              onChange: (width) => props.onPatch({ width: width }),
            }),
            h(SliderField, {
              label: '高度',
              value: banner.height,
              min: 28,
              max: 120,
              step: 1,
              suffix: ' px',
              onChange: (height) => props.onPatch({ height: height }),
            }),
            h(SliderField, {
              label: '透明度',
              value: banner.opacity,
              min: 20,
              max: 100,
              step: 1,
              suffix: '%',
              onChange: (opacity) => props.onPatch({ opacity: opacity }),
            }),
            h(SelectField, {
              label: '位置',
              value: banner.position,
              options: BANNER_POSITIONS,
              onChange: (position) => props.onPatch({ position: position }),
            }),
            custom
              ? h(NumberField, {
                  label: 'x（屏幕像素）',
                  value: banner.x == null ? '' : banner.x,
                  flex: '0 1 110px',
                  onChange: (x) => props.onPatch({ x: Math.round(x) }),
                })
              : null,
            custom
              ? h(NumberField, {
                  label: 'y（屏幕像素）',
                  value: banner.y == null ? '' : banner.y,
                  flex: '0 1 110px',
                  onChange: (y) => props.onPatch({ y: Math.round(y) }),
                })
              : null,
            custom
              ? h('button', { type: 'button', style: buttonStyle, onClick: () => props.onPatch({ x: null, y: null }) }, '恢复默认坐标')
              : null
          ),
          h(SectionNote, null, '宽度 0 表示按文字自适应；高度是胶囊高度（28–120 px）；透明度 20–100%。')
        ),
        h(
          Card,
          null,
          h(CardTitle, null, '颜色'),
          h(SectionNote, null, '颜色是 #RRGGBB；带 alpha 的背景是 #AARRGGBB（alpha 在前）。选中颜色后下方预览会立刻更新。'),
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: '10px' } },
            h(ColorField, { label: '背景', value: colors.bg, allowAlpha: true, onChange: (bg) => props.onPatch({ colors: { bg: bg } }) }),
            h(ColorField, { label: '正文', value: colors.text, onChange: (text) => props.onPatch({ colors: { text: text } }) }),
            h(ColorField, { label: '提示', value: colors.hint, onChange: (hint) => props.onPatch({ colors: { hint: hint } }) }),
            h(ColorField, { label: '状态点', value: colors.dot, onChange: (dot) => props.onPatch({ colors: { dot: dot } }) }),
            h(ColorField, { label: '停止按钮底', value: colors.stopBg, allowAlpha: true, onChange: (value) => props.onPatch({ colors: { stopBg: value } }) }),
            h(ColorField, { label: '停止按钮字', value: colors.stopText, onChange: (value) => props.onPatch({ colors: { stopText: value } }) }),
            h(ColorField, { label: '边框', value: colors.border, allowAlpha: true, onChange: (border) => props.onPatch({ colors: { border: border } }) })
          )
        ),
        h(
          Card,
          null,
          h(CardTitle, null, '字体'),
          h(FontPicker, { label: '正文', font: fonts.main, fonts: props.fonts, onPatch: (patch) => patchFont('main', patch) }),
          h(FontPicker, { label: '提示', font: fonts.hint, fonts: props.fonts, onPatch: (patch) => patchFont('hint', patch) }),
          h(FontPicker, { label: '停止按钮', font: fonts.stop, fonts: props.fonts, onPatch: (patch) => patchFont('stop', patch) }),
          h(SectionNote, null, '字体族未安装时会退回 Microsoft YaHei UI → Segoe UI。')
        ),
        h(
          Card,
          null,
          h(CardTitle, null, '排版'),
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'flex-end' } },
            h(SelectField, {
              label: '对齐',
              value: layout.align,
              options: ALIGNS.map((item) => ({ value: item.value, label: item.label })),
              onChange: (align) => props.onPatch({ layout: { align: align } }),
            }),
            h(NumberField, { label: '水平偏移', value: layout.offsetX, onChange: (v) => props.onPatch({ layout: { offsetX: Math.round(v) } }) }),
            h(NumberField, { label: '垂直偏移', value: layout.offsetY, onChange: (v) => props.onPatch({ layout: { offsetY: Math.round(v) } }) })
          ),
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: '10px', marginTop: '8px' } },
            h(SliderField, { label: '元素间距', value: layout.gap, min: 0, max: 60, step: 1, suffix: ' px', onChange: (gap) => props.onPatch({ layout: { gap: gap } }) }),
            h(SliderField, { label: '内边距', value: layout.padding, min: 0, max: 80, step: 1, suffix: ' px', onChange: (padding) => props.onPatch({ layout: { padding: padding } }) })
          )
        ),
        h(Card, null, h(CardTitle, null, '预览'), h(BannerPreview, { banner: banner }))
      );
    }

    function ThoughtEditor(props) {
      const thought = props.thought || {};
      const fonts = thought.fonts || {};
      const colors = thought.colors || {};
      const custom = thought.position === 'custom';
      const patchFont = (key, patch) => {
        const next = {};
        next[key] = Object.assign({}, fonts[key], patch);
        props.onPatch({ fonts: next });
      };
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h(
          Card,
          null,
          h(CardTitle, null, '尺寸与位置'),
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: '10px' } },
            h(SliderField, { label: '宽度', value: thought.width, min: 240, max: 1600, step: 10, suffix: ' px', onChange: (width) => props.onPatch({ width: width }) }),
            h(SliderField, { label: '高度', value: thought.height, min: 160, max: 1600, step: 10, suffix: ' px', onChange: (height) => props.onPatch({ height: height }) }),
            h(SliderField, { label: '透明度', value: thought.opacity, min: 20, max: 100, step: 1, suffix: '%', onChange: (opacity) => props.onPatch({ opacity: opacity }) }),
            h(SelectField, { label: '位置', value: thought.position, options: THOUGHT_POSITIONS, onChange: (position) => props.onPatch({ position: position }) }),
            custom
              ? h(NumberField, { label: 'x（屏幕像素）', value: thought.x == null ? '' : thought.x, flex: '0 1 110px', onChange: (x) => props.onPatch({ x: Math.round(x) }) })
              : null,
            custom
              ? h(NumberField, { label: 'y（屏幕像素）', value: thought.y == null ? '' : thought.y, flex: '0 1 110px', onChange: (y) => props.onPatch({ y: Math.round(y) }) })
              : null,
            custom
              ? h('button', { type: 'button', style: buttonStyle, onClick: () => props.onPatch({ x: null, y: null }) }, '恢复默认坐标')
              : null,
            h(CheckField, { label: '锁定位置（不可拖动）', checked: thought.locked !== false, onChange: (locked) => props.onPatch({ locked: locked }) })
          ),
          h(SectionNote, null, '思考窗是右上角实时显示思考与步骤的小窗；{app} 为空时显示通用文案。')
        ),
        h(
          Card,
          null,
          h(CardTitle, null, '颜色'),
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: '10px' } },
            h(ColorField, { label: '背景', value: colors.bg, allowAlpha: true, onChange: (bg) => props.onPatch({ colors: { bg: bg } }) }),
            h(ColorField, { label: '边框', value: colors.border, onChange: (border) => props.onPatch({ colors: { border: border } }) }),
            h(ColorField, { label: '正文', value: colors.text, onChange: (text) => props.onPatch({ colors: { text: text } }) }),
            h(ColorField, { label: '次要文字', value: colors.muted, onChange: (muted) => props.onPatch({ colors: { muted: muted } }) }),
            h(ColorField, { label: '强调色', value: colors.accent, onChange: (accent) => props.onPatch({ colors: { accent: accent } }) })
          )
        ),
        h(
          Card,
          null,
          h(CardTitle, null, '字体'),
          h(FontPicker, { label: '标题', font: fonts.title, fonts: props.fonts, onPatch: (patch) => patchFont('title', patch) }),
          h(FontPicker, { label: '正文', font: fonts.body, fonts: props.fonts, onPatch: (patch) => patchFont('body', patch) })
        ),
        h(Card, null, h(CardTitle, null, '预览'), h(ThoughtPreview, { thought: thought }))
      );
    }

    function AuditEditor(props) {
      const audit = props.audit || {};
      const fonts = audit.fonts || {};
      const colors = audit.colors || {};
      const layout = audit.layout || {};
      const custom = audit.position === 'custom';
      const patchFont = (key, patch) => {
        const next = {};
        next[key] = Object.assign({}, fonts[key], patch);
        props.onPatch({ fonts: next });
      };
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h(
          Card,
          null,
          h(CardTitle, null, '尺寸与位置'),
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'center' } },
            h(CheckField, { label: '显示审计窗', checked: audit.enabled !== false, onChange: (enabled) => props.onPatch({ enabled: enabled }) }),
            h(CheckField, { label: '锁定位置（不可拖动）', checked: audit.locked !== false, onChange: (locked) => props.onPatch({ locked: locked }) })
          ),
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: '10px', marginTop: '8px' } },
            h(SliderField, { label: '宽度', value: audit.width, min: 220, max: 1600, step: 10, suffix: ' px', onChange: (width) => props.onPatch({ width: width }) }),
            h(SliderField, { label: '高度', value: audit.height, min: 140, max: 1600, step: 10, suffix: ' px', onChange: (height) => props.onPatch({ height: height }) }),
            h(SliderField, { label: '透明度', value: audit.opacity, min: 20, max: 100, step: 1, suffix: '%', onChange: (opacity) => props.onPatch({ opacity: opacity }) }),
            h(SelectField, { label: '位置', value: audit.position, options: AUDIT_POSITIONS, onChange: (position) => props.onPatch({ position: position }) }),
            custom
              ? h(NumberField, { label: 'x（屏幕像素）', value: audit.x == null ? '' : audit.x, flex: '0 1 110px', onChange: (x) => props.onPatch({ x: Math.round(x) }) })
              : null,
            custom
              ? h(NumberField, { label: 'y（屏幕像素）', value: audit.y == null ? '' : audit.y, flex: '0 1 110px', onChange: (y) => props.onPatch({ y: Math.round(y) }) })
              : null,
            custom
              ? h('button', { type: 'button', style: buttonStyle, onClick: () => props.onPatch({ x: null, y: null }) }, '恢复默认坐标')
              : null
          ),
          h(SectionNote, null, 'left-of-thought 表示贴在思考窗左侧、顶边对齐；其余位置贴屏幕四角；custom 用 x / y 屏幕像素。')
        ),
        h(
          Card,
          null,
          h(CardTitle, null, '颜色'),
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: '10px' } },
            h(ColorField, { label: '背景', value: colors.bg, allowAlpha: true, onChange: (bg) => props.onPatch({ colors: { bg: bg } }) }),
            h(ColorField, { label: '边框', value: colors.border, onChange: (border) => props.onPatch({ colors: { border: border } }) }),
            h(ColorField, { label: '正文', value: colors.text, onChange: (text) => props.onPatch({ colors: { text: text } }) }),
            h(ColorField, { label: '次要文字', value: colors.muted, onChange: (muted) => props.onPatch({ colors: { muted: muted } }) }),
            h(ColorField, { label: '成功/强调', value: colors.accent, onChange: (accent) => props.onPatch({ colors: { accent: accent } }) }),
            h(ColorField, { label: '原因', value: colors.reason, onChange: (reason) => props.onPatch({ colors: { reason: reason } }) }),
            h(ColorField, { label: '截图', value: colors.shot, onChange: (shot) => props.onPatch({ colors: { shot: shot } }) })
          )
        ),
        h(
          Card,
          null,
          h(CardTitle, null, '字体'),
          h(FontPicker, { label: '标题', font: fonts.title, fonts: props.fonts, onPatch: (patch) => patchFont('title', patch) }),
          h(FontPicker, { label: '正文', font: fonts.body, fonts: props.fonts, onPatch: (patch) => patchFont('body', patch) })
        ),
        h(
          Card,
          null,
          h(CardTitle, null, '排版'),
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'flex-end' } },
            h(NumberField, { label: '显示行数', value: layout.rows, flex: '0 1 100px', onChange: (rows) => props.onPatch({ layout: { rows: Math.round(rows) } }) }),
            h(SliderField, { label: '内边距', value: layout.padding, min: 0, max: 60, step: 1, suffix: ' px', onChange: (padding) => props.onPatch({ layout: { padding: padding } }) }),
            h(SliderField, { label: '行间距', value: layout.gap, min: 0, max: 40, step: 1, suffix: ' px', onChange: (gap) => props.onPatch({ layout: { gap: gap } }) })
          ),
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: '14px', marginTop: '8px' } },
            h(CheckField, { label: '显示时间', checked: layout.showTime !== false, onChange: (value) => props.onPatch({ layout: { showTime: value } }) }),
            h(CheckField, { label: '显示原因', checked: layout.showReason !== false, onChange: (value) => props.onPatch({ layout: { showReason: value } }) }),
            h(CheckField, { label: '显示截图缩略图', checked: layout.showThumb === true, onChange: (value) => props.onPatch({ layout: { showThumb: value } }) }),
            h(CheckField, { label: '最新一步实时刷新（需开缩略图）', checked: layout.liveThumb === true, onChange: (value) => props.onPatch({ layout: { liveThumb: value } }) })
          )
        ),
        h(Card, null, h(CardTitle, null, '预览'), h(AuditPreview, { audit: audit }))
      );
    }

    function AuditLogEditor(props) {
      const log = props.auditLog || {};
      return h(
        Card,
        null,
        h(CardTitle, null, '审计日志'),
        h(SectionNote, null, '审计日志写在 ~/.evolution-computer-use/audit/audit-YYYY-MM-DD.jsonl，每行一次操作；这里控制保留与截图。'),
        h(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: '14px', alignItems: 'center' } },
          h(CheckField, { label: '记录审计日志', checked: log.enabled !== false, onChange: (enabled) => props.onPatch({ enabled: enabled }) }),
          h(CheckField, { label: '保存截图', checked: log.screenshots !== false, onChange: (screenshots) => props.onPatch({ screenshots: screenshots }) })
        ),
        h(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: '10px', marginTop: '8px' } },
          h(NumberField, { label: '保留天数', value: log.retentionDays, flex: '0 1 110px', onChange: (v) => props.onPatch({ retentionDays: Math.round(v) }) }),
          h(NumberField, { label: '截图总量上限（MB）', value: log.maxScreenshotsMB, flex: '0 1 150px', onChange: (v) => props.onPatch({ maxScreenshotsMB: Math.round(v) }) }),
          h(NumberField, { label: '最多条目', value: log.maxEntries, flex: '0 1 130px', onChange: (v) => props.onPatch({ maxEntries: Math.round(v) }) }),
          h(NumberField, { label: '日志总量上限（MB，0 不限）', value: log.maxLogMB, flex: '0 1 170px', onChange: (v) => props.onPatch({ maxLogMB: Math.round(v) }) })
        )
      );
    }


    // --- 设置容器 -----------------------------------------------------------
    // --- 思考强度自定义面板（v0.9）----------------------------------------------

    // 标准 7 档元数据：与 src/core/thinking-effort.ts 的 THINKING_TIERS 同源。
    // 色系常量只用于高亮边框 / LED / 角标点缀；卡片背景与文字一律取 DSH 主题变量，亮暗自动适配。
    const THINKING_TIER_META = [
      { id: 'off', label: 'Off', cn: '关闭', desc: '不发推理参数', color: '#94a3b8' },
      { id: 'minimal', label: 'Minimal', cn: '极简', desc: '极速点击/翻页', color: '#22d3ee' },
      { id: 'low', label: 'Low', cn: '低', desc: '常规机械步进', color: '#34d399' },
      { id: 'medium', label: 'Medium', cn: '中', desc: '均衡探索操作', color: '#60a5fa' },
      { id: 'high', label: 'High', cn: '高', desc: '排错/改版自愈', color: '#fbbf24' },
      { id: 'xhigh', label: 'XHigh', cn: '超高', desc: '复杂跨端规划', color: '#fb923c' },
      { id: 'max', label: 'Max', cn: '极限', desc: '深度推理上限', color: '#c084fc' },
    ];
    const THINKING_STANDARD_IDS = THINKING_TIER_META.map((tier) => tier.id);
    const THINKING_EXTRA_TIER_COLOR = 'var(--dsw-alias-brand-primary, #5b8def)';

    const THINKING_MAIN_TRIGGERS = [
      { id: 'l3_foreground', label: 'L3 前台接管' },
      { id: 'procedure_repair', label: 'procedure_save / 修复' },
      { id: 'last_step_failed', label: '上一步失败重试' },
      { id: 'stagnant_screen', label: '连续 2 步画面无变化' },
      { id: 'outward_action', label: '外部提交 (outward)' },
    ];
    const THINKING_EXTRA_TRIGGERS = [
      { id: 'tainted_session', label: '污点会话' },
      { id: 'handoff_resume', label: '人工接管恢复' },
      { id: 'pixel_guess', label: '桌面纯像素定位' },
    ];

    // 配置默认值：与 plan §3.1 一致；GET /thinking-effort 缺字段时用它补齐，POST 时提交完整对象。
    const THINKING_DEFAULT_CONFIG = {
      allowedEfforts: [],
      allowUnsupportedEfforts: false,
      autoSwitch: true,
      fastEffort: null,
      elevatedEffort: null,
      downshiftAfterSteadySteps: 2,
      upshiftCooldownSteps: 3,
      maxOtherLaneDeltaTokens: 60000,
      triggers: {
        l3_foreground: true,
        procedure_repair: true,
        last_step_failed: true,
        stagnant_screen: true,
        outward_action: true,
        tainted_session: true,
        handoff_resume: true,
        pixel_guess: true,
      },
      allowSubagentOverride: true,
    };

    // 预设本地兜底：服务端 presets 缺失或为空时使用；有服务端数据时以服务端为准。
    const THINKING_FALLBACK_PRESETS = [
      { id: 'dual', label: '推荐双车道 (low + high)', allowedEfforts: ['low', 'high'] },
      { id: 'fast-dual', label: '极速双档 (minimal + high)', allowedEfforts: ['minimal', 'high'] },
      { id: 'triple', label: '三档阶梯 (low/med/high)', allowedEfforts: ['low', 'medium', 'high'] },
      { id: 'all', label: '全部点亮', allowedEfforts: THINKING_STANDARD_IDS.slice() },
      { id: 'none', label: '清空 (跟随宿主)', allowedEfforts: [] },
    ];

    function normalizeThinkingConfig(input) {
      const source = isObject(input) ? input : {};
      const triggers = Object.assign({}, THINKING_DEFAULT_CONFIG.triggers);
      if (isObject(source.triggers)) {
        Object.keys(triggers).forEach((id) => {
          if (typeof source.triggers[id] === 'boolean') triggers[id] = source.triggers[id];
        });
      }
      const allowed = Array.isArray(source.allowedEfforts)
        ? source.allowedEfforts.filter((id) => typeof id === 'string' && id)
        : [];
      const numberOr = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
      return {
        allowedEfforts: Array.from(new Set(allowed)),
        allowUnsupportedEfforts: typeof source.allowUnsupportedEfforts === 'boolean' ? source.allowUnsupportedEfforts : THINKING_DEFAULT_CONFIG.allowUnsupportedEfforts,
        autoSwitch: typeof source.autoSwitch === 'boolean' ? source.autoSwitch : THINKING_DEFAULT_CONFIG.autoSwitch,
        fastEffort: typeof source.fastEffort === 'string' && source.fastEffort ? source.fastEffort : null,
        elevatedEffort: typeof source.elevatedEffort === 'string' && source.elevatedEffort ? source.elevatedEffort : null,
        downshiftAfterSteadySteps: numberOr(source.downshiftAfterSteadySteps, THINKING_DEFAULT_CONFIG.downshiftAfterSteadySteps),
        upshiftCooldownSteps: numberOr(source.upshiftCooldownSteps, THINKING_DEFAULT_CONFIG.upshiftCooldownSteps),
        maxOtherLaneDeltaTokens: numberOr(source.maxOtherLaneDeltaTokens, THINKING_DEFAULT_CONFIG.maxOtherLaneDeltaTokens),
        triggers,
        allowSubagentOverride: typeof source.allowSubagentOverride === 'boolean' ? source.allowSubagentOverride : THINKING_DEFAULT_CONFIG.allowSubagentOverride,
      };
    }

    function normalizeThinkingModel(model) {
      if (!isObject(model)) return null;
      const raw = Array.isArray(model.efforts) ? model.efforts : [];
      const efforts = [];
      const seen = new Set();
      raw.forEach((item) => {
        let entry = null;
        if (typeof item === 'string' && item) {
          entry = { id: item, name: item, description: '' };
        } else if (isObject(item) && typeof item.id === 'string' && item.id) {
          entry = {
            id: item.id,
            name: typeof item.name === 'string' && item.name ? item.name : item.id,
            description: typeof item.description === 'string' ? item.description : '',
          };
        }
        if (entry && !seen.has(entry.id)) {
          seen.add(entry.id);
          efforts.push(entry);
        }
      });
      return {
        provider: typeof model.provider === 'string' ? model.provider : '',
        model: typeof model.model === 'string' ? model.model : '',
        efforts,
        defaultEffort: typeof model.defaultEffort === 'string' && model.defaultEffort ? model.defaultEffort : null,
        currentEffort: typeof model.currentEffort === 'string' && model.currentEffort ? model.currentEffort : null,
      };
    }

    // 档位列表：服务端 tiers（字符串或对象均可）+ 本地 7 档元数据兜底 + 模型声明的额外档位（如 ultra）追加在后。
    function buildThinkingTiers(serverTiers, extraIds) {
      const metaById = {};
      THINKING_TIER_META.forEach((tier) => { metaById[tier.id] = tier; });
      const list = [];
      const seen = new Set();
      const add = (id, extra) => {
        if (typeof id !== 'string' || !id || seen.has(id)) return;
        seen.add(id);
        const meta = metaById[id] || null;
        const label = (extra && (extra.label || extra.name)) || (meta && meta.label) || id;
        const cn = (extra && (extra.cn || extra.zh)) || (meta && meta.cn) || '';
        const desc = (extra && (extra.desc || extra.description)) || (meta && meta.desc) || '';
        list.push({
          id,
          label: String(label),
          cn: String(cn),
          desc: String(desc),
          color: (meta && meta.color) || THINKING_EXTRA_TIER_COLOR,
        });
      };
      const sourceTiers = Array.isArray(serverTiers) && serverTiers.length ? serverTiers : THINKING_TIER_META;
      sourceTiers.forEach((item) => {
        if (typeof item === 'string') add(item, null);
        else if (isObject(item) && typeof item.id === 'string') add(item.id, item);
      });
      THINKING_TIER_META.forEach((tier) => add(tier.id, null));
      (extraIds || []).forEach((item) => {
        if (typeof item === 'string') add(item, null);
        else if (isObject(item) && typeof item.id === 'string') add(item.id, item);
      });
      return list;
    }

    // 有效点亮池：与服务端 effectiveEfforts 同源，前端本地重算以便点击后立即重绘。
    function computeThinkingEffective(config, declaredIds, orderedIds) {
      const allowedSet = new Set(Array.isArray(config.allowedEfforts) ? config.allowedEfforts : []);
      const allowUnsupported = config.allowUnsupportedEfforts === true;
      return orderedIds.filter((id) => allowedSet.has(id) && (allowUnsupported || declaredIds.includes(id)));
    }

    // 角色校正：留空池 → null；保留仍有效角色；非法快档 → 最低有效档、非法高档 → 最高有效档；单档 → 两角色相同（锁定）。
    function reconcileThinkingRoles(fastEffort, elevatedEffort, effective) {
      if (!effective.length) return { fastEffort: null, elevatedEffort: null };
      return {
        fastEffort: effective.includes(fastEffort) ? fastEffort : effective[0],
        elevatedEffort: effective.includes(elevatedEffort) ? elevatedEffort : effective[effective.length - 1],
      };
    }

    // 档位映射预览（§3.3）：角色被强行点亮为未声明档位时，提示实际会映射到哪个已声明档位。
    function mapThinkingEffort(requested, declaredOrdered, orderedIds) {
      if (typeof requested !== 'string' || !requested) return null;
      if (!declaredOrdered.length) return null;
      if (declaredOrdered.includes(requested)) return requested;
      const nonOffDeclared = declaredOrdered.filter((id) => id !== 'off');
      if (requested === 'off') {
        if (nonOffDeclared.length) return nonOffDeclared[0];
        return declaredOrdered.includes('off') ? 'off' : null;
      }
      const rank = orderedIds.indexOf(requested);
      if (rank >= 0) {
        const lower = nonOffDeclared.filter((id) => {
          const idx = orderedIds.indexOf(id);
          return idx >= 0 && idx <= rank;
        });
        if (lower.length) return lower[lower.length - 1];
      }
      return nonOffDeclared[0] || declaredOrdered[0] || null;
    }

    // 车道提示条文案（plan §6.2 原文）：按有效点亮数 0 / 1 / 2 / ≥3 切换。
    function thinkingLaneText(count) {
      if (count <= 0) return '跟随宿主（follow-host，零侵入，不与 dsh-reasoning-level 等插件冲突）';
      if (count === 1) return '单车道锁定（无跨档冷启动损耗）';
      if (count === 2) return '双车道推荐配置（兼顾操作速度与 Prompt Cache 命中率）';
      return '多车道提醒（每多启用 1 档会新增一条缓存链与冷启动税）';
    }

    function normalizeThinkingPresets(serverPresets) {
      const list = [];
      const seen = new Set();
      const push = (item) => {
        if (!isObject(item) || typeof item.id !== 'string' || !item.id || seen.has(item.id)) return;
        const fallback = THINKING_FALLBACK_PRESETS.find((preset) => preset.id === item.id) || null;
        seen.add(item.id);
        list.push({
          id: item.id,
          label: typeof item.label === 'string' && item.label ? item.label : (fallback ? fallback.label : item.id),
          allowedEfforts: Array.isArray(item.allowedEfforts)
            ? item.allowedEfforts.filter((id) => typeof id === 'string' && id)
            : (fallback ? fallback.allowedEfforts.slice() : []),
        });
      };
      if (Array.isArray(serverPresets)) serverPresets.forEach(push);
      if (!list.length) THINKING_FALLBACK_PRESETS.forEach(push);
      return list;
    }

    // 设置页独立标签页「思考强度」：档位池 + 角色/滞回/触发器，全部即时 POST /thinking-effort。
    function ThinkingEffortPanel() {
      const [config, setConfig] = react.useState(null);
      const [payload, setPayload] = react.useState(null);
      const [hostStatus, setHostStatus] = react.useState(null);
      const [sliderDraft, setSliderDraft] = react.useState({});
      const [error, setError] = react.useState('');
      const [notice, setNotice] = react.useState('');
      const [loading, setLoading] = react.useState(true);
      const [saving, setSaving] = react.useState(false);
      const alive = react.useRef(true);
      const seq = react.useRef(0);
      const lastGood = react.useRef(null);
      const savingRef = react.useRef(false);

      const mergePayload = (data, previous) => {
        const base = previous || {};
        return {
          model: data.model !== undefined ? data.model : (base.model || null),
          status: data.status !== undefined ? data.status : (base.status || null),
          tiers: Array.isArray(data.tiers) ? data.tiers : (base.tiers || null),
          presets: Array.isArray(data.presets) ? data.presets : (base.presets || null),
        };
      };

      const loadHostStatus = () => {
        fetchJson(API + '/plugin-status', { cache: 'no-store' })
          .then((result) => {
            if (!alive.current) return;
            const data = result.data;
            const te = data && data.ok && data.value ? data.value.thinkingEffort : null;
            if (isObject(te)) setHostStatus(te);
          })
          .catch(() => { /* 状态刷新失败不阻塞配置面板 */ });
      };

      const applyGetResult = (data) => {
        const value = normalizeThinkingConfig(data.value);
        lastGood.current = value;
        setConfig(value);
        setSliderDraft({});
        setPayload((prev) => mergePayload(data, prev));
      };

      const load = () => {
        setLoading(true);
        fetchJson(API + '/thinking-effort', { cache: 'no-store' })
          .then((result) => {
            if (!alive.current) return;
            const data = result.data;
            if (data && data.ok && data.value) {
              applyGetResult(data);
              setError('');
            } else {
              setError((data && data.message) || ('读取思考强度设置失败（HTTP ' + result.status + '）'));
            }
          })
          .catch(() => { if (alive.current) setError('读取思考强度设置失败：本机接口没有响应'); })
          .finally(() => { if (alive.current) setLoading(false); });
        loadHostStatus();
      };

      // 轮询只刷新 activeModel/status/lastDecision 与档位元数据，不用服务端配置覆盖本地正在编辑的草稿。
      const poll = () => {
        if (!alive.current) return;
        fetchJson(API + '/thinking-effort', { cache: 'no-store' })
          .then((result) => {
            if (!alive.current) return;
            const data = result.data;
            if (data && data.ok && data.value) setPayload((prev) => mergePayload(data, prev));
          })
          .catch(() => { /* 轮询失败忽略 */ });
        loadHostStatus();
      };

      react.useEffect(() => {
        alive.current = true;
        load();
        const timer = setInterval(() => { poll(); }, 3000);
        return () => {
          alive.current = false;
          if (timer) clearInterval(timer);
        };
      }, []);

      const save = (next) => {
        const mine = seq.current + 1;
        seq.current = mine;
        savingRef.current = true;
        setConfig(next);
        setSaving(true);
        setError('');
        setNotice('');
        fetchJson(API + '/thinking-effort', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ thinkingEffort: next }),
          cache: 'no-store',
        })
          .then((result) => {
            if (!alive.current || mine !== seq.current) return;
            const data = result.data || {};
            if (data && data.ok && data.value) {
              const value = normalizeThinkingConfig(data.value);
              lastGood.current = value;
              setConfig(value);
              setPayload((prev) => mergePayload(data, prev));
              if (typeof data.message === 'string' && data.message) setNotice(data.message);
              setError('');
            } else {
              if (lastGood.current) setConfig(lastGood.current);
              setError((data && data.message) || ('保存思考强度设置失败（HTTP ' + result.status + '）'));
            }
          })
          .catch(() => {
            if (!alive.current || mine !== seq.current) return;
            if (lastGood.current) setConfig(lastGood.current);
            setError('保存思考强度设置失败：本机接口没有响应');
          })
          .finally(() => {
            if (alive.current && mine === seq.current) {
              savingRef.current = false;
              setSaving(false);
            }
          });
      };

      if (!config) {
        return h(
          Card,
          null,
          h(CardTitle, null, '思考强度控制 · 自定义档位'),
          error ? h(ErrorLine, { text: error }) : null,
          h('div', { style: hintStyle }, loading ? '正在读取思考强度设置…' : '还没有读取到思考强度设置。')
        );
      }

      // 状态合并：/plugin-status.thinkingEffort 优先（更新鲜），缺失字段用 GET /thinking-effort.status 补齐。
      const mergedStatus = Object.assign({}, (payload && payload.status) || {});
      if (isObject(hostStatus)) {
        Object.keys(hostStatus).forEach((key) => {
          if (hostStatus[key] !== undefined) mergedStatus[key] = hostStatus[key];
        });
      }
      const modelSource = mergedStatus.activeModel != null ? mergedStatus.activeModel : (payload && payload.model ? payload.model : null);
      const modelInfo = normalizeThinkingModel(modelSource);
      const declaredIds = modelInfo ? modelInfo.efforts.map((effort) => effort.id) : [];
      const allowed = config.allowedEfforts || [];
      const buildExtras = (nextAllowed) => {
        const extras = [];
        const seenExtras = new Set();
        const pushExtra = (id, meta) => {
          if (typeof id !== 'string' || !id || THINKING_STANDARD_IDS.includes(id) || seenExtras.has(id)) return;
          seenExtras.add(id);
          extras.push(meta ? Object.assign({ id }, meta) : id);
        };
        (modelInfo ? modelInfo.efforts : []).forEach((effort) => pushExtra(effort.id, { label: effort.name, description: effort.description }));
        (nextAllowed || []).forEach((id) => pushExtra(id, null));
        return extras;
      };
      const extraIds = buildExtras(allowed);
      const tierList = buildThinkingTiers(payload && payload.tiers, extraIds);
      const orderedIds = tierList.map((tier) => tier.id);
      const effective = computeThinkingEffective(config, declaredIds, orderedIds);
      const rolesView = reconcileThinkingRoles(config.fastEffort, config.elevatedEffort, effective);
      const declaredOrdered = orderedIds.filter((id) => declaredIds.includes(id));
      const presets = normalizeThinkingPresets(payload && payload.presets);
      const hostSupported = mergedStatus.hostSupported;
      const fallbackReason = typeof mergedStatus.fallbackReason === 'string' && mergedStatus.fallbackReason ? mergedStatus.fallbackReason : null;
      const activeModelSupports = mergedStatus.activeModelSupportsEffort;
      const modelNoEffort = !modelInfo || modelInfo.efforts.length === 0;
      const lastDecision = isObject(mergedStatus.lastDecision) ? mergedStatus.lastDecision : null;
      const fullConfig = (patch) => Object.assign({}, config, rolesView, patch || {});

      const toggleTier = (tier) => {
        const declared = declaredIds.includes(tier.id);
        const inPool = allowed.includes(tier.id);
        const disabled = !declared && !config.allowUnsupportedEfforts && !inPool;
        if (disabled) return;
        const nextAllowed = inPool ? allowed.filter((id) => id !== tier.id) : allowed.concat([tier.id]);
        const base = Object.assign({}, config, { allowedEfforts: nextAllowed });
        const nextTiers = buildThinkingTiers(payload && payload.tiers, buildExtras(nextAllowed));
        const nextEffective = computeThinkingEffective(base, declaredIds, nextTiers.map((item) => item.id));
        const nextRoles = reconcileThinkingRoles(config.fastEffort, config.elevatedEffort, nextEffective);
        save(Object.assign({}, base, nextRoles));
      };

      const setAllowUnsupported = (checked) => {
        const base = Object.assign({}, config, { allowUnsupportedEfforts: Boolean(checked) });
        const nextTiers = buildThinkingTiers(payload && payload.tiers, extraIds);
        const nextEffective = computeThinkingEffective(base, declaredIds, nextTiers.map((item) => item.id));
        const nextRoles = reconcileThinkingRoles(config.fastEffort, config.elevatedEffort, nextEffective);
        save(Object.assign({}, base, nextRoles));
      };

      const applyPreset = (preset) => {
        let nextAllowed = preset.allowedEfforts.slice();
        if (preset.id === 'all') {
          const extras = declaredIds.filter((id) => !nextAllowed.includes(id));
          nextAllowed = nextAllowed.concat(extras);
        }
        const base = Object.assign({}, config, { allowedEfforts: nextAllowed });
        const nextTiers = buildThinkingTiers(payload && payload.tiers, buildExtras(nextAllowed));
        const nextEffective = computeThinkingEffective(base, declaredIds, nextTiers.map((item) => item.id));
        const nextRoles = reconcileThinkingRoles(config.fastEffort, config.elevatedEffort, nextEffective);
        save(Object.assign({}, base, nextRoles));
      };

      const pickRole = (role, id) => {
        const nextRoles = {
          fastEffort: role === 'fast' ? id : rolesView.fastEffort,
          elevatedEffort: role === 'elevated' ? id : rolesView.elevatedEffort,
        };
        save(Object.assign({}, config, nextRoles));
      };

      const setSliderPreview = (key, value) => {
        setSliderDraft((prev) => Object.assign({}, prev, { [key]: value }));
      };

      const commitSlider = (key, value) => {
        setSliderDraft((prev) => {
          const copy = Object.assign({}, prev);
          delete copy[key];
          return copy;
        });
        save(fullConfig({ [key]: value }));
      };

      const toggleTrigger = (id) => {
        const triggers = Object.assign({}, config.triggers, { [id]: !config.triggers[id] });
        save(fullConfig({ triggers }));
      };

      const hostSupportedText = '宿主支持：' + (hostSupported === true ? '是' : hostSupported === false ? '否' : '未知');
      const fallbackText = '回退原因：' + (fallbackReason || '无');
      const decisionText = lastDecision
        ? '最近一次决策：lane=' + String(lastDecision.lane || '-') + ' / effort=' + String(lastDecision.effort == null ? '-' : lastDecision.effort) + ' / reason=' + String(lastDecision.reason || '-') + ' / at=' + String(lastDecision.at || '-') + (lastDecision.mappedFrom ? ' / mappedFrom=' + String(lastDecision.mappedFrom) : '')
        : '最近一次决策：暂无';
      const unsupported = hostSupported === false || activeModelSupports === false || mergedStatus.lane === 'unsupported';
      const unsupportedHint = fallbackReason && unsupported
        ? h('div', { style: hintStyle }, '宿主/模型不支持自动升降档，已降级为跟随宿主：' + fallbackReason)
        : null;

      const headerCard = h(
        Card,
        null,
        h(
          CardTitle,
          null,
          '思考强度控制 · 自定义档位',
          saving ? h('span', { style: hintStyle }, '保存中…') : null
        ),
        h('div', { style: hintStyle }, '点击点亮允许大模型使用的思考档位；未点亮的档位不会出现在自动调度与模型可选池中。'),
        h(
          'div',
          { style: { fontSize: '12px', lineHeight: '18px', display: 'flex', flexDirection: 'column', gap: '2px' } },
          h('div', null, modelInfo ? ('当前对话模型：' + (modelInfo.provider || '未知') + '/' + (modelInfo.model || '未知')) : '当前对话模型：未知（尚无活动会话）'),
          modelInfo ? h('div', null, '声明档位：' + (modelInfo.efforts.length ? modelInfo.efforts.map((effort) => effort.id).join('、') : '无')) : null,
          modelInfo ? h('div', null, '当前基线档位：' + (modelInfo.currentEffort || modelInfo.defaultEffort || '未指定')) : null,
          modelNoEffort ? h('div', { style: hintStyle }, '当前模型未声明思考强度档位，本功能不生效（跟随宿主）') : null
        ),
        h(
          'div',
          { role: 'status', style: Object.assign({}, hintStyle, { display: 'flex', flexDirection: 'column', gap: '2px' }) },
          h('div', null, hostSupportedText),
          h('div', null, fallbackText),
          h('div', null, decisionText)
        )
      );

      const litBadge = '已点亮 ' + effective.length + ' 档';
      const laneBanner = h(
        'div',
        {
          role: 'status',
          style: {
            fontSize: '12px',
            lineHeight: '18px',
            padding: '6px 8px',
            borderRadius: '6px',
            border: '1px solid ' + (effective.length === 0
              ? 'var(--dsw-alias-border-l1, rgba(128,128,128,.28))'
              : effective.length >= 3
                ? 'var(--dsw-alias-state-warning, #e0a33b)'
                : 'var(--dsw-alias-brand-primary, #5b8def)'),
            background: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,.12))',
            color: 'var(--dsw-alias-label-primary, #f9fafb)',
          },
        },
        thinkingLaneText(effective.length)
      );

      const tierCards = tierList.map((tier) => {
        const declared = declaredIds.includes(tier.id);
        const inPool = allowed.includes(tier.id);
        const lit = effective.includes(tier.id);
        const disabled = !declared && !config.allowUnsupportedEfforts && !inPool;
        const isFast = rolesView.fastEffort === tier.id;
        const isElevated = rolesView.elevatedEffort === tier.id;
        const badge = lit
          ? (isFast && isElevated ? '锁定' : isFast ? '快档' : isElevated ? '高档' : '可选')
          : (disabled ? '未声明' : '关闭');
        const mapped = lit && (isFast || isElevated) && !declared && declaredOrdered.length
          ? mapThinkingEffort(tier.id, declaredOrdered, orderedIds)
          : null;
        return h(
          'button',
          {
            key: tier.id,
            type: 'button',
            'data-tier': tier.id,
            'aria-label': tier.label + ' ' + tier.cn,
            'aria-pressed': lit ? 'true' : 'false',
            disabled,
            onClick: () => toggleTier(tier),
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: '3px',
              textAlign: 'left',
              flex: '1 1 100px',
              minWidth: '100px',
              maxWidth: '168px',
              padding: '8px 10px',
              borderRadius: '8px',
              border: '1px solid ' + (lit ? tier.color : 'var(--dsw-alias-border-l1, rgba(128,128,128,.28))'),
              background: lit ? 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,.16))' : 'transparent',
              color: 'var(--dsw-alias-label-primary, #f9fafb)',
              cursor: disabled ? 'not-allowed' : 'pointer',
              opacity: disabled ? 0.45 : 1,
              boxShadow: lit ? '0 0 0 1px ' + tier.color : 'none',
            },
          },
          h(
            'span',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '4px' } },
            h('span', {
              style: {
                width: '8px',
                height: '8px',
                borderRadius: '999px',
                display: 'inline-block',
                background: lit ? tier.color : 'var(--dsw-alias-border-l2, rgba(128,128,128,.45))',
                boxShadow: lit ? '0 0 6px ' + tier.color : 'none',
              },
            }),
            h('span', {
              style: {
                fontSize: '10px',
                lineHeight: '14px',
                padding: '0 4px',
                borderRadius: '4px',
                border: '1px solid ' + (lit ? tier.color : 'var(--dsw-alias-border-l1, rgba(128,128,128,.28))'),
                color: 'var(--dsw-alias-label-primary, #f9fafb)',
                fontWeight: 600,
              },
              'data-tier-badge': tier.id,
            }, badge)
          ),
          h('span', { style: { fontSize: '12px', fontWeight: 600 } }, tier.label),
          h('span', { style: { fontSize: '11px', opacity: 0.85 } }, tier.cn),
          h('span', { style: { fontSize: '10px', lineHeight: '14px', opacity: 0.65 } }, tier.desc),
          mapped && mapped !== tier.id ? h('span', { style: { fontSize: '10px', lineHeight: '14px', opacity: 0.8 } }, '映射为 ' + mapped) : null
        );
      });

      const presetButtons = presets.map((preset) => h(
        'button',
        { key: preset.id, type: 'button', 'data-preset': preset.id, style: buttonStyle, onClick: () => applyPreset(preset) },
        preset.label
      ));

      const poolCard = h(
        Card,
        null,
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
            h(CardTitle, null, '大模型可用思考档位池'),
            h('span', {
              style: {
                fontSize: '11px',
                lineHeight: '16px',
                padding: '0 6px',
                borderRadius: '4px',
                border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28))',
                color: 'var(--dsw-alias-label-primary, #f9fafb)',
              },
            }, litBadge)
          ),
          h(CheckField, {
            label: '允许强行点亮未声明档位',
            checked: config.allowUnsupportedEfforts === true,
            onChange: setAllowUnsupported,
          })
        ),
        laneBanner,
        unsupportedHint,
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px' } }, tierCards),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px', marginTop: '4px' } },
          h('span', { style: hintStyle }, '快捷预设：'),
          presetButtons
        )
      );

      const rolePills = (role, accentColor) => {
        if (!effective.length) return [h('span', { key: 'empty', style: hintStyle }, '请先在上方点亮至少 1 个档位')];
        return effective.map((id) => {
          const active = (role === 'fast' ? rolesView.fastEffort : rolesView.elevatedEffort) === id;
          return h(
            'button',
            {
              key: id,
              type: 'button',
              'aria-label': (role === 'fast' ? '快档 ' : '高档 ') + id,
              'aria-pressed': active ? 'true' : 'false',
              onClick: () => pickRole(role, id),
              style: Object.assign({}, buttonStyle, {
                fontFamily: 'Consolas, Menlo, monospace',
                borderColor: active ? accentColor : undefined,
                background: active ? 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,.16))' : 'transparent',
                fontWeight: active ? 600 : 400,
              }),
            },
            id
          );
        });
      };

      const roleBoxes = h(
        'div',
        { style: { display: 'flex', flexWrap: 'wrap', gap: '8px' } },
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '6px', flex: '1 1 220px', padding: '8px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28))', background: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,.08))' } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' } },
            h('span', { style: { fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-primary, #f9fafb)' } }, '机械步进默认档（快档）'),
            h('span', { style: miniLabelStyle }, 'steady')
          ),
          h('div', { style: rowStyle }, rolePills('fast', '#10b981'))
        ),
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '6px', flex: '1 1 220px', padding: '8px', borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28))', background: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,.08))' } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' } },
            h('span', { style: { fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-primary, #f9fafb)' } }, '排错 / 高危升档目标（高档）'),
            h('span', { style: miniLabelStyle }, 'elevated')
          ),
          h('div', { style: rowStyle }, rolePills('elevated', '#f59e0b'))
        )
      );

      const sliderBlock = (opts) => {
        const draftValue = sliderDraft[opts.key];
        const value = draftValue != null ? draftValue : config[opts.key];
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '4px', flex: '1 1 200px', minWidth: '190px' } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' } },
            h('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-primary, #f9fafb)' } }, opts.label),
            h('span', { style: { fontSize: '11px', fontWeight: 600, color: 'var(--dsw-alias-label-primary, #f9fafb)' } }, opts.readout(value))
          ),
          h('input', {
            type: 'range',
            min: opts.min,
            max: opts.max,
            step: opts.step,
            value: value,
            'aria-label': opts.label,
            onInput: (event) => setSliderPreview(opts.key, Number(event.target.value)),
            onChange: (event) => commitSlider(opts.key, Number(event.target.value)),
            style: { width: '100%', accentColor: 'var(--dsw-alias-brand-primary, #5b8def)' },
          }),
          h('div', { style: hintStyle }, opts.hint)
        );
      };

      const slidersRow = h(
        'div',
        { style: { display: 'flex', flexWrap: 'wrap', gap: '10px' } },
        sliderBlock({
          key: 'downshiftAfterSteadySteps',
          label: '连续机械步数达到 N 步才降档',
          min: 1,
          max: 5,
          step: 1,
          readout: (value) => String(value) + ' 步',
          hint: '防止短暂 1 步操作来回换档',
        }),
        sliderBlock({
          key: 'upshiftCooldownSteps',
          label: '升档后冷却期',
          min: 1,
          max: 6,
          step: 1,
          readout: (value) => String(value) + ' 步',
          hint: '升档稳定 N 步后才允许回落',
        }),
        sliderBlock({
          key: 'maxOtherLaneDeltaTokens',
          label: '对面车道未同步增量闸门',
          min: 5000,
          max: 200000,
          step: 1000,
          readout: (value) => String(value) + ' tokens',
          hint: '对面车道落后超限则暂不切（范围 5000–200000，默认 60000）',
        })
      );

      const triggerChip = (def) => {
        const active = config.triggers[def.id] !== false;
        return h(
          'button',
          {
            key: def.id,
            type: 'button',
            'data-trigger': def.id,
            'aria-pressed': active ? 'true' : 'false',
            onClick: () => toggleTrigger(def.id),
            style: Object.assign({}, buttonStyle, {
              borderColor: active ? 'var(--dsw-alias-brand-primary, #5b8def)' : 'var(--dsw-alias-border-l1, rgba(128,128,128,.28))',
              background: active ? 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,.16))' : 'transparent',
              fontWeight: active ? 600 : 400,
              color: 'var(--dsw-alias-label-primary, #f9fafb)',
            }),
          },
          (active ? '✓ ' : '+ ') + def.label
        );
      };

      const triggerRow = h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
        h('div', { style: hintStyle }, '强制立即升档触发器（命中后 0ms 切高档）：'),
        h('div', { style: rowStyle }, THINKING_MAIN_TRIGGERS.map(triggerChip))
      );

      const extraTriggerRow = h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
        h('div', { style: hintStyle }, '补充触发器（v0.8 对接）'),
        h('div', { style: rowStyle }, THINKING_EXTRA_TRIGGERS.map(triggerChip))
      );

      const schedulerCard = h(
        Card,
        null,
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            h(CardTitle, null, '调度角色与缓存滞回规则'),
            h('div', { style: hintStyle }, '从上面已点亮的档位中指定「快档」与「高档」，并控制换档节奏保护 Prompt Cache')
          ),
          h(CheckField, {
            label: '启用自动升降档',
            checked: config.autoSwitch !== false,
            onChange: (checked) => save(fullConfig({ autoSwitch: Boolean(checked) })),
          })
        ),
        roleBoxes,
        slidersRow,
        triggerRow,
        extraTriggerRow
      );

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        error ? h(ErrorLine, { text: error }) : null,
        notice ? h('div', { style: { fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-state-success, #3ba55d)' } }, notice) : null,
        headerCard,
        poolCard,
        schedulerCard
      );
    }




    const TABS = [
      { id: 'mode', label: '模式' },
      { id: 'banner', label: '操作横幅' },
      { id: 'thought', label: '思考窗' },
      { id: 'audit', label: '审计窗' },
      { id: 'apps', label: '按应用' },
      { id: 'sound', label: '提示音' },
      { id: 'review', label: '操作审阅' },
      { id: 'status', label: '状态检测' },
      { id: 'thinking', label: '思考强度' },
    ];

    const POLICY_MODES = [
      { value: 'inherit', label: '跟随全局' },
      { value: 'foreground', label: '只能前台' },
      { value: 'background', label: '只能后台' },
      { value: 'session', label: '只能子会话' },
    ];

    const POLICY_PERCEPTIONS = [
      { value: 'inherit', label: '感知：自动' },
      { value: 'uia', label: '无障碍文字' },
      { value: 'screen', label: '截图' },
      { value: 'browser', label: '网页 CDP' },
    ];

    function fetchJson(url, options) {
      return fetch(url, options).then((response) =>
        response.json().then(
          (data) => ({ status: response.status, data: data }),
          () => ({
            status: response.status,
            data: { ok: false, message: '本机接口返回了非 JSON 响应（HTTP ' + response.status + '）' },
          })
        )
      );
    }

    function AppearanceSettings(props) {
      const initialTab = props && props.initialTab ? props.initialTab : 'banner';
      const [tab, setTab] = react.useState(initialTab);
      const [appearance, setAppearance] = react.useState(null);
      const [fonts, setFonts] = react.useState({ installed: [], uploaded: [] });
      const [fontsError, setFontsError] = react.useState('');
      const [fontsBusy, setFontsBusy] = react.useState(false);
      const [error, setError] = react.useState('');
      const [busy, setBusy] = react.useState(false);
      const alive = react.useRef(true);
      const timer = react.useRef(null);
      const draft = react.useRef(null);
      const lastGood = react.useRef(null);
      const seq = react.useRef(0);

      const commit = (value) => {
        lastGood.current = value;
        draft.current = value;
        setAppearance(value);
      };

      const rollback = () => {
        if (lastGood.current) {
          draft.current = lastGood.current;
          setAppearance(lastGood.current);
        }
      };

      const save = (next, mine) => {
        fetchJson(API + '/appearance', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(next),
          cache: 'no-store',
        })
          .then((result) => {
            if (!alive.current || mine !== seq.current) return;
            const data = result.data;
            if (data && data.ok && data.value) {
              commit(data.value);
              setError('');
            } else {
              rollback();
              setError((data && data.message) || '保存外观设置失败（HTTP ' + result.status + '）');
            }
          })
          .catch(() => {
            if (!alive.current || mine !== seq.current) return;
            rollback();
            setError('保存外观设置失败：本机接口没有响应');
          })
          .finally(() => {
            if (alive.current && mine === seq.current) setBusy(false);
          });
      };

      const queue = (next) => {
        const mine = seq.current + 1;
        seq.current = mine;
        draft.current = next;
        setAppearance(next);
        setBusy(true);
        setError('');
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => {
          timer.current = null;
          save(draft.current, mine);
        }, 400);
      };

      const patchSection = (section, patch) => {
        const base = draft.current || appearance;
        if (!base) return;
        const next = Object.assign({}, base);
        next[section] = mergeDeep(base[section], patch);
        queue(next);
      };

      const patchRoot = (key, patch) => {
        const base = draft.current || appearance;
        if (!base) return;
        const next = Object.assign({}, base);
        next[key] = mergeDeep(base[key], patch);
        queue(next);
      };

      const loadAppearance = () => {
        setBusy(true);
        fetchJson(API + '/appearance', { cache: 'no-store' })
          .then((result) => {
            if (!alive.current) return;
            const data = result.data;
            if (data && data.ok && data.value) {
              commit(data.value);
              setError('');
            } else {
              setError((data && data.message) || '读取外观设置失败（HTTP ' + result.status + '）');
            }
          })
          .catch(() => {
            if (alive.current) setError('读取外观设置失败：本机接口没有响应');
          })
          .finally(() => {
            if (alive.current) setBusy(false);
          });
      };

      const loadFonts = (force) => {
        setFontsBusy(true);
        fetchJson(API + '/fonts' + (force ? '?refresh=1' : ''), { cache: 'no-store' })
          .then((result) => {
            if (!alive.current) return;
            const data = result.data;
            if (data && data.ok && data.value) {
              setFonts({
                installed: Array.isArray(data.value.installed) ? data.value.installed : [],
                uploaded: Array.isArray(data.value.uploaded) ? data.value.uploaded : [],
              });
              setFontsError('');
            } else {
              setFontsError((data && data.message) || '读取字体列表失败（HTTP ' + result.status + '）');
            }
          })
          .catch(() => {
            if (alive.current) setFontsError('读取字体列表失败：本机接口没有响应');
          })
          .finally(() => {
            if (alive.current) setFontsBusy(false);
          });
      };

      const uploadFont = (payload) =>
        fetchJson(API + '/fonts', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          cache: 'no-store',
        }).then((result) => result.data || { ok: false, message: 'HTTP ' + result.status });

      const deleteFont = (file) =>
        fetchJson(API + '/fonts?file=' + encodeURIComponent(file), {
          method: 'DELETE',
          cache: 'no-store',
        }).then((result) => result.data || { ok: false, message: 'HTTP ' + result.status });

      react.useEffect(() => {
        alive.current = true;
        loadAppearance();
        loadFonts(false);
        return () => {
          const pending = timer.current;
          timer.current = null;
          alive.current = false;
          if (pending) {
            clearTimeout(pending);
            // 防抖等待期间卸载（切页/关面板）也要把最后一次改动立即发给服务端，不能丢。
            save(draft.current, seq.current);
          }
        };
      }, []);

      const StatusLine = busy
        ? h('span', { style: { fontSize: '10px', opacity: 0.65 } }, '保存中…')
        : fontsBusy
          ? h('span', { style: { fontSize: '10px', opacity: 0.65 } }, '读取字体…')
          : null;

      const tabBar = h(
        'div',
        { role: 'tablist', 'aria-label': '外观设置分区', style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
        TABS.map((item) => {
          const active = tab === item.id;
          return h(
            'button',
            {
              key: item.id,
              type: 'button',
              role: 'tab',
              'aria-selected': active ? 'true' : 'false',
              onClick: (event) => {
                event.stopPropagation();
                setTab(item.id);
              },
              style: {
                fontSize: '11px',
                lineHeight: '22px',
                padding: '0 10px',
                borderRadius: '999px',
                border: '1px solid ' + (active ? 'transparent' : 'var(--dsw-alias-border-l1, rgba(128,128,128,.28))'),
                background: active ? 'var(--dsw-alias-brand-primary, #5b8def)' : 'transparent',
                color: active ? onBrandText : 'inherit',
                fontWeight: active ? 600 : 400,
                cursor: 'pointer',
              },
            },
            item.label
          );
        })
      );

      let body = null;
      if (tab === 'mode') {
        body = props && props.modeSection ? props.modeSection : null;
      } else if (tab === 'apps') {
        body = h(PerAppPanel, null);
      } else if (tab === 'sound') {
        body = h(ForegroundSoundPanel, null);
      } else if (tab === 'review') {
        body = h(ProcedureReviewPanel, null);
      } else if (tab === 'status') {
        body = h(PluginStatusPanel, null);
      } else if (tab === 'thinking') {
        body = h(ThinkingEffortPanel, null);
      } else if (!appearance) {
        body = h('div', { style: hintStyle }, busy ? '正在读取外观设置…' : '还没有读取到外观设置，请点「重新读取」。');
      } else if (tab === 'banner') {
        body = h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
          h(BannerEditor, {
            banner: appearance.banner || {},
            fonts: fonts,
            onPatch: (patch) => patchSection('banner', patch),
          }),
          fontsError ? h(ErrorLine, { text: fontsError }) : null,
          h(FontsPanel, {
            fonts: fonts,
            onRefresh: loadFonts,
            onUpload: uploadFont,
            onDelete: deleteFont,
          })
        );
      } else if (tab === 'thought') {
        body = h(ThoughtEditor, {
          thought: appearance.thought || {},
          fonts: fonts,
          onPatch: (patch) => patchSection('thought', patch),
        });
      } else if (tab === 'audit') {
        body = h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
          h(AuditEditor, {
            audit: appearance.audit || {},
            fonts: fonts,
            onPatch: (patch) => patchSection('audit', patch),
          }),
          h(AuditLogEditor, {
            auditLog: appearance.auditLog || {},
            onPatch: (patch) => patchRoot('auditLog', patch),
          })
        );
      }

      return h(
        'div',
        {
          onClick: (event) => event.stopPropagation(),
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
            marginTop: '6px',
            padding: '8px',
            borderRadius: '8px',
            border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28))',
            background: 'var(--dsw-alias-bg-base, rgba(0,0,0,.06))',
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('span', { style: { fontSize: '12px', fontWeight: 600 } }, '外观设置'),
          StatusLine,
          h('button', {
            type: 'button',
            style: buttonStyle,
            onClick: () => {
              loadAppearance();
              loadFonts(false);
            },
          }, '重新读取')
        ),
        tabBar,
        error ? h(ErrorLine, { text: error }) : null,
        body
      );
    }

    // --- 按应用策略 ---------------------------------------------------------

    function PerAppPanel() {
      const [windows, setWindows] = react.useState([]);
      const [policies, setPolicies] = react.useState({ version: 1, apps: [] });
      const [search, setSearch] = react.useState('');
      const [selected, setSelected] = react.useState(null);
      const [loading, setLoading] = react.useState(false);
      const [saving, setSaving] = react.useState(false);
      const [error, setError] = react.useState('');
      const alive = react.useRef(true);
      const seq = react.useRef(0);
      const lastGood = react.useRef({ version: 1, apps: [] });

      const apps = Array.isArray(policies.apps) ? policies.apps : [];

      const policyFor = (win) => {
        if (!win) return null;
        const exeKey = win.exe ? ('exe:' + String(win.exe)).toLowerCase() : '';
        const titleKey = win.title ? ('title:' + String(win.title)).toLowerCase() : '';
        return apps.find((item) => String(item.match || '').toLowerCase() === exeKey && exeKey)
          || apps.find((item) => String(item.match || '').toLowerCase() === titleKey && titleKey)
          || null;
      };

      const load = (force) => {
        setLoading(true);
        fetchJson(API + '/apps' + (force ? '?refresh=1' : ''), { cache: 'no-store' })
          .then((result) => {
            if (!alive.current) return;
            const data = result.data;
            if (data && data.ok && data.value) {
              const list = Array.isArray(data.value.windows) ? data.value.windows : [];
              setWindows(list);
              const nextPolicies = data.value.policies && Array.isArray(data.value.policies.apps)
                ? data.value.policies
                : { version: 1, apps: [] };
              setPolicies(nextPolicies);
              lastGood.current = nextPolicies;
              setError('');
            } else {
              setError((data && data.message) || '读取窗口列表失败（HTTP ' + result.status + '）');
            }
          })
          .catch(() => {
            if (alive.current) setError('读取窗口列表失败：本机接口没有响应');
          })
          .finally(() => {
            if (alive.current) setLoading(false);
          });
      };

      const send = (next) => {
        setPolicies(next);
        setSaving(true);
        setError('');
        const mine = seq.current + 1;
        seq.current = mine;
        fetchJson(API + '/policies', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ version: 1, apps: next.apps }),
          cache: 'no-store',
        })
          .then((result) => {
            if (!alive.current || mine !== seq.current) return;
            const data = result.data;
            if (data && data.ok && data.value) {
              setPolicies(data.value);
              lastGood.current = data.value;
            } else {
              setPolicies(lastGood.current);
              setError((data && data.message) || '保存按应用策略失败（HTTP ' + result.status + '）');
            }
          })
          .catch(() => {
            if (!alive.current || mine !== seq.current) return;
            setPolicies(lastGood.current);
            setError('保存按应用策略失败：本机接口没有响应');
          })
          .finally(() => {
            if (alive.current && mine === seq.current) setSaving(false);
          });
      };

      const setModeFor = (win, mode) => {
        if (!win) return;
        const existing = policyFor(win);
        const exeKey = win.exe ? ('exe:' + String(win.exe)).toLowerCase() : '';
        const titleKey = win.title ? ('title:' + String(win.title)).toLowerCase() : '';
        const keep = apps.filter((item) => {
          const key = String(item.match || '').toLowerCase();
          return (!exeKey || key !== exeKey) && (!titleKey || key !== titleKey);
        });
        const nextApps = keep.slice();
        if (mode !== 'inherit') {
          const match = win.exe ? 'exe:' + win.exe : win.title ? 'title:' + win.title : '';
          if (!match) return;
          nextApps.push({
            match: match,
            label: String(win.title || win.exe || match).trim().slice(0, 120),
            mode: mode,
            ...(existing && existing.maxMode ? { maxMode: existing.maxMode } : {}),
            ...(existing && existing.perception ? { perception: existing.perception } : {}),
          });
        }
        send({ version: 1, apps: nextApps });
      };

      const setPerceptionFor = (win, perception) => {
        if (!win) return;
        const exeKey = win.exe ? ('exe:' + String(win.exe)).toLowerCase() : '';
        const titleKey = win.title ? ('title:' + String(win.title)).toLowerCase() : '';
        const match = win.exe ? 'exe:' + win.exe : win.title ? 'title:' + win.title : '';
        if (!match) return;
        const existing = policyFor(win);
        const keep = apps.filter((item) => {
          const key = String(item.match || '').toLowerCase();
          return (!exeKey || key !== exeKey) && (!titleKey || key !== titleKey);
        });
        const next = {
          match: match,
          label: String(win.title || win.exe || match).trim().slice(0, 120),
          mode: existing ? existing.mode : 'background',
        };
        if (existing && existing.maxMode) next.maxMode = existing.maxMode;
        if (perception && perception !== 'inherit') next.perception = perception;
        send({ version: 1, apps: keep.concat([next]) });
      };

      const removePolicy = (policy) => {
        send({
          version: 1,
          apps: apps.filter((item) => item.match !== policy.match),
        });
      };

      react.useEffect(() => {
        alive.current = true;
        load(false);
        return () => {
          alive.current = false;
        };
      }, []);

      const keyword = search.trim().toLowerCase();
      const visible = windows.filter((win) => {
        if (!keyword) return true;
        const title = String(win.title || '').toLowerCase();
        const exe = String(win.exe || '').toLowerCase();
        return title.indexOf(keyword) >= 0 || exe.indexOf(keyword) >= 0;
      });
      const selectedWindow = selected === null ? null : windows.find((win) => win.hwnd === selected) || null;
      const selectedPolicy = selectedWindow ? policyFor(selectedWindow) : null;
      const selectedMode = selectedPolicy ? selectedPolicy.mode : 'inherit';
      const selectedPerception = selectedPolicy && selectedPolicy.perception ? selectedPolicy.perception : 'inherit';

      const toolbar = h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
        h('input', {
          type: 'text',
          value: search,
          placeholder: '搜索标题或 exe',
          'aria-label': '搜索窗口',
          onChange: (event) => setSearch(event.target.value),
          style: Object.assign({}, boxStyle, { flex: '1 1 160px', minWidth: '120px' }),
        }),
        h('button', {
          type: 'button',
          style: buttonStyle,
          onClick: () => load(true),
          disabled: loading,
        }, loading ? '刷新中…' : '刷新窗口'),
        saving ? h('span', { style: { fontSize: '10px', opacity: 0.65 } }, '保存策略中…') : null,
        h('span', { style: { fontSize: '10px', opacity: 0.55 } }, visible.length + ' / ' + windows.length + ' 个窗口')
      );

      const selectionCard = selectedWindow
        ? h(
            Card,
            null,
            h(CardTitle, null, '已选窗口'),
            h('div', { style: { fontSize: '11px', fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, selectedWindow.title || '（无标题）'),
            h('div', { style: hintStyle }, (selectedWindow.exe || '未知程序') + ' · ' + selectedWindow.width + '×' + selectedWindow.height),
            h(
              'div',
              { style: { display: 'inline-flex', alignItems: 'stretch', border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.45))', borderRadius: '7px', overflow: 'hidden' } },
              POLICY_MODES.map((item, index) =>
                h(
                  'button',
                  {
                    key: item.value,
                    type: 'button',
                    disabled: saving,
                    onClick: () => setModeFor(selectedWindow, item.value),
                    style: {
                      fontSize: '11px',
                      lineHeight: '22px',
                      padding: '0 10px',
                      border: 'none',
                      borderLeft: index === 0 ? 'none' : '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28))',
                      background: selectedMode === item.value ? 'var(--dsw-alias-brand-primary, #5b8def)' : 'transparent',
                      color: selectedMode === item.value ? onBrandText : 'inherit',
                      fontWeight: selectedMode === item.value ? 600 : 400,
                      cursor: saving ? 'progress' : 'pointer',
                    },
                  },
                  item.label
                )
              )
            ),
            h(
              'div',
              { style: { display: 'inline-flex', alignItems: 'stretch', border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.45))', borderRadius: '7px', overflow: 'hidden', marginTop: '6px' } },
              POLICY_PERCEPTIONS.map((item, index) =>
                h(
                  'button',
                  {
                    key: item.value,
                    type: 'button',
                    disabled: saving,
                    onClick: () => setPerceptionFor(selectedWindow, item.value),
                    style: {
                      fontSize: '11px',
                      lineHeight: '22px',
                      padding: '0 8px',
                      border: 'none',
                      borderLeft: index === 0 ? 'none' : '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28))',
                      background: selectedPerception === item.value ? 'var(--dsw-alias-brand-primary, #5b8def)' : 'transparent',
                      color: selectedPerception === item.value ? onBrandText : 'inherit',
                      fontWeight: selectedPerception === item.value ? 600 : 400,
                      cursor: saving ? 'progress' : 'pointer',
                    },
                  },
                  item.label
                )
              )
            ),
            h('div', { style: hintStyle },
              selectedMode === 'foreground'
                ? '该程序的操作会先请求管理员助手（UAC），用户拒绝则操作失败。'
                : selectedMode === 'session'
                  ? '该程序的操作会在独立子会话容器里用真实输入完成，不占主桌面鼠标键盘。'
                  : selectedMode === 'background'
                    ? '该程序的操作会降到后台模式，不动用户的鼠标键盘。'
                    : '使用上方「模式」里的全局设置；保存后会删掉该程序的前后台策略。'
            )
          )
        : h('div', { style: hintStyle }, '点击下方窗口卡片，为它指定跟随全局 / 只能前台 / 只能后台 / 只能子会话。');

      const grid = h(
        'div',
        { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: '8px' } },
        visible.map((win) => {
          const policy = policyFor(win);
          const active = selected === win.hwnd;
          return h(
            'button',
            {
              key: win.hwnd,
              type: 'button',
              onClick: () => setSelected(win.hwnd),
              title: win.title || win.exe,
              style: {
                display: 'flex',
                flexDirection: 'column',
                gap: '4px',
                textAlign: 'left',
                padding: '6px',
                borderRadius: '8px',
                background: 'var(--dsw-alias-bg-layer-1, rgba(0,0,0,.12))',
                border: active
                  ? '2px solid var(--dsw-alias-brand-primary, #5b8def)'
                  : '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28))',
                cursor: 'pointer',
                color: 'inherit',
                overflow: 'hidden',
              },
            },
            win.thumbnail
              ? h('img', {
                  src: win.thumbnail,
                  alt: '',
                  style: { width: '100%', height: '86px', objectFit: 'cover', borderRadius: '5px', background: '#0b0d12', display: 'block' },
                })
              : h('div', {
                  style: { width: '100%', height: '86px', borderRadius: '5px', background: 'var(--dsw-alias-bg-module-platform, rgba(0,0,0,.2))', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '18px', opacity: 0.4 },
                }, '🪟'),
            h('div', { style: { fontSize: '11px', fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, win.title || '（无标题）'),
            h('div', { style: { fontSize: '10px', opacity: 0.6, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
              (win.exe || '') + (win.minimized ? ' · 最小化' : '')
            ),
            policy
              ? h('div', {
                  style: { alignSelf: 'flex-start', fontSize: '10px', lineHeight: '15px', padding: '0 6px', borderRadius: '999px', background: policy.mode === 'foreground' ? 'rgba(91,141,239,.22)' : 'rgba(74,222,128,.18)', color: 'inherit' },
                }, policy.mode === 'foreground' ? '只能前台' : policy.mode === 'session' ? '只能子会话' : '只能后台')
              : h('div', { style: { fontSize: '10px', opacity: 0.45 } }, '跟随全局')
          );
        })
      );

      const policyList = h(
        Card,
        null,
        h(CardTitle, null, '已保存的按应用策略'),
        h('div', { style: hintStyle }, '匹配顺序：exe: → title:（app: 由 agent 打开的名字记录，也可在这里删除）。先匹配先赢，未被匹配的程序用全局模式。'),
        apps.length
          ? apps.map((policy, index) =>
              h(
                'div',
                { key: String(policy.match) + '#' + index, style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '11px', flexWrap: 'wrap' } },
                h('span', { style: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '10px', opacity: 0.8 } }, policy.match),
                h('span', { style: { flex: '1 1 100px', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, policy.label || ''),
                h('span', { style: { opacity: 0.7 } }, policy.mode === 'foreground' ? '只能前台' : policy.mode === 'session' ? '只能子会话' : '只能后台'),
                h('button', { type: 'button', style: buttonStyle, disabled: saving, onClick: () => removePolicy(policy) }, '删除')
              )
            )
          : h('div', { style: hintStyle }, '还没有按应用策略。')
      );

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h(Card, null,
          h(CardTitle, null, '按应用策略'),
          h('div', { style: hintStyle }, '仿 OBS 窗口捕捉：选择要控制的程序窗口，指定它只能前台或只能后台；未指定的程序沿用全局模式。'),
          error ? h(ErrorLine, { text: error }) : null,
          toolbar
        ),
        selectionCard,
        loading && !windows.length
          ? h('div', { style: hintStyle }, '正在枚举可见窗口…')
          : windows.length
            ? grid
            : h('div', { style: hintStyle }, '没有可选择的窗口。先把要控制的程序窗口打开，再点「刷新窗口」。'),
        policyList
      );
    }

    // --- 操作审阅（v0.8 操作草稿：批准后生效 / 拒绝后恢复旧版） -----------------

    function ProcedureReviewPanel() {
      const [drafts, setDrafts] = react.useState(null);
      const [loading, setLoading] = react.useState(false);
      const [working, setWorking] = react.useState('');
      const [message, setMessage] = react.useState('');
      const [error, setError] = react.useState('');
      const alive = react.useRef(true);

      const loadDrafts = (silent) => {
        if (!silent) setLoading(true);
        fetchJson(API + '/procedures/drafts', { cache: 'no-store' })
          .then((result) => {
            if (!alive.current) return;
            const data = result.data || {};
            if (data.ok) {
              setDrafts(Array.isArray(data.drafts) ? data.drafts : []);
              setError('');
            } else {
              setError(data.message || '读取待审阅草稿失败（HTTP ' + result.status + '）');
            }
          })
          .catch(() => { if (alive.current) setError('读取待审阅草稿失败：本机接口没有响应'); })
          .finally(() => { if (alive.current) setLoading(false); });
      };

      react.useEffect(() => {
        alive.current = true;
        setLoading(true);
        loadDrafts(true);
        return () => { alive.current = false; };
      }, []);

      const review = (draft, decision) => {
        if (working) return;
        setWorking(decision + ':' + draft.path);
        setMessage('');
        setError('');
        fetchJson(API + '/procedures/' + decision, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: draft.path, revision: draft.revision }),
          cache: 'no-store',
        })
          .then((result) => {
            if (!alive.current) return;
            const data = result.data || {};
            if (data.ok) {
              setMessage(data.message || (decision === 'approve' ? '已批准。' : '已拒绝。'));
              if (Array.isArray(data.drafts)) setDrafts(data.drafts);
              loadDrafts(true);
            } else {
              setError(data.message || (decision === 'approve' ? '批准操作草稿失败' : '拒绝操作草稿失败') + '（HTTP ' + result.status + '）');
            }
          })
          .catch(() => { if (alive.current) setError('请求失败：本机接口没有响应'); })
          .finally(() => { if (alive.current) setWorking(''); });
      };

      const busy = loading || Boolean(working);

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        h(
          Card,
          null,
          h(CardTitle, null, '待审阅的操作草稿'),
          h('div', { style: hintStyle }, 'Agent 自学的新操作或修复版会先存成草稿，你批准后才放进操作目录；拒绝会恢复到旧版本（没有旧版就删除）。'),
          h(
            'div',
            { style: rowStyle },
            h('button', {
              type: 'button',
              style: buttonStyle,
              disabled: busy,
              onClick: () => loadDrafts(false),
            }, loading ? '刷新中…' : '刷新草稿')
          ),
          message ? h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-state-success, #3ba55d)' } }, message) : null,
          h(ErrorLine, { text: error }),
          drafts === null
            ? h('div', { style: hintStyle }, loading ? '正在读取待审阅草稿…' : '')
            : drafts.length === 0
              ? h('div', { style: hintStyle }, '没有待审阅的草稿')
              : drafts.map((draft) => {
                  const where = typeof draft.where === 'string' ? draft.where : '';
                  const description = typeof draft.description === 'string' ? draft.description : '';
                  const diff = Array.isArray(draft.diff) ? draft.diff : [];
                  return h(
                    'div',
                    {
                      key: draft.path,
                      style: {
                        border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28))',
                        borderRadius: '6px',
                        padding: '8px 10px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '4px',
                        minWidth: 0,
                      },
                    },
                    h('div', { style: { fontSize: '12px', fontWeight: 600, wordBreak: 'break-all' } }, String(draft.path || '')),
                    where || description
                      ? h('div', { style: { fontSize: '11px', lineHeight: '16px', opacity: 0.82 } }, [where, description].filter(Boolean).join(' · '))
                      : null,
                    draft.draftNote
                      ? h('div', { style: { fontSize: '11px', lineHeight: '16px' } }, '草稿原因：' + String(draft.draftNote))
                      : null,
                    diff.length
                      ? h(
                          'div',
                          { style: { fontSize: '11px', lineHeight: '16px', fontFamily: 'Consolas, Menlo, monospace', whiteSpace: 'pre-wrap', wordBreak: 'break-all', opacity: 0.85 } },
                          diff.map((line, index) => h('div', { key: index }, String(line)))
                        )
                      : null,
                    h(
                      'div',
                      { style: rowStyle },
                      h('button', {
                        type: 'button',
                        style: buttonStyle,
                        disabled: busy,
                        onClick: () => review(draft, 'approve'),
                      }, '批准'),
                      h('button', {
                        type: 'button',
                        style: buttonStyle,
                        disabled: busy,
                        onClick: () => review(draft, 'reject'),
                      }, '拒绝')
                    )
                  );
                })
        )
      );
    }

    // --- 插件状态检测与专用浏览器安装 ---------------------------------------

    const BROWSER_BRIDGE_RISKS = [
      '会读取你当前浏览器里已打开页面的文字与地址，可能包含个人信息与登录态内容',
      '只读：不点击、不输入、不执行脚本、不切换标签页，只绑定你选中的一个标签页',
      '需要你自己用调试端口启动浏览器，插件不会启动或修改你的浏览器 profile',
      '每次读取都记入审计，可随时在设置页切回专用浏览器',
    ];

    function PluginStatusPanel() {
      const [status, setStatus] = react.useState(null);
      const [loading, setLoading] = react.useState(false);
      const [working, setWorking] = react.useState('');
      const [message, setMessage] = react.useState('');
      const [output, setOutput] = react.useState('');
      const [quickResult, setQuickResult] = react.useState(null);
      const [error, setError] = react.useState('');
      const alive = react.useRef(true);
      const removeTimer = react.useRef(null);
      const [confirmRemove, setConfirmRemove] = react.useState(false);
      const [riskOpen, setRiskOpen] = react.useState(false);
      const [bridgeTabs, setBridgeTabs] = react.useState([]);
      const [bridgeSelected, setBridgeSelected] = react.useState('');
      const [portInput, setPortInput] = react.useState('');

      const browserSource = (status && status.browserSource) || { source: 'bundled', systemFallback: false, bridge: { port: 9222, tabId: '' }, bridgeConsent: null };
      const browserSourceValue = browserSource.source === 'system-bridge' ? 'system-bridge' : 'bundled';
      const bridge = browserSource.bridge || {};
      const portText = portInput !== '' ? portInput : String(bridge.port ? bridge.port : 9222);
      const selectedTabId = bridgeSelected || (typeof bridge.tabId === 'string' ? bridge.tabId : '');
      const conflicts = status && Array.isArray(status.conflicts) ? status.conflicts : [];

      const clearRemoveTimer = () => {
        if (removeTimer.current) {
          clearTimeout(removeTimer.current);
          removeTimer.current = null;
        }
      };

      const load = (verify) => {
        clearRemoveTimer();
        setConfirmRemove(false);
        setLoading(true);
        setError('');
        fetchJson(API + '/plugin-status' + (verify ? '?verify=1' : ''), { cache: 'no-store' })
          .then((result) => {
            if (!alive.current) return;
            const data = result.data;
            if (data && data.ok && data.value) setStatus(data.value);
            else setError((data && data.message) || '读取插件状态失败（HTTP ' + result.status + '）');
          })
          .catch(() => { if (alive.current) setError('读取插件状态失败：本机接口没有响应'); })
          .finally(() => { if (alive.current) setLoading(false); });
      };

      const runBrowser = (opts, label) => {
        if (working) return;
        clearRemoveTimer();
        setConfirmRemove(false);
        setWorking(label);
        setError('');
        setMessage('');
        setOutput('');
        fetchJson(API + '/browser/install', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(opts || {}),
          cache: 'no-store',
        })
          .then((result) => {
            if (!alive.current) return;
            const data = result.data || {};
            if (data.status) setStatus(data.status);
            if (typeof data.output === 'string' && data.output) setOutput(data.output);
            if (data.ok) {
              setMessage(data.message || '操作已完成。');
              if (opts && opts.remove) load(false);
            }
            else setError(data.message || '操作失败（HTTP ' + result.status + '）');
          })
          .catch(() => { if (alive.current) setError('请求失败：本机接口没有响应'); })
          .finally(() => { if (alive.current) setWorking(''); });
      };

      const removeBrowser = () => {
        if (working) return;
        if (!confirmRemove) {
          clearRemoveTimer();
          setConfirmRemove(true);
          removeTimer.current = setTimeout(() => {
            removeTimer.current = null;
            if (alive.current) setConfirmRemove(false);
          }, 3000);
          return;
        }
        clearRemoveTimer();
        setConfirmRemove(false);
        runBrowser({ remove: true }, 'remove');
      };

      const setAutoInstall = (enabled) => {
        if (working) return;
        setWorking('auto-install');
        setError('');
        setMessage('');
        fetchJson(API + '/browser/auto-install', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: Boolean(enabled) }),
          cache: 'no-store',
        })
          .then((result) => {
            if (!alive.current) return;
            const data = result.data || {};
            if (data.ok) {
              const next = typeof data.autoInstall === 'boolean' ? data.autoInstall : Boolean(enabled);
              setStatus((prev) => Object.assign({}, prev || {}, { autoInstall: next }));
              setMessage(next ? '已开启自动下载内置浏览器。' : '已关闭自动下载内置浏览器。');
            } else {
              setError(data.message || '设置自动下载失败（HTTP ' + result.status + '）');
            }
          })
          .catch(() => { if (alive.current) setError('请求失败：本机接口没有响应'); })
          .finally(() => { if (alive.current) setWorking(''); });
      };

      const runHeaded = (opts, label) => {
        if (working) return;
        setWorking(label);
        setError('');
        setMessage('');
        setOutput('');
        fetchJson(API + '/browser/headed/install', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(opts || {}),
          cache: 'no-store',
        })
          .then((result) => {
            if (!alive.current) return;
            const data = result.data || {};
            if (data.status) setStatus(data.status);
            if (typeof data.output === 'string' && data.output) setOutput(data.output);
            if (data.ok) setMessage(data.message || '操作已完成。');
            else setError(data.message || '操作失败（HTTP ' + result.status + '）');
          })
          .catch(() => { if (alive.current) setError('请求失败：本机接口没有响应'); })
          .finally(() => { if (alive.current) setWorking(''); });
      };

      const setHeadedMode = (headed) => {
        if (working) return;
        setWorking('headed-mode');
        setError('');
        setMessage('');
        fetchJson(API + '/browser/headed/mode', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ headed: Boolean(headed) }),
          cache: 'no-store',
        })
          .then((result) => {
            if (!alive.current) return;
            const data = result.data || {};
            if (data.status) setStatus(data.status);
            if (data.ok) setMessage(data.message || '已更新浏览器显示模式。');
            else setError(data.message || '切换失败（HTTP ' + result.status + '）');
          })
          .catch(() => { if (alive.current) setError('请求失败：本机接口没有响应'); })
          .finally(() => { if (alive.current) setWorking(''); });
      };

      const runQuickSelftest = () => {
        if (working) return;
        setWorking('selftest');
        setError('');
        setMessage('');
        fetchJson(API + '/quick-selftest', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
          cache: 'no-store',
        })
          .then((result) => {
            if (!alive.current) return;
            const data = result.data || {};
            if (data.summary) setQuickResult(data);
            if (data.ok) setMessage(data.message || '快速自检通过。');
            else setError(data.message || '快速自检失败（HTTP ' + result.status + '）');
          })
          .catch(() => { if (alive.current) setError('快速自检请求失败：本机接口没有响应'); })
          .finally(() => { if (alive.current) setWorking(''); });
      };

      const patchBrowserSource = (patch) => {
        setStatus((prev) => {
          if (!prev) return prev;
          const current = prev.browserSource || { source: 'bundled', systemFallback: false, bridge: { port: 9222, tabId: '' }, bridgeConsent: null };
          return Object.assign({}, prev, { browserSource: Object.assign({}, current, patch) });
        });
      };

      const patchBridgeTabId = (tabId) => {
        setStatus((prev) => {
          if (!prev) return prev;
          const current = prev.browserSource || { source: 'bundled', systemFallback: false, bridge: { port: 9222, tabId: '' }, bridgeConsent: null };
          const nextBridge = Object.assign({ port: 9222, tabId: '' }, current.bridge || {}, { tabId: tabId });
          return Object.assign({}, prev, { browserSource: Object.assign({}, current, { bridge: nextBridge }) });
        });
      };

      const setBrowserSource = (source, confirmRisk) => {
        if (working) return;
        setWorking('browser-source');
        setError('');
        setMessage('');
        const payload = confirmRisk ? { source: source, confirmRisk: true } : { source: source };
        fetchJson(API + '/browser/source', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          cache: 'no-store',
        })
          .then((result) => {
            if (!alive.current) return;
            const data = result.data || {};
            if (data.ok) {
              if (data.status) setStatus(data.status);
              patchBrowserSource({ source: source });
              setMessage(data.message || (source === 'system-bridge' ? '已切换到系统默认浏览器（只读桥接）。' : '已切回专用浏览器。'));
            } else {
              setError(data.message || '切换浏览器来源失败（HTTP ' + result.status + '）');
            }
          })
          .catch(() => { if (alive.current) setError('请求失败：本机接口没有响应'); })
          .finally(() => { if (alive.current) setWorking(''); });
      };

      const confirmSystemBridge = () => {
        setRiskOpen(false);
        setBrowserSource('system-bridge', true);
      };

      const setSystemFallback = (enabled) => {
        if (working) return;
        setWorking('system-fallback');
        setError('');
        setMessage('');
        const next = Boolean(enabled);
        fetchJson(API + '/browser/system-fallback', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: next }),
          cache: 'no-store',
        })
          .then((result) => {
            if (!alive.current) return;
            const data = result.data || {};
            if (data.ok) {
              if (data.status) setStatus(data.status);
              const value = typeof data.systemFallback === 'boolean' ? data.systemFallback : next;
              patchBrowserSource({ systemFallback: value });
              setMessage(data.message || (value ? '已开启「临时借用本机 Edge/Chrome（独立 profile）」。' : '已关闭「临时借用本机 Edge/Chrome」。'));
            } else {
              setError(data.message || '设置临时借用本机浏览器失败（HTTP ' + result.status + '）');
            }
          })
          .catch(() => { if (alive.current) setError('请求失败：本机接口没有响应'); })
          .finally(() => { if (alive.current) setWorking(''); });
      };

      const loadBridgeTabs = () => {
        if (working) return;
        const port = Number(portText);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          setError('端口应为 1 到 65535 的整数。');
          return;
        }
        setWorking('bridge-tabs');
        setError('');
        setMessage('');
        fetchJson(API + '/browser/bridge/tabs', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ port: port }),
          cache: 'no-store',
        })
          .then((result) => {
            if (!alive.current) return;
            const data = result.data || {};
            if (data.ok) {
              const tabs = Array.isArray(data.tabs) ? data.tabs : [];
              const selected = typeof data.selected === 'string' ? data.selected : '';
              setBridgeTabs(tabs);
              setBridgeSelected(selected);
              patchBridgeTabId(selected);
              setMessage(data.message || ('已检测到调试端口，共 ' + tabs.length + ' 个标签页。'));
            } else {
              setBridgeTabs([]);
              setError(data.message || '检测调试端口失败（HTTP ' + result.status + '）');
            }
          })
          .catch(() => { if (alive.current) setError('请求失败：本机接口没有响应'); })
          .finally(() => { if (alive.current) setWorking(''); });
      };

      const selectBridgeTab = (tabId) => {
        if (working || !tabId) return;
        setWorking('bridge-select');
        setError('');
        setMessage('');
        fetchJson(API + '/browser/bridge/select', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tabId: tabId }),
          cache: 'no-store',
        })
          .then((result) => {
            if (!alive.current) return;
            const data = result.data || {};
            if (data.ok) {
              const selected = typeof data.tabId === 'string' && data.tabId ? data.tabId : tabId;
              setBridgeSelected(selected);
              patchBridgeTabId(selected);
              setMessage(data.message || '已绑定标签页（只读）。');
            } else {
              setError(data.message || '绑定标签页失败（HTTP ' + result.status + '）');
            }
          })
          .catch(() => { if (alive.current) setError('请求失败：本机接口没有响应'); })
          .finally(() => { if (alive.current) setWorking(''); });
      };

      const disconnectBridge = () => {
        if (working) return;
        setWorking('bridge-disconnect');
        setError('');
        setMessage('');
        fetchJson(API + '/browser/bridge/disconnect', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
          cache: 'no-store',
        })
          .then((result) => {
            if (!alive.current) return;
            const data = result.data || {};
            if (data.ok) {
              setBridgeSelected('');
              patchBridgeTabId('');
              setMessage(data.message || '已断开只读桥接（保留端口设置）。');
            } else {
              setError(data.message || '断开只读桥接失败（HTTP ' + result.status + '）');
            }
          })
          .catch(() => { if (alive.current) setError('请求失败：本机接口没有响应'); })
          .finally(() => { if (alive.current) setWorking(''); });
      };

      const runHandoff = (action) => {
        const current = status && status.handoff ? status.handoff : null;
        if (!current || working) return;
        setWorking('handoff-' + action);
        setError('');
        setMessage('');
        fetchJson(API + '/handoff/' + action, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: current.id }),
          cache: 'no-store',
        })
          .then((result) => {
            if (!alive.current) return;
            const data = result.data || {};
            if (data.ok) {
              setMessage(data.message || (action === 'continue' ? '已继续；接下来会做只读校验。' : '已取消这次手动接管。'));
              load(false);
            } else {
              setError(data.message || '手动接管操作失败（HTTP ' + result.status + '）');
            }
          })
          .catch(() => { if (alive.current) setError('请求失败：本机接口没有响应'); })
          .finally(() => { if (alive.current) setWorking(''); });
      };

      const disableSelf = () => {
        if (working) return;
        setWorking('disable-self');
        setError('');
        setMessage('');
        fetchJson(API + '/conflicts/disable-self', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
          cache: 'no-store',
        })
          .then((result) => {
            if (!alive.current) return;
            const data = result.data || {};
            if (data.status) setStatus(data.status);
            if (data.ok) setMessage(data.message || '已停用本插件（桌面模式写为 off）。');
            else setError(data.message || '停用本插件失败（HTTP ' + result.status + '）');
          })
          .catch(() => { if (alive.current) setError('请求失败：本机接口没有响应'); })
          .finally(() => { if (alive.current) setWorking(''); });
      };

      react.useEffect(() => {
        alive.current = true;
        load(false);
        return () => {
          alive.current = false;
          clearRemoveTimer();
        };
      }, []);

      const browserInstall = status && status.browserInstall ? status.browserInstall : null;
      const installRunning = Boolean(browserInstall && browserInstall.state === 'running');

      react.useEffect(() => {
        if (!installRunning) return undefined;
        const timer = setInterval(() => { load(false); }, 2000);
        return () => clearInterval(timer);
      }, [installRunning]);

      const handoff = status && status.handoff ? status.handoff : null;
      const handoffActive = Boolean(handoff);

      react.useEffect(() => {
        if (!handoffActive) return undefined;
        const timer = setInterval(() => { load(false); }, 2000);
        return () => clearInterval(timer);
      }, [handoffActive]);

      const checks = status && Array.isArray(status.checks) ? status.checks : [];
      const browser = status && status.browser ? status.browser : null;
      const headedBrowser = status && status.headedBrowser ? status.headedBrowser : null;
      const headedEnabled = Boolean(status && status.headedEnabled);
      const lastSelftest = (quickResult && quickResult.summary) || (status && status.lastSelftest) || null;
      const busy = loading || Boolean(working);
      const installDone = Boolean(browserInstall && browserInstall.state === 'done');
      const installFailed = Boolean(browserInstall && browserInstall.state === 'failed');
      const installLastLine = installRunning && browserInstall.output
        ? (String(browserInstall.output).split(/\r?\n/).filter((line) => line.trim()).pop() || '').slice(0, 200)
        : '';
      const installHint = installRunning
        ? (browserInstall.kind === 'auto' ? '正在自动下载内置浏览器…' : '正在处理内置浏览器…')
        : '';
      const shownMessage = message || (installDone ? String(browserInstall.message || '') : '');
      const shownError = error || (installFailed ? String(browserInstall.message || '') : '');
      const shownOutput = installFailed ? (String(browserInstall.output || '') || output) : '';

      const handoffBanner = handoff
        ? h(
            'div',
            {
              role: 'status',
              style: Object.assign({}, cardStyle, {
                borderColor: 'var(--dsw-alias-state-warning, #e0a33b)',
                background: 'var(--dsw-alias-bg-layer-2, rgba(224,163,59,.12))',
              }),
            },
            h('div', { style: { fontSize: '13px', fontWeight: 700 } }, '等待你手动操作'),
            h('div', { style: { fontSize: '12px', lineHeight: 1.5, wordBreak: 'break-word' } }, String(handoff.prompt || '')),
            h('div', { style: hintStyle }, '剩余 ' + Number(handoff.remainingSeconds || 0) + ' 秒'),
            h(
              'div',
              { style: rowStyle },
              h('button', {
                type: 'button',
                style: buttonStyle,
                disabled: busy,
                onClick: () => runHandoff('continue'),
              }, '继续'),
              h('button', {
                type: 'button',
                style: buttonStyle,
                disabled: busy,
                onClick: () => runHandoff('cancel'),
              }, '取消')
            )
          )
        : null;

      const radioActiveStyle = {
        background: 'var(--dsw-alias-brand-primary, #5b8def)',
        // 选中态文字取页面底色（浅色主题白字、深色主题深字），与其它选中按钮一致。
        color: 'var(--dsw-alias-bg-base, #ffffff)',
        borderColor: 'var(--dsw-alias-brand-primary, #5b8def)',
      };
      const dangerButtonStyle = {
        background: 'var(--dsw-alias-state-error-primary, #e5484d)',
        color: '#ffffff',
        borderColor: 'var(--dsw-alias-state-error-primary, #e5484d)',
      };

      const browserSourceCard = h(
        Card,
        null,
        h(CardTitle, null, '浏览器来源'),
        h('div', { style: hintStyle }, '默认使用内置 Chromium（专用浏览器）。也可以只读桥接你自己的 Edge/Chrome 已打开页面：需要你自己用调试端口启动浏览器，插件不会启动或修改你的浏览器 profile。'),
        h(
          'div',
          { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          h('button', {
            type: 'button',
            role: 'radio',
            'aria-checked': browserSourceValue === 'bundled' ? 'true' : 'false',
            style: Object.assign({}, buttonStyle, browserSourceValue === 'bundled' ? radioActiveStyle : {}),
            disabled: busy,
            onClick: () => setBrowserSource('bundled'),
          }, '专用浏览器（内置 Chromium）'),
          h('button', {
            type: 'button',
            role: 'radio',
            'aria-checked': browserSourceValue === 'system-bridge' ? 'true' : 'false',
            style: Object.assign({}, buttonStyle, browserSourceValue === 'system-bridge' ? radioActiveStyle : {}),
            disabled: busy,
            onClick: () => {
              if (working) return;
              if (browserSourceValue !== 'system-bridge') setRiskOpen(true);
            },
          }, '系统默认浏览器（只读桥接）')
        ),
        h(
          'label',
          { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' } },
          h('input', {
            type: 'checkbox',
            checked: Boolean(browserSource.systemFallback),
            disabled: busy,
            onChange: (event) => setSystemFallback(Boolean(event.target.checked)),
          }),
          '临时借用本机 Edge/Chrome（独立 profile）'
        ),
        h('div', { style: hintStyle }, '仅在内置浏览器未安装时临时使用本机 Edge/Chrome（独立 profile，不读取你日常浏览器的数据）'),
        browserSourceValue === 'system-bridge'
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
              h(
                'div',
                { style: rowStyle },
                h('span', { style: labelStyle }, '调试端口'),
                h('input', {
                  type: 'number',
                  min: 1,
                  max: 65535,
                  value: portText,
                  disabled: busy,
                  style: Object.assign({}, boxStyle, { width: '84px' }),
                  onChange: (event) => setPortInput(String(event.target.value)),
                }),
                h('button', {
                  type: 'button',
                  style: buttonStyle,
                  disabled: busy,
                  onClick: loadBridgeTabs,
                }, working === 'bridge-tabs' ? '检测中…' : '检测端口 / 刷新标签页'),
                h('button', {
                  type: 'button',
                  style: buttonStyle,
                  disabled: busy,
                  onClick: disconnectBridge,
                }, working === 'bridge-disconnect' ? '断开中…' : '断开')
              ),
              bridgeTabs.length
                ? h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                    bridgeTabs.map((tab) => {
                      const selected = tab.id === selectedTabId;
                      return h(
                        'button',
                        {
                          key: tab.id,
                          type: 'button',
                          'aria-pressed': selected ? 'true' : 'false',
                          disabled: Boolean(working),
                          style: Object.assign({}, buttonStyle, {
                            textAlign: 'left',
                            display: 'flex',
                            flexDirection: 'column',
                            alignItems: 'stretch',
                            gap: '2px',
                            padding: '4px 8px',
                            borderColor: selected ? 'var(--dsw-alias-brand-primary, #5b8def)' : undefined,
                            background: selected ? 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,.12))' : 'transparent',
                            fontWeight: selected ? 600 : 400,
                          }),
                          onClick: () => selectBridgeTab(tab.id),
                        },
                        h('span', { style: { fontSize: '12px', wordBreak: 'break-all' } }, (selected ? '✓ ' : '') + (tab.title || tab.url || tab.id)),
                        h('span', { style: { fontSize: '10px', opacity: 0.65, wordBreak: 'break-all' } }, tab.url || '')
                      );
                    })
                  )
                : h('div', { style: hintStyle }, '还没有检测到可绑定的标签页。先点「检测端口 / 刷新标签页」。')
            )
          : null
      );

      const conflictsCard = h(
        Card,
        null,
        h(CardTitle, null, conflicts.length ? '检测到其他电脑操控插件' : '冲突检测'),
        conflicts.length
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                conflicts.map((item) => h(
                  'div',
                  { key: String(item.name || ''), style: { fontSize: '12px', wordBreak: 'break-all' } },
                  '· ' + String(item.name || '') + (item.source ? '（' + String(item.source) + '）' : '')
                ))
              ),
              h('div', { style: hintStyle }, '同一会话装多套电脑操控工具会让模型分不清该用哪一套'),
              h(
                'div',
                { style: rowStyle },
                h('button', {
                  type: 'button',
                  style: buttonStyle,
                  disabled: busy,
                  onClick: disableSelf,
                }, working === 'disable-self' ? '停用中…' : '停用本插件')
              ),
              h('div', { style: hintStyle }, '其他插件请在 DSH 插件页停用后重启 DSH。')
            )
          : h('div', { style: hintStyle }, '没有检测到其他电脑操控插件。')
      );

      const riskModal = riskOpen
        ? h(
            'div',
            {
              role: 'dialog',
              'aria-modal': 'true',
              style: {
                position: 'fixed',
                inset: 0,
                background: 'rgba(0,0,0,.5)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                zIndex: 2147483000,
              },
            },
            h(
              'div',
              {
                style: {
                  width: 'min(460px, 92vw)',
                  maxHeight: '86vh',
                  overflow: 'auto',
                  borderRadius: '12px',
                  border: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.28))',
                  background: 'var(--dsw-alias-bg-layer-2, #2c2c2e)',
                  color: 'var(--dsw-alias-label-primary, #f9fafb)',
                  padding: '16px 18px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                  boxShadow: '0 12px 40px rgba(0,0,0,.45)',
                },
              },
              h('div', { style: { fontSize: '14px', fontWeight: 700 } }, '允许读取你的日常浏览器？'),
              h(
                'ul',
                { style: { margin: 0, paddingLeft: '18px', display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12px', lineHeight: 1.5 } },
                BROWSER_BRIDGE_RISKS.map((line, index) => h('li', { key: index }, line))
              ),
              h(
                'div',
                { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end' } },
                h('button', { type: 'button', style: buttonStyle, onClick: () => setRiskOpen(false) }, '取消'),
                h('button', { type: 'button', style: Object.assign({}, buttonStyle, dangerButtonStyle), onClick: confirmSystemBridge }, '我已知悉并继续')
              )
            )
          )
        : null;

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
        handoffBanner,
        h(
          Card,
          null,
          h(CardTitle, null, '插件状态检测'),
          h('div', { style: hintStyle }, '检查 Node 运行时、构建产物、原生加速 DLL、专用浏览器与桌面模式状态。专用浏览器按钮会拉取并校验固定版本的预编译 Chromium headless shell（不是从 C++ 源码编译）。'),
          h(
            'div',
            { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
            h('button', { type: 'button', style: buttonStyle, disabled: busy, onClick: () => load(false) }, loading ? '检测中…' : '刷新检测'),
            h('button', { type: 'button', style: buttonStyle, disabled: busy || installRunning, onClick: () => runBrowser({ verifyOnly: true }, 'verify') }, working === 'verify' ? '校验中…' : '校验浏览器哈希'),
            h('button', { type: 'button', style: buttonStyle, disabled: busy, onClick: runQuickSelftest }, working === 'selftest' ? '自检中…' : '运行快速自检'),
            h('button', {
              type: 'button',
              style: Object.assign({}, buttonStyle, {
                background: 'var(--dsw-alias-brand-primary, #5b8def)',
                color: onBrandText,
                borderColor: 'var(--dsw-alias-brand-primary, #5b8def)',
              }),
              disabled: busy || installRunning || (status && status.canInstallBrowser === false),
              onClick: () => runBrowser({ force: false }, 'install'),
            }, working === 'install' ? '安装中…' : (browser && browser.ready ? '检查/修复专用浏览器' : '下载并安装专用浏览器')),
            browser && browser.ready
              ? h('button', {
                  type: 'button',
                  style: buttonStyle,
                  disabled: busy || installRunning,
                  onClick: removeBrowser,
                }, working === 'remove' ? '卸载中…' : (confirmRemove ? '确认卸载内置浏览器？' : '卸载内置浏览器'))
              : null
          ),
          h(
            'label',
            { style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' } },
            h('input', {
              type: 'checkbox',
              checked: status ? status.autoInstall !== false : true,
              onChange: (event) => setAutoInstall(Boolean(event.target.checked)),
            }),
            '安装插件后自动下载内置浏览器'
          ),
          confirmRemove && !working
            ? h('div', { style: hintStyle }, '会删除已下载的内置浏览器，重新安装需再次下载。')
            : null,
          installRunning ? h('div', { style: hintStyle, role: 'status' }, installHint) : null,
          installRunning && installLastLine
            ? h('div', { style: { fontSize: '11px', lineHeight: '16px', opacity: 0.75, wordBreak: 'break-all' } }, installLastLine)
            : null,
          shownMessage ? h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-state-success, #3ba55d)' } }, shownMessage) : null,
          shownError ? h(ErrorLine, { text: shownError }) : null,
          shownOutput
            ? h('pre', { style: { fontSize: '11px', lineHeight: '16px', margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-all', maxHeight: '160px', overflow: 'auto', opacity: 0.8 } }, shownOutput)
            : null
        ),
        h(
          Card,
          null,
          h(CardTitle, null, '专用浏览器图形界面（可视化观看）'),
          h('div', { style: hintStyle }, '内置无头 Chromium 默认无窗口。按需安装固定版本 Chrome for Testing（159.0.8154.112）到用户数据目录（~/.evolution-computer-use/chromium-headed/，升级插件不会丢失），开启后可实时看到 Agent 操作的浏览器窗口；切换时保留同一份 profile 与登录态，下次网页操作生效。'),
          h(
            'div',
            { style: { fontSize: '12px', opacity: 0.85 } },
            (headedBrowser && headedBrowser.installed ? '✓ ' + headedBrowser.detail : '未安装图形界面浏览器')
              + ' · 当前模式：' + (headedEnabled ? '有头（显示窗口）' : '无头（静默）')
          ),
          h(
            'div',
            { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
            h('button', {
              type: 'button',
              style: Object.assign({}, buttonStyle, {
                background: headedBrowser && headedBrowser.installed ? undefined : 'var(--dsw-alias-brand-primary, #5b8def)',
                color: headedBrowser && headedBrowser.installed ? undefined : onBrandText,
                borderColor: headedBrowser && headedBrowser.installed ? undefined : 'var(--dsw-alias-brand-primary, #5b8def)',
              }),
              disabled: busy || (status && status.canInstallHeaded === false),
              onClick: () => runHeaded({ force: false }, 'headed-install'),
            }, working === 'headed-install' ? '安装中…' : (headedBrowser && headedBrowser.installed ? '校验/修复图形界面' : '安装图形界面浏览器')),
            h('button', {
              type: 'button',
              style: buttonStyle,
              disabled: busy || !(headedBrowser && headedBrowser.installed),
              onClick: () => setHeadedMode(!headedEnabled),
            }, working === 'headed-mode' ? '切换中…' : (headedEnabled ? '切回无头模式' : '显示浏览器窗口（有头模式）')),
            headedBrowser && headedBrowser.installed
              ? h('button', {
                  type: 'button',
                  style: buttonStyle,
                  disabled: busy,
                  onClick: () => runHeaded({ remove: true }, 'headed-remove'),
                }, working === 'headed-remove' ? '移除中…' : '移除图形界面')
              : null
          )
        ),
        browserSourceCard,
        conflictsCard,
        lastSelftest
          ? h(
              Card,
              null,
              h(CardTitle, null, '最近一次自测'),
              h('div', { style: { fontSize: '12px', lineHeight: 1.5 } },
                (lastSelftest.ok ? '✓ 通过' : '✗ 有失败项')
                + ' · ' + lastSelftest.passed + ' 通过 / ' + lastSelftest.failed + ' 失败 / ' + lastSelftest.skipped + ' 跳过'
                + (lastSelftest.warnings ? ' · ' + lastSelftest.warnings + ' 条警告' : '')
                + (lastSelftest.source ? '（' + lastSelftest.source + '）' : '')
              ),
              lastSelftest.failedNames && lastSelftest.failedNames.length
                ? h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-state-danger, #e06c75)' } }, '失败项：' + lastSelftest.failedNames.join('、'))
                : null,
              lastSelftest.finishedAt ? h('div', { style: { fontSize: '10px', opacity: 0.55 } }, '完成时间：' + lastSelftest.finishedAt) : null
            )
          : null,
        h(
          Card,
          null,
          h(CardTitle, null, '检查明细'),
          checks.length
            ? checks.map((item) => {
                const icon = item.status === 'ok' ? '✓' : item.status === 'warn' ? '!' : '✗';
                const color = item.status === 'ok' ? 'var(--dsw-alias-state-success, #3ba55d)' : item.status === 'warn' ? 'var(--dsw-alias-state-warning, #e0a33b)' : 'var(--dsw-alias-state-danger, #e06c75)';
                return h(
                  'div',
                  { key: item.id, style: { display: 'flex', gap: '8px', alignItems: 'flex-start', fontSize: '12px', lineHeight: 1.4 } },
                  h('span', { style: { color, fontWeight: 700, width: '14px', textAlign: 'center', flex: '0 0 auto' } }, icon),
                  h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
                    h('span', { style: { fontWeight: 600 } }, item.label),
                    h('span', { style: { fontSize: '11px', opacity: 0.78, wordBreak: 'break-word' } }, item.detail || '')
                  )
                );
              })
            : h('div', { style: hintStyle }, loading ? '正在检测…' : '暂无检测结果。'),
          status && status.checkedAt ? h('div', { style: { fontSize: '10px', opacity: 0.55 } }, '检测时间：' + status.checkedAt) : null
        ),
        output
          ? h(
              Card,
              null,
              h(CardTitle, null, '执行输出'),
              h('pre', {
                style: {
                  margin: 0,
                  padding: '8px',
                  borderRadius: '6px',
                  background: 'var(--dsw-alias-bg-module-platform, rgba(0,0,0,.18))',
                  fontSize: '11px',
                  lineHeight: 1.4,
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-all',
                  maxHeight: '220px',
                  overflow: 'auto',
                },
              }, output)
            )
          : null,
        riskModal
      );
    }

    const inject = ['slots'];

    function apply(ctx) {
      const register = (name, key, order) => {
        try {
          ctx.slots.inject(name, () =>
            ctx.slots.register({ name, key, order }, (slotProps) => h(DesktopModeControl, { view: slotProps && slotProps.view }))
          );
        } catch (error) {
          console.error('[evolution-desktop-mode] 注册插槽失败：', name, error);
        }
      };
      // 已安装插件列表：这一行右侧的配置控件（key 规则：<包名>#<patch 里的 entry id>）
      register('plugins.row.config', 'evolution-computer-use-win#evolution-desktop-mode', 10);
      // 插件详情页的配置区（key = 包名）
      register('plugins.bundle.config', 'evolution-computer-use-win', 10);
      // 常驻监听「需要前台操作」提示音 cue：页面加载即开始，切页/关设置不停。
      const startWatcher = () => {
        try {
          if (ctx && typeof ctx.effect === 'function') ctx.effect(() => startForegroundSoundWatcher());
          else startForegroundSoundWatcher();
        } catch (error) {
          console.error('[evolution-desktop-mode] 提示音监听启动失败：', error);
        }
      };
      startWatcher();
    }

    exports.name = 'evolution-desktop-mode';
    exports.apply = apply;
    exports.inject = inject;
    exports.DesktopModeControl = DesktopModeControl;
    exports.AppearanceSettings = AppearanceSettings;
    exports.PerAppPanel = PerAppPanel;
    exports.ForegroundSoundPanel = ForegroundSoundPanel;
    exports.PluginStatusPanel = PluginStatusPanel;
    exports.ProcedureReviewPanel = ProcedureReviewPanel;
    exports.ThinkingEffortPanel = ThinkingEffortPanel;
    exports.SelectField = SelectField;
    // 兼容旧导出名：以前只有浮窗设置，现在并入了完整外观设置。
    exports.OverlaySettings = AppearanceSettings;
    return module.exports;
  },
});
