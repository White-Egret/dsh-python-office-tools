// dsh-python-office-tools —— Client 插件（Web UI）
//
// 挂载点（两处，用户 2026-11-19 拍板「摆到 Settings 里，别让用户往下滚」）：
//   ① **设置页首层页面**（`settings.section` 插槽）—— 主入口。用户在
//      Settings 里点「Python 办公工具」这一页就能看到全部卡片，不用翻插件详情页。
//      参照 dsh-Wallpaper 的做法（它也用 `settings.section`）：注册一个
//      `id` / `order` / `label` 的条目，宿主负责导航与外壳，插件只画自己的内容。
//   ② **插件详情页**（`plugins.bundle.config` 插槽）—— 保留。插件页上的卡片
//      是「这个插件是什么」的一部分，删掉会让插件详情页空掉；只放一行摘要
//      指向设置页，不重复整个面板。
//
// ⚠ 宿主插槽契约（读 dsh-client-ui-settings 的 contract/slots.d.ts 确认）：
//   · `settings.section` 是 **list** 型插槽，options 必带 `id`（页面键，驱动
//     导航过滤）、`order`（导航位置）、`label`（显示文本）。宿主渲染时只把
//     `{ close }` 一个 prop 传给 section 组件 —— 其余数据由插件自己的
//     inject face / 路由提供。
//   · `order` 惯例：account=-10、general=0、models=10、plugins=15、agent-presets=20。
//     本插件用 **order: 40**（排在所有内置页之后，避免挤掉内置页；dsh-Wallpaper 用 500）。
//
// 数据来源是宿主的 same-origin 路由（index.js 注册）：
//   GET  /dsh-python-office-tools/status
//   POST /dsh-python-office-tools/extras/install | /extras/uninstall
//   GET  /dsh-python-office-tools/extras/job
//   POST /dsh-python-office-tools/deepseek/toggle  （付费引擎开关，写设置+重启桥接）
//   POST /dsh-python-office-tools/python-dir       （「Python 安装位置」保存）
//   POST /dsh-python-office-tools/python-install   （「安装 Python」按钮）
//
// 模块格式：window.__ModuleLoader__.load（与 decoration 模板一致）；
// React 来自浏览器模块表，零第三方依赖。

window.__ModuleLoader__.load({
  id: 'dsh-python-office-tools',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const BASE = '/dsh-python-office-tools'

    /**
     * 双语字典（zh / en）。
     *
     * 为什么内联而不是 `require('./locale/zh.json')`：宿主模块系统的 require 只解析
     * 「平台 seed / 已物化模块 / 已注册工厂」三类，**不能直接 require JSON**
     * （读 dsh-client-modules/lib/client.js::makeRequire 确认）。官方插件之所以能
     * import JSON，是因为它们的 client.js 是 tsdown 编译产物，JSON 已被内联成对象。
     * 手写工厂只能自己内联 —— 所以这里的字典与 locale/*.json 保持同一份内容
     * （locale/*.json 是给包管理器/目录页用的 meta 文案，不是运行时文案源）。
     *
     * 占位符 `{name}` 由本文件的 `fmt()` 替换（宿主 LocaleRuntime 的模板语法一致）。
     */
    const NS = 'pythonOfficeTools'
    const DICT = {
      zh: {
        'nav.label': 'Python 办公工具',
        'page.pythonEnv': 'Python 环境',
        'page.refresh': '刷新',
        'page.refreshTitle': '重新探测环境状态',
        'page.interpreter': '解释器',
        'page.notReady': '未就绪（首次 provisioning 进行中或失败，见下）',
        'page.autoInstalling': '自动安装进行中…',
        'page.detectionResult': '探测结果：{msg}',
        'page.detectionPreview': '探测预览：{program}（Python {version}）',
        'page.installHint': '说明：填好「安装位置」（留空 = 官方默认）后点下面的「安装 Python」按钮 —— 官方安装包自动下载、SHA-256 校验、静默 per-user 安装（不弹 UAC），全程进度见「任务」卡。安装包会存进缓存，下次直接复用（不会重新下载）。注意：3.15 起官方 full installer 已弃用，实测可能忽略自定义目录（返回成功却装到默认位置）—— 本插件装完会核对落点，不符就中止并报告实际位置，不会静默接受。',
        'page.installDir': '安装位置',
        'page.installDirPlaceholder': '留空 = Python 官方默认（per-user，如 %LOCALAPPDATA%\\Programs\\Python）',
        'page.saveDir': '保存位置',
        'page.saving': '保存中…',
        'page.browse': '浏览…',
        'page.browsing': '打开选择器…',
        'page.installPython': '安装 Python（官方，静默）',
        'page.installing': '进行中…（看下方任务卡）',
        'page.seeTaskCard': '下载 → 校验 → 安装 → 依赖，逐行进度见「任务」卡',
        'page.venv': '独立 venv',
        'page.created': '已创建',
        'page.notCreated': '未创建',
        'page.basicDeps': '基本依赖',
        'page.pendingProbe': '待探测',
        'page.depsOk': '齐全（12 个工具可用）',
        'page.depsMissing': '缺失：{list}',
        'page.bridgeProc': '桥接进程',
        'page.running': '运行中（已注册 {n} 个工具）',
        'page.provisioning': 'provisioning 进行中…',
        'page.notRunning': '未运行',
        'page.bridgeLastError': '最近一次启动失败：{msg}',
        'page.installerCache': '安装包缓存',
        'page.cacheHit': '已有 {n} 个安装包（{size} MB）—— 下次装 Python 直接复用，不再下载',
        'page.cacheEmpty': '暂无缓存（首次安装会下载官方安装包，校验通过后存到这里）',
        'page.cacheFiles': '缓存文件：{list}',
        'page.provisioningNote': '首次自动 provisioning 进行中：探测 Python（没有则自动安装官方 Python，静默 per-user）→ 建 venv → 从真实 PyPI 装依赖，完成后工具自动可用。',
        'page.probeFailed': '探测失败：{msg}',
        'page.extras': '数据分析扩展包',
        'page.extrasDesc': 'pandas / python-dateutil / tzdata —— 可选；装进同一个独立 venv，不影响系统 Python。装上后 execute_python_sandbox 即可用 pandas 等做数据分析。注意 numpy 不在这里：它随 markitdown 的依赖链（magika → onnxruntime）本来就在，删掉会让 markitdown 直接崩，所以「卸载扩展包」只卸上面三项、保留 numpy。',
        'page.extrasState': '当前状态',
        'page.extrasPending': '待探测（环境未就绪）',
        'page.extrasInstalled': '已安装',
        'page.extrasMissing': '未安装',
        'page.extrasMissingList': '（缺：{list}）',
        'page.installExtras': '安装扩展包',
        'page.uninstallExtras': '卸载扩展包',
        'page.installingExtras': '安装中…',
        'page.uninstallingExtras': '卸载中…',
        'page.extrasNeedEnv': '提示：基本环境就绪后才能安装扩展包（两者共用同一个 venv）。',
        'page.deepseek': 'DeepSeek OCR（付费第四引擎）',
        'page.deepseekDesc': '官方 OCR 服务，1.5 元/千页、按成功页数计费。开启后现代件（表格 / 竖排 / 词典 / 现代扫描）优先走它（质量与视觉持平、便宜约 3 倍）；早期印本与多音标希腊文会自动升级 Agent 视觉逐字转写；失败或无 key 自动回落免费 OXR。关闭（默认）时行为与无此引擎完全一致，零花费。',
        'page.deepseekState': '当前状态',
        'page.deepseekOn': '已启用 —— convert_file_to_markdown 的现代件会调用 DeepSeek OCR 并产生计费',
        'page.deepseekOff': '未启用（默认，零花费）',
        'page.apiKey': 'API Key',
        'page.keyDetected': '已检测到（{source}）',
        'page.keyMissing': '未检测到 —— 开启后每次调用会自动回落 OXR（不报错、不计费）。',
        'page.keyOrder': 'key 读取顺序：系统环境变量 DSH_DEEPSEEK_API_KEY → 凭据文件 {path} 的 DEEPSEEK_API_KEY 字段。本页面不存储 key。',
        'page.enableDeepseek': '启用 DeepSeek OCR（会产生费用）',
        'page.disableDeepseek': '关闭 DeepSeek OCR',
        'page.switching': '切换中…',
        'page.uninstall': '如何卸载',
        'page.uninstallHow': '彻底卸载本插件：直接点插件详情页右上角的红色「卸载」按钮。宿主移除插件时会**自动**清掉独立 venv（办公包与扩展包随之全清）和桥接代码目录 —— 不需要先点别的按钮，也不会留下指向已删环境的残留。',
        'page.uninstallAuto': '卸载后留下的唯一东西是 Python 解释器本体（按纪律不动，要移除请走 Windows 设置 → 应用）和 npm 缓存目录里的安装包（重装时秒下，不需要时可手动删）。',
        'page.uninstallKeepPython': 'Python 解释器本体不会被卸载。 想移除解释器本体，请使用系统包管理程序（Windows「设置 → 配置的应用程序」或安装时的卸载器）。',
        'page.uninstallLeftover': '若卸载后不再重装，残留仅两个插件自管目录（磁盘占用而已）：{dirs}，可手动删除。',
        'page.task': '任务',
        'page.taskState': '状态',
        'page.taskRunning': '进行中…',
        'page.taskDone': '完成',
        'page.taskFailed': '失败（exit {code}）',
        'page.taskInstall': '安装扩展包',
        'page.taskUninstall': '卸载扩展包',
        'page.taskPython': '安装 Python 与基本环境',
        'page.taskNoOutput': '（暂无输出）',
        'page.footer': 'pip 索引：{pypi}（真实 PyPI，不走代理） · OXR 端点：{oxr}（云端转换时才上传文件到 SoMark 免费服务）',
        'page.pluginPageHint': '完整的安装、扩展包、DeepSeek OCR 开关等设置在设置页的「Python 办公工具」里 —— 不用翻插件详情页，往下滚。',
        'page.summary': 'Python 办公桥接：12 工具 / venv 自举 / 扩展包按需安装',
        'page.interpBroken': '（文件在，但探针失败 —— 可能是上次卸载的残留空壳，见下方错误）',
        'page.probeShort': '探针失败（详情见下方红字）',
        'page.statusFailed': '状态获取失败：{msg}（宿主路由不可达？）',
        'page.loading': '加载中…',
        'page.jobStartFailed': '任务启动失败',
      },
      en: {
        'nav.label': 'Python Office Tools',
        'page.pythonEnv': 'Python environment',
        'page.refresh': 'Refresh',
        'page.refreshTitle': 'Re-probe the environment state',
        'page.interpreter': 'Interpreter',
        'page.notReady': 'Not ready (first provisioning is running or failed — see below)',
        'page.autoInstalling': 'automatic install running…',
        'page.detectionResult': 'Detection result: {msg}',
        'page.detectionPreview': 'Detection preview: {program} (Python {version})',
        'page.installHint': 'Fill in the "Install location" (empty = official default), then click "Install Python" below — the official installer is downloaded, verified by SHA-256 and installed silently per-user (no UAC prompt); every step scrolls in the "Task" card. The installer is kept in the cache and reused next time (no re-download). Note: since 3.15 the official full installer is deprecated and may ignore a custom directory (it can return success yet install to the default place) — this plugin verifies the landing directory after install and aborts with the actual location instead of silently accepting it.',
        'page.installDir': 'Install location',
        'page.installDirPlaceholder': 'Empty = official Python default (per-user, e.g. %LOCALAPPDATA%\\Programs\\Python)',
        'page.saveDir': 'Save location',
        'page.saving': 'Saving…',
        'page.browse': 'Browse…',
        'page.browsing': 'Opening…',
        'page.installPython': 'Install Python (official, silent)',
        'page.installing': 'Working… (watch the task card below)',
        'page.seeTaskCard': 'Download → verify → install → dependencies, step by step in the "Task" card',
        'page.venv': 'Isolated venv',
        'page.created': 'created',
        'page.notCreated': 'not created',
        'page.basicDeps': 'Basic dependencies',
        'page.pendingProbe': 'pending probe',
        'page.depsOk': 'complete (12 tools available)',
        'page.depsMissing': 'missing: {list}',
        'page.bridgeProc': 'Bridge process',
        'page.running': 'running ({n} tools registered)',
        'page.provisioning': 'provisioning…',
        'page.notRunning': 'not running',
        'page.bridgeLastError': 'last start failed: {msg}',
        'page.installerCache': 'Installer cache',
        'page.cacheHit': '{n} installer(s) cached ({size} MB) — the next Python install reuses them, no download',
        'page.cacheEmpty': 'Nothing cached yet (the first install downloads the official installer and stores it here after verification)',
        'page.cacheFiles': 'Cached files: {list}',
        'page.provisioningNote': 'First automatic provisioning in progress: detect Python (install the official one if missing, silent per-user) → create the venv → install dependencies from the real PyPI; the tools become available automatically.',
        'page.probeFailed': 'Probe failed: {msg}',
        'page.extras': 'Data-analysis extras',
        'page.extrasDesc': 'pandas / python-dateutil / tzdata — optional; they go into the same isolated venv and never touch the system Python. Once installed, execute_python_sandbox can use pandas and friends. Note numpy is not listed here: it is already present as a dependency of markitdown (magika → onnxruntime), and removing it crashes markitdown outright — so "uninstall extras" removes only the three above and leaves numpy in place.',
        'page.extrasState': 'Current state',
        'page.extrasPending': 'pending probe (environment not ready)',
        'page.extrasInstalled': 'installed',
        'page.extrasMissing': 'not installed',
        'page.extrasMissingList': '(missing: {list})',
        'page.installExtras': 'Install extras',
        'page.uninstallExtras': 'Uninstall extras',
        'page.installingExtras': 'Installing…',
        'page.uninstallingExtras': 'Uninstalling…',
        'page.extrasNeedEnv': 'Hint: the extras need a ready basic environment (they share the same venv).',
        'page.deepseek': 'DeepSeek OCR (paid fourth engine)',
        'page.deepseekDesc': 'The official OCR service, ¥1.5 per 1,000 pages, billed by successfully recognized pages. When on, modern documents (tables / vertical text / dictionaries / modern scans) prefer it (quality on par with agent vision, roughly 3× cheaper); early printed books and multi-diacritic Greek escalate to agent vision with a verbatim transcription; failures or a missing key fall back to the free OXR. When off (the default) behaviour is exactly as if the engine did not exist — zero cost.',
        'page.deepseekState': 'Current state',
        'page.deepseekOn': 'enabled — convert_file_to_markdown calls DeepSeek OCR for modern documents and bills you',
        'page.deepseekOff': 'not enabled (default, zero cost)',
        'page.apiKey': 'API key',
        'page.keyDetected': 'detected ({source})',
        'page.keyMissing': 'not detected — when enabled, every call falls back to OXR (no error, no charge).',
        'page.keyOrder': 'Key lookup order: the DSH_DEEPSEEK_API_KEY environment variable, then the DEEPSEEK_API_KEY field of the credentials file {path}. This page never stores the key.',
        'page.enableDeepseek': 'Enable DeepSeek OCR (bills you)',
        'page.disableDeepseek': 'Disable DeepSeek OCR',
        'page.switching': 'Switching…',
        'page.uninstall': 'How to uninstall',
        'page.uninstallHow': 'To remove this plugin entirely: click the red "Uninstall" button at the top-right of the plugin page. Removing the plugin **automatically** deletes the isolated venv (office and extras packages go with it) and the bridge code directory — no extra button to press first, and nothing is left pointing at a deleted environment.',
        'page.uninstallAuto': 'The only things left behind are the Python interpreter itself (deliberately untouched — remove it via Windows Settings → Apps) and the installers in the npm cache (they make a reinstall instant; delete them by hand if you prefer).',
        'page.uninstallKeepPython': 'The Python interpreter itself is never uninstalled. To remove the interpreter, use your system\'s package management (Windows "Settings → Installed apps", or Python\'s own uninstaller).',
        'page.uninstallLeftover': 'If you never reinstall, only two plugin-managed directories remain (disk space only): {dirs} — safe to delete manually.',
        'page.task': 'Task',
        'page.taskState': 'State',
        'page.taskRunning': 'running…',
        'page.taskDone': 'done',
        'page.taskFailed': 'failed (exit {code})',
        'page.taskInstall': 'Install extras',
        'page.taskUninstall': 'Uninstall extras',
        'page.taskPython': 'Install Python and the basic environment',
        'page.taskNoOutput': '(no output yet)',
        'page.footer': 'pip index: {pypi} (the real PyPI, no proxy) · OXR endpoint: {oxr} (files reach the free SoMark service only on cloud conversion)',
        'page.pluginPageHint': 'Installing Python, the extras, the DeepSeek OCR switch and everything else live in Settings → Python Office Tools — no need to scroll through the plugin page.',
        'page.summary': 'Python office bridge: 12 tools / self-bootstrapping venv / on-demand extras',
        'page.interpBroken': '(the file exists but the probe failed — likely a leftover shell from a previous install; see the error below)',
        'page.probeShort': 'probe failed (details below)',
        'page.statusFailed': 'Could not read the status: {msg} (is the host route reachable?)',
        'page.loading': 'Loading…',
        'page.jobStartFailed': 'Could not start the job',
      },
    }

    /**
     * 翻译函数。优先用宿主的 locale（ctx.locale.bind(NS)）—— 那样跟随宿主语言设置；
     * 宿主没有 locale 服务时（缺注入 / 最小组合）退回本地字典，
     * 语言判定用浏览器 navigator.language。**任何时候都不显示裸 key**。
     */
    function makeTranslator(ctx) {
      let bound = null
      try {
        if (ctx.locale && typeof ctx.locale.bind === 'function') {
          bound = ctx.locale.bind(NS)
        }
      } catch { /* 宿主没有 locale 服务：用本地字典 */ }

      const localLang = (() => {
        try {
          const l = String((navigator && navigator.language) || 'en').toLowerCase()
          return l.startsWith('zh') ? 'zh' : 'en'
        } catch { return 'en' }
      })()

      // 宿主字典注册：把本地字典交给宿主，这样切换宿主语言时页面跟着变。
      // 注册失败不影响功能（退回本地字典）。
      try {
        if (ctx.locale && typeof ctx.locale.register === 'function') {
          ctx.effect(() => ctx.locale.register(NS, DICT), 'python-office-tools: locale')
        }
      } catch { /* 注册不了就用本地字典 */ }

      return (key, vars) => {
        let s = null
        if (bound) {
          try { s = bound(key) } catch { s = null }
        }
        if (typeof s !== 'string' || !s) {
          const dict = DICT[localLang] || DICT.en
          s = (dict && dict[key]) || DICT.en[key] || key
        }
        if (!vars) return s
        return s.replace(/\{(\w+)\}/g, (m, name) => (name in vars ? String(vars[name]) : m))
      }
    }

    const styles = {
      root: { display: 'flex', flexDirection: 'column', gap: 12, fontSize: 13, color: 'inherit' },
      card: { border: '1px solid rgba(128,128,128,0.35)', borderRadius: 8, padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6 },
      head: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
      h: { margin: 0, fontSize: 13, fontWeight: 600 },
      row: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' },
      label: { opacity: 0.65, flexShrink: 0 },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', fontSize: 12, wordBreak: 'break-all', opacity: 0.9 },
      btn: {
        padding: '4px 14px', borderRadius: 6, cursor: 'pointer', fontSize: 13,
        border: '1px solid rgba(128,128,128,0.45)', background: 'transparent', color: 'inherit',
      },
      btnDisabled: { opacity: 0.45, cursor: 'default' },
      btnSmall: { padding: '2px 10px', fontSize: 12 },
      input: {
        padding: '3px 8px', borderRadius: 6, fontSize: 12, flex: 1, minWidth: 140,
        border: '1px solid rgba(128,128,128,0.45)', background: 'transparent', color: 'inherit',
        fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
      },
      btnPrimary: { borderColor: 'rgba(90,140,220,0.7)' },
      pre: {
        margin: 0, padding: '8px 10px', borderRadius: 6, fontSize: 11.5, lineHeight: 1.5,
        background: 'rgba(128,128,128,0.12)', maxHeight: 180, overflow: 'auto',
        fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', whiteSpace: 'pre-wrap', wordBreak: 'break-all',
      },
      ok: { color: '#2e9e5b' },
      bad: { color: '#d05656' },
      muted: { opacity: 0.6 },
    }

    async function httpJson(url, opts) {
      const res = await fetch(url, opts)
      let body = null
      try { body = await res.json() } catch { /* 非 JSON */ }
      if (!res.ok) throw new Error((body && body.error) ? body.error : `HTTP ${res.status}`)
      return body
    }

    function useStatus() {
      const [status, setStatus] = React.useState(null)
      const [error, setError] = React.useState('')
      const refresh = React.useCallback(async () => {
        try {
          const s = await httpJson(`${BASE}/status`)
          setStatus(s)
          setError('')
        } catch (e) {
          setError(String(e.message || e))
        }
      }, [])
      React.useEffect(() => { refresh() }, [refresh])
      return { status, error, refresh }
    }

    /**
     * 任务运行中每 2s 轮询 /extras/job。
     * ⚠ 每次轮询都必须把 job 回传给调用方（1.1.8 测试机实测：旧实现 running 时
     * 只重排定时器、把带 lines 的 job 扔掉 —— 「逐行进度」从 1.1.4 起就从未真正
     * 滚动过，用户盯着「（暂无输出）」十多分钟）。
     */
    function useJobPolling(active, onUpdate) {
      React.useEffect(() => {
        if (!active) return undefined
        let stop = false
        let timer = setTimeout(tick, 1000)
        async function tick() {
          try {
            const { job } = await httpJson(`${BASE}/extras/job`)
            if (stop) return
            if (job && job.status === 'running') { onUpdate(job); timer = setTimeout(tick, 2000); return }
            onUpdate(job ?? null)
          } catch { if (!stop) timer = setTimeout(tick, 2000) }
        }
        return () => { stop = true; clearTimeout(timer) }
      }, [active, onUpdate])
    }

    function StatusRow({ label, children }) {
      return h('div', { style: styles.row },
        h('span', { style: styles.label }, label),
        h('span', null, children),
      )
    }

    /**
     * 翻译函数的 React 上下文。翻译函数在 apply() 里建好（要 ctx.locale），
     * 通过 Context 传给下面所有组件 —— 免得一层层传参。
     */
    const TContext = React.createContext((k) => k)

    function useT() {
      return React.useContext(TContext)
    }

    function Panel(props) {
      const view = props && props.view
      const t = useT()
      // 摘要视图（卡片一行文案）；详情页才渲染完整面板
      if (view === 'summary') {
        return h('span', { style: styles.muted }, t('page.summary'))
      }
      return h(PanelBody, { compact: view === 'compact' })
    }

    /**
     * 面板主体 —— 设置页（`settings.section`）与插件详情页（`plugins.bundle.config`）
     * 共用同一份实现。`compact` 只给插件详情页用：那里不重复整套卡片，
     * 只留一行状态摘要 + 一个指向设置页的说明（用户 2026-11-19 的原话：
     * 「插件的设置页面还是摆到 Settings 里比较好，免得用户往下滚页面才能看到设置」）。
     */
    function PanelBody({ compact }) {
      const t = useT()
      const { status, error, refresh } = useStatus()
      const [busy, setBusy] = React.useState('')
      const [actionError, setActionError] = React.useState('')
      const [job, setJob] = React.useState(null)

      const running = job && job.status === 'running'
      // 每次轮询都回写 job（进度实时滚动）；终态时清 busy 并刷新整体状态。
      useJobPolling(running, (j) => {
        if (!j) return
        setJob(j)
        if (j.status !== 'running') {
          setBusy('')
          refresh()
        }
      })

      // provisioning 进行中（首次安装）自动刷新，让页面自己「点亮」
      const provisioning = !!(status && status.bridge && status.bridge.provisioningInFlight)
      React.useEffect(() => {
        if (!provisioning) return undefined
        const t = setInterval(refresh, 3000)
        return () => clearInterval(t)
      }, [provisioning, refresh])

      const act = async (kind) => {
        setActionError('')
        setBusy(kind)
        try {
          const r = await httpJson(`${BASE}/extras/${kind}`, { method: 'POST' })
          if (r && r.ok === false) {
            setActionError(r.error || t('page.jobStartFailed'))
            setBusy('')
            return
          }
          setJob({ id: r.jobId, kind, status: 'running', lines: [] })
        } catch (e) {
          setActionError(String(e.message || e))
          setBusy('')
        }
      }

      const deps = status && status.deps
      const pyFound = status && status.python && status.python.found
      const extraOk = !!(deps && deps.extraOk)
      /**
       * 「就绪」= 探针说基本依赖全在。**不要用 pyFound 当就绪**（1.1.7 测试机实测：
       * 卸载残留的坏 venv 让 found=true —— currentInterpreterSync 只看 python.exe
       * 文件在不在 —— 于是「安装 Python」按钮不出现、用户彻底卡死）。
       */
      const pyReady = !!(deps && deps.basicOk)

      // 插件详情页的精简视图：只报状态，不重复卡片（完整操作在设置页）
      if (compact) {
        return h('div', { style: styles.root },
          error && h('div', { style: styles.bad }, t('page.statusFailed', { msg: error })),
          !status && !error && h('div', { style: styles.muted }, t('page.loading')),
          status && h('div', { style: styles.card },
            h('p', { style: styles.h }, t('page.pythonEnv')),
            h(StatusRow, { label: t('page.interpreter') },
              pyFound
                ? h('span', null,
                    h('span', { style: styles.mono }, status.python.path),
                    status.python.version ? h('span', { style: styles.muted }, `（Python ${status.python.version}）`) : null)
                : h('span', { style: styles.bad },
                    status.bridge.provisioningInFlight ? t('page.autoInstalling') : t('page.notReady'))),
            h(StatusRow, { label: t('page.bridgeProc') },
              status.bridge.connAlive
                ? h('span', { style: styles.ok }, t('page.running', { n: status.bridge.toolsRegistered }))
                : h('span', { style: styles.muted }, provisioning ? t('page.provisioning') : t('page.notRunning'))),
            h('div', { style: styles.muted }, t('page.pluginPageHint')),
          ),
        )
      }

      /**
       * 「Python 安装位置」：只在还没装 Python 时露出（桌面端 python-dir-row 同款
       * 规则 —— 这一格只对「插件自动装 Python」有意义，已有解释器就不会装）。
       * dirDraft=null 表示用户没编辑过，显示服务端保存值。
       */
      const [dirDraft, setDirDraft] = React.useState(null)
      const savePythonDir = async () => {
        setActionError('')
        setBusy('dir')
        try {
          await httpJson(`${BASE}/python-dir`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ dir: dirDraft ?? '' }),
          })
          setDirDraft(null)
          refresh()
        } catch (e) {
          setActionError(String(e.message || e))
        } finally {
          setBusy('')
        }
      }

      /**
       * 「浏览…」：POST /pick-dir → 宿主弹系统文件夹对话框 → 选中即由后端
       * 校验并保存（与手填同一条校验路径）。取消 = 什么都不动；
       * 非法目录（比如选进了 Program Files）= 后端原样拒绝并显示理由。
       */
      const browsePythonDir = async () => {
        setActionError('')
        setBusy('browse')
        try {
          const r = await httpJson(`${BASE}/pick-dir`, { method: 'POST' })
          if (!r.cancelled) {
            setDirDraft(null) // 显示服务端刚保存的规范化值
            refresh()
          }
        } catch (e) {
          setActionError(String(e.message || e))
        } finally {
          setBusy('')
        }
      }

      /**
       * DeepSeek OCR 开关：POST /deepseek/toggle → 后端写设置并重启桥接
       * （新 env 在下一次 spawn 生效）。重启约 1~2 秒，延迟后刷新状态。
       */
      const toggleDeepseek = async (enabled) => {
        setActionError('')
        setBusy('deepseek')
        try {
          await httpJson(`${BASE}/deepseek/toggle`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled }),
          })
          setTimeout(() => { setBusy(''); refresh() }, 1500)
        } catch (e) {
          setActionError(String(e.message || e))
          setBusy('')
        }
      }

      /**
       * 「安装 Python」按钮：POST /python-install → 后端 job（下载/校验/安装/
       * 依赖逐行可见）。本体安装刻意**不是**首次加载自动跑的（用户实测反馈：
       * 自动装会抢在用户填「安装位置」之前）—— 先填目录（可选）再点，与桌面端
       * 「基本安装」按钮同构。
       */
      const pyInstall = async () => {
        setActionError('')
        setBusy('python')
        try {
          const r = await httpJson(`${BASE}/python-install`, { method: 'POST' })
          if (r && r.ok === false) {
            setActionError(r.error || t('page.jobStartFailed'))
            setBusy('')
            return
          }
          setJob({ id: r.jobId, kind: 'python', status: 'running', lines: [] })
        } catch (e) {
          setActionError(String(e.message || e))
          setBusy('')
        }
      }

      return h('div', { style: styles.root },
        error && h('div', { style: styles.bad }, t('page.statusFailed', { msg: error })),
        !status && !error && h('div', { style: styles.muted }, t('page.loading')),

        // ---- 0. 任务（放最顶部：用户 2026-11-21 拍板「任务卡还是摆到设置的顶部」——
        //      安装/下载进度一进页面就能看到，不用往下找）----
        job && h('div', { style: styles.card },
          h('p', { style: styles.h }, t('page.task')),
          h(StatusRow, { label: t('page.taskState') },
            h('span', { style: job.status === 'running' ? styles.muted : job.status === 'done' ? styles.ok : styles.bad },
              job.status === 'running' ? t('page.taskRunning')
                : job.status === 'done' ? t('page.taskDone') : t('page.taskFailed', { code: job.exitCode })),
            h('span', { style: styles.muted },
              job.kind === 'install' ? t('page.taskInstall')
                : job.kind === 'uninstall' ? t('page.taskUninstall')
                  : job.kind === 'python' ? t('page.taskPython') : job.kind)),
          h('pre', { style: styles.pre },
            (job.lines && job.lines.length ? job.lines : [t('page.taskNoOutput')]).slice(-12).join('\n')),
        ),

        // ---- 1. Python 环境 ----
        status && h('div', { style: styles.card },
          h('div', { style: styles.head },
            h('p', { style: styles.h }, t('page.pythonEnv')),
            h('button', { style: { ...styles.btn, ...styles.btnSmall }, onClick: refresh, title: t('page.refreshTitle') }, t('page.refresh')),
          ),
          h(StatusRow, { label: t('page.interpreter') },
            pyFound
              ? h('span', null,
                  h('span', { style: styles.mono }, status.python.path),
                  status.python.version ? h('span', { style: styles.muted }, `（Python ${status.python.version}）`) : null,
                  // 文件在但探针说环境不对（残留坏 venv 的典型形态）：如实标出来
                  !pyReady && !provisioning ? h('span', { style: styles.bad }, `　${t('page.interpBroken')}`) : null)
              : h('span', { style: styles.bad },
                  status.bridge.provisioningInFlight ? t('page.autoInstalling') : t('page.notReady'))),
          !pyReady && status.python && status.python.detection && h(
            'div', { style: styles.mono },
            status.python.detection.error
              ? t('page.detectionResult', { msg: status.python.detection.error })
              : t('page.detectionPreview', {
                  program: status.python.detection.program,
                  version: status.python.detection.version,
                })),
          !pyReady && status.python && status.python.detection && h(
            'div', { style: styles.muted }, t('page.installHint')),
          // 「Python 安装位置」：环境没就绪时出现（含残留坏 venv 的场景 —— 1.1.6 只认
          // !found，坏 venv 会骗过它让按钮消失）；留空 = 官方默认（per-user）。
          // 非法值由后端校验拒绝（桌面端同款规则：拒系统目录 / Program Files 整树 /
          // 盘根 / UNC 等），错误原样显示在这一行下方。
          !pyReady && h('div', { style: styles.row },
            h('span', { style: styles.label }, t('page.installDir')),
            h('input', {
              type: 'text',
              style: styles.input,
              spellcheck: false,
              placeholder: t('page.installDirPlaceholder'),
              value: dirDraft ?? (status.pythonInstallDir || ''),
              onChange: (e) => setDirDraft(e.target.value),
            }),
            h('button', {
              style: { ...styles.btn, ...styles.btnSmall, ...(busy === 'dir' ? styles.btnDisabled : null) },
              disabled: busy === 'dir',
              onClick: savePythonDir,
            }, busy === 'dir' ? t('page.saving') : t('page.saveDir')),
            // 「浏览…」：宿主挂了 native 目录选择器才出现（capability 探测，见 index.js
            // pickerCapabilityKind）；点击弹系统文件夹对话框，选中即校验并保存 ——
            // 校验走与手填完全相同的后端路径，规则只有一份。
            status.picker === 'native' && h('button', {
              style: { ...styles.btn, ...styles.btnSmall, ...(busy === 'browse' ? styles.btnDisabled : null) },
              disabled: busy === 'browse',
              onClick: browsePythonDir,
            }, busy === 'browse' ? t('page.browsing') : t('page.browse'))),
          !pyReady && !provisioning && h('div', { style: styles.row },
            h('button', {
              style: { ...styles.btn, ...styles.btnPrimary, ...(busy ? styles.btnDisabled : null) },
              disabled: !!busy,
              onClick: pyInstall,
            }, busy === 'python' ? t('page.installing') : t('page.installPython')),
            h('span', { style: styles.muted }, t('page.seeTaskCard'))),
          actionError && h('div', { style: styles.bad }, actionError),
          h(StatusRow, { label: t('page.venv') },
            h('span', { style: styles.mono }, status.venv.dir),
            h('span', { style: status.venv.exists ? styles.ok : styles.muted }, status.venv.exists ? t('page.created') : t('page.notCreated'))),
          h(StatusRow, { label: t('page.basicDeps') },
            deps === null
              ? h('span', { style: styles.muted }, t('page.pendingProbe'))
              : deps.probeError
                ? h('span', { style: styles.bad }, t('page.probeShort'))
                : deps.basicOk
                  ? h('span', { style: styles.ok }, t('page.depsOk'))
                  : h('span', { style: styles.bad }, t('page.depsMissing', { list: deps.missingBasic.join(' ') }))),
          h(StatusRow, { label: t('page.bridgeProc') },
            status.bridge.connAlive
              ? h('span', { style: styles.ok }, t('page.running', { n: status.bridge.toolsRegistered }))
              : h('span', { style: styles.muted }, provisioning ? t('page.provisioning') : t('page.notRunning'))),
          // 「未运行」不能只说未运行 —— 最近一次启动失败的原因要摆出来（1.1.9，
          // 测试机截图：依赖齐全但桥接没起，页面说不出为什么）。
          !status.bridge.connAlive && !provisioning && status.bridge.lastError && h(
            'div', { style: styles.bad }, t('page.bridgeLastError', { msg: status.bridge.lastError })),
          // 安装包缓存：让用户看得见「下次装 Python 是复用缓存还是重新下载」
          // （2026-11-19 用户原话：「安装过程应该有所显示，是在下载还是复用了缓存里的包呢？」）。
          status.installerCache && h(StatusRow, { label: t('page.installerCache') },
            status.installerCache.files && status.installerCache.files.length
              ? h('span', null,
                  h('span', { style: styles.ok },
                    t('page.cacheHit', {
                      n: status.installerCache.files.length,
                      size: (status.installerCache.totalBytes / 1048576).toFixed(1),
                    })),
                  h('div', { style: styles.mono }, status.installerCache.dir),
                  h('div', { style: styles.muted },
                    t('page.cacheFiles', {
                      list: status.installerCache.files
                        .map((f) => `${f.name}（${(f.bytes / 1048576).toFixed(1)} MB）`)
                        .join('、'),
                    })))
              : h('span', { style: styles.muted }, t('page.cacheEmpty'))),
          provisioning && h('div', { style: styles.muted }, t('page.provisioningNote')),
          deps && deps.probeError && h('div', { style: styles.bad }, t('page.probeFailed', { msg: deps.probeError })),
        ),

        // ---- 3. 数据分析扩展包（按需单按钮：没装只给「安装」，装了只给「卸载」）----
        status && h('div', { style: styles.card },
          h('p', { style: styles.h }, t('page.extras')),
          h('div', { style: styles.muted }, t('page.extrasDesc')),
          h(StatusRow, { label: t('page.extrasState') },
            (deps === null || deps.probeError)
              ? h('span', { style: styles.muted }, t('page.extrasPending'))
              : extraOk
                ? h('span', { style: styles.ok }, t('page.extrasInstalled'))
                : h('span', null, t('page.extrasMissing'),
                    deps.missingExtra && deps.missingExtra.length
                      ? h('span', { style: styles.muted }, t('page.extrasMissingList', { list: deps.missingExtra.join(' ') }))
                      : null)),
          deps && h('div', { style: styles.row },
            extraOk
              ? h('button', {
                  style: { ...styles.btn, ...(busy ? styles.btnDisabled : null) },
                  disabled: !!busy,
                  onClick: () => act('uninstall'),
                }, busy === 'uninstall' ? t('page.uninstallingExtras') : t('page.uninstallExtras'))
              : h('button', {
                  style: { ...styles.btn, ...styles.btnPrimary, ...(busy || !pyReady ? styles.btnDisabled : null) },
                  disabled: !!busy || !pyReady,
                  onClick: () => act('install'),
                }, busy === 'install' ? t('page.installingExtras') : t('page.installExtras'))),
          actionError && h('div', { style: styles.bad }, actionError),
          !pyReady && h('div', { style: styles.muted }, t('page.extrasNeedEnv')),
        ),

        // ---- 3. DeepSeek OCR 第四引擎（付费，默认关闭）----
        status && h('div', { style: styles.card },
          h('p', { style: styles.h }, t('page.deepseek')),
          h('div', { style: styles.muted }, t('page.deepseekDesc')),
          h(StatusRow, { label: t('page.deepseekState') },
            status.deepseek && status.deepseek.enabled
              ? h('span', { style: styles.ok }, t('page.deepseekOn'))
              : h('span', { style: styles.muted }, t('page.deepseekOff'))),
          h(StatusRow, { label: t('page.apiKey') },
            status.deepseek && status.deepseek.key_source
              ? h('span', { style: styles.ok }, t('page.keyDetected', { source: status.deepseek.key_source }))
              : h('span', { style: styles.bad },
                  t('page.keyMissing'),
                  h('div', { style: styles.muted },
                    t('page.keyOrder', { path: '<DSH_HOME>\\.credentials.yaml' })))),
          h('div', { style: styles.row },
            h('button', {
              style: {
                ...styles.btn,
                ...(status.deepseek && status.deepseek.enabled ? null : styles.btnPrimary),
                ...(busy ? styles.btnDisabled : null),
              },
              disabled: !!busy,
              onClick: () => toggleDeepseek(!(status.deepseek && status.deepseek.enabled)),
            }, busy === 'deepseek'
              ? t('page.switching')
              : (status.deepseek && status.deepseek.enabled ? t('page.disableDeepseek') : t('page.enableDeepseek')))),
        ),

        // ---- 4. 卸载说明（无按钮：卸载 = 插件详情页右上角红色「卸载」，
        //      宿主移除插件时自动清掉 venv 与桥接目录，见 index.js
        //      scheduleUninstallCleanup —— 用户 2026-11-21 拍板）----
        status && h('div', { style: styles.card },
          h('p', { style: styles.h }, t('page.uninstall')),
          h('div', null, t('page.uninstallHow')),
          h('div', { style: styles.muted }, t('page.uninstallAuto')),
          h('div', { style: styles.muted }, t('page.uninstallKeepPython')),
          h('div', { style: styles.muted },
            t('page.uninstallLeftover', { dirs: `${status.bridge.dir} 、 ${status.venv.dir}` })),
        ),

        // ---- 5. 任务状态 ----
        // （已挪到第 2 位，见上 —— 这里不再重复渲染）

        status && status.urls && h('div', { style: { ...styles.muted, fontSize: 12 } },
          t('page.footer', { pypi: status.urls.pypiIndex, oxr: status.urls.oxrBaseUrl })),
      )
    }

    /**
     * 设置页首层页面（**主入口**）。用户在 Settings 里点「Python 办公工具」
     * 这一页就看到全部卡片 —— 不用翻插件详情页、也不用往下滚。
     *
     * order=40：排在所有内置设置页之后（account=-10 / general=0 / models=10 /
     * plugins=15 / agent-presets=20），不挤占内置页的位置。
     *
     * ⚠ 这个组件由**宿主**渲染（不在我们的 Provider 树里），所以翻译函数必须
     * 在这里注入 —— apply() 里用闭包包一层 Provider，见下。
     */
    return {
      // `locale` 是宿主全局提供的服务（dsh-client-locale 里 ctx.provide("locale", …)），
      // 声明它才能拿到 ctx.locale。宿主没有该服务时插件仍能工作 —— 翻译退回本地字典
      //（makeTranslator 里对 ctx.locale 的每次使用都带能力检测）。
      inject: ['slots', 'locale'],
      apply(ctx) {
        if (!ctx.slots || typeof ctx.slots.inject !== 'function') return

        const t = makeTranslator(ctx)

        // 设置页首层页面（**主入口**）。用户在 Settings 里点「Python 办公工具」
        // 这一页就看到全部卡片 —— 不用翻插件详情页、也不用往下滚。
        //
        // order=40：排在所有内置设置页之后（account=-10 / general=0 / models=10 /
        // plugins=15 / agent-presets=20），不挤占内置页的位置。
        //
        // ⚠ 组件由**宿主**渲染（不在我们的 Provider 树里），所以翻译函数在这里
        // 用 Provider 注入 —— 页面里的每个 t() 都靠它。
        const SettingsSection = () => h(
          TContext.Provider,
          { value: t },
          h(PanelBody, { compact: false }),
        )

        // ① 设置页首层页面（主入口）
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'python-office-tools',
          order: 40,
          label: () => t('nav.label'),
        }, SettingsSection))

        // ② 插件详情页（保留，但只放摘要 + 指路，不重复整套卡片）
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          id: 'dsh-python-office-tools',
          key: 'dsh-python-office-tools',
          order: 100,
          label: () => t('page.pythonEnv'),
        }, (props) => h(
          TContext.Provider,
          { value: t },
          h(Panel, { ...props, view: props && props.view === 'summary' ? 'summary' : 'compact' }),
        )))
      },
    }
  },
})
