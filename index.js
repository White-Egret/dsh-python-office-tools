// dsh-python-office-tools —— Host 插件主体
//
// 溯源：本插件的桥接宿主逻辑改写自 DSH-Desktop（https://github.com/White-Egret/DSH-Desktop）
// 自带的 py-bridge-bundle（@local/dsh-desktop-python-bridge），原样保留其全部真机教训；
// 在其上新增：独立自举 bootstrap（探测 Python / 建 venv / 真实 PyPI 装依赖 / 释放 .py /
// 自填 spawn 参数）、数据分析扩展包任务器、以及设置页用的 same-origin HTTP 路由。
//
// 职责：spawn `python -u -m dsh_bridge.runtime <entry>` → NDJSON JSON-RPC 握手拿
// manifest → 把 manifest.tools[] 注册进 ctx.tools → tool call 转发回 Python。
// 另向 webServer 注册 4 条 same-origin 路由（GET status / POST extras install|uninstall /
// GET extras job），供左栏 Plugins 本插件页面的安装/卸载按钮调用。
//
// ⚠⚠ 零顶层运行时 import（@deepseek-ai/*）—— 这是本文件最重要的架构约束，不是风格问题。
// profile 的 node_modules 里**没有** @deepseek-ai/*（只有 DSH 安装目录里有，pnpm 不会
// 把它暴露给 profile 里的 bundle）。顶层 import 裸包名会让整个插件在模块加载期
// ERR_MODULE_NOT_FOUND —— apply() 从未执行、一个工具都不注册。本文件与被改写的
// bundle 一样：手写 tool 对象直接 ctx.tools.register，`node:` 内置模块不受此限。
//
// 生命周期纪律：子进程归本插件管 —— ctx.effect 里注册的一切在插件卸载时统一清理；
// 看门狗负责崩溃重启；DSH 退出时插件被卸载 → 子进程被 kill，不留孤儿进程。
//
// 继承自 bundle 的踩坑约束（逐条保留，缺一条都是回归）：
//   1. cwd 绝不能是 bridgeDir —— Windows 进程 cwd 锁目录，卸载删不掉（os error 32）；
//      模块查找靠 spawn 时注入 PYTHONPATH=bridgeDir。
//   2. spawn 一律 -u（无缓冲 stdout），否则握手卡死在缓冲区里。
//   3. spawn 前 existsSync 预检解释器与 bridge_entry.py —— spawn 的 ENOENT 是异步
//      'error' 事件，不预检会白等 60 秒握手超时；'error' 事件必须监听（否则未捕获
//      异常直接杀宿主进程）。
//   4. 崩溃重启（指数退避，spawn 失败不重启只记日志）、dispose 清理、握手超时处理。
//   5. manifest 工具的 name 必须显式带上（曾以 undefined 注册 12 个工具 → 会话崩）。
//   6. magika stub 已在 Python 侧（markitdown_tools.py import 期注入），随 .py 走。

import { spawn } from 'node:child_process'
import { existsSync, statSync, readdirSync, appendFileSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import {
  PY_EXTRA_PKGS,
  PY_EXTRA_UNINSTALL_PKGS,
  PYPI_INDEX,
  OXR_BASE_URL_DEFAULT,
  PKG_ROOT,
  currentInterpreterSync,
  probeModules,
  pipRun,
  provision,
  readProvisionStamp,
  releaseBridgeSources,
  resolveDirs,
  resolveInstallerCacheDir,
  resolveInterpreter,
  installPythonOfficial,
  validatePythonInstallDir,
  warmInterpreter,
  verifyPluginMarkitdownPath,
} from './lib/provision.js'

const PKG_NAME = 'dsh-python-office-tools'
const PKG_VERSION = '1.2.10'

/** 握手用的客户端版本。major 必须与 Python 侧 dsh_bridge.__version__ 的 major 相同，
 *  否则 runtime 以 protocol-mismatch 拒绝（-32006）。与 bundle 一致取 0.0.1。 */
const CLIENT_VERSION = '0.0.1'

const MAX_RESTARTS = 5
const HANDSHAKE_TIMEOUT_MS = 60_000
const CALL_TIMEOUT_MS = 10 * 60_000

/** 能力发现提示词段落的注册名：必须全 profile 唯一（改名以避开桌面端桥接插件
 *  @local/dsh-desktop-python-bridge 的同名段落 —— 两者共存时重复注册会 throw）。 */
const PROMPT_SECTION = 'dsh-python-office-tools-capabilities'

const CODE_TIMEOUT = -32001

/** 设置页 HTTP 路由前缀（same-origin，由 webServer 挂载）。 */
const BASE = '/dsh-python-office-tools'

/**
 * 插件自管的设置文件（落在 bridgeDir 内，与释放的 .py 同目录）：
 * 目前只有一项 `deepseek_ocr_enabled`。**卸载即清空** —— bridgeDir 随卸载删除，
 * 重装回到默认（DeepSeek OCR 关闭）。付费引擎的默认必须是关，这条语义
 * 靠「设置与目录同生命周期」兜住，不依赖任何全局配置。
 */
const SETTINGS_FILE = 'plugin-settings.json'

/**
 * 导出仅为可测性：toggle 的三段纯逻辑（设置读写、key 来源检测）被
 * selftest 直接调用；运行期消费方都在本模块内部。
 */
export function loadSettings(bridgeDir) {
  try {
    const j = JSON.parse(readFileSync(path.join(bridgeDir, SETTINGS_FILE), 'utf8'))
    return j && typeof j === 'object' ? j : {}
  } catch {
    return {}
  }
}

export function saveSettings(bridgeDir, settings) {
  mkdirSync(bridgeDir, { recursive: true })
  writeFileSync(path.join(bridgeDir, SETTINGS_FILE), JSON.stringify(settings, null, 2), 'utf8')
}

/**
 * DeepSeek API Key 的**来源**检测（与 Python 侧 deepseek_ocr_client.api_key 同序：
 * 环境变量 → 凭据文件）。只报告「读到了没有、从哪读的」，绝不返回 key 本身。
 */
export function deepseekKeySource() {
  if (str(process.env.DSH_DEEPSEEK_API_KEY)) return '环境变量 DSH_DEEPSEEK_API_KEY'
  const home = str(process.env.DSH_HOME) || path.join(process.env.USERPROFILE || process.env.HOME || '', '.dsh')
  try {
    const t = readFileSync(path.join(home, '.credentials.yaml'), 'utf8')
    if (/DEEPSEEK_API_KEY:\s*[^\s#]/.test(t)) return '凭据文件 .credentials.yaml'
  } catch { /* 文件不存在 = 没配 */ }
  return ''
}

/**
 * 安装包缓存现状（给设置页显示，让用户看得见「下次是复用还是重下」）。
 * 只列文件名与体积，不列哈希 —— 哈希对用户没有可操作性。
 * async：默认位置要问 npm（`npm config get cache`，结果进程内记忆，不会反复 spawn）。
 */
export async function describeInstallerCache(cfg = {}) {
  const dir = await resolveInstallerCacheDir(cfg)
  const files = []
  try {
    for (const name of readdirSync(dir)) {
      if (name.endsWith('.meta.json') || name.endsWith('.partial')) continue
      try {
        const st = statSync(path.join(dir, name))
        if (st.isFile()) files.push({ name, bytes: st.size })
      } catch { /* 读不到就跳过 */ }
    }
  } catch { /* 目录不存在 = 还没缓存过任何东西 */ }
  files.sort((a, b) => b.bytes - a.bytes)
  return { dir, files, totalBytes: files.reduce((n, f) => n + f.bytes, 0) }
}

const isStr = (v) => typeof v === 'string'
const str = (v) => (isStr(v) ? v.trim() : '')

/**
 * 取宿主目录选择能力（1.1.9 测试机实测：浏览按钮没出现 —— 插件没把 directoryPicker
 * 写进 inject，而 cordis 的 ctx proxy 对**未声明属性直接抛错**
 * （"cannot get property … without inject"），旧代码的 try/catch 把它吞成 null）。
 * 正确入口是 `ctx.reflect.get(name)` —— cordis 文档原话 "Read a service from the
 * store without the inject requirement"，未提供时返回 undefined 不抛。
 * 依然刻意不写进 inject 声明：声明了会在未挂载该服务的最小组合上让整个插件加载失败。
 * 契约读自 @deepseek-ai/dsh-host-directory-picker：capability() 返回
 * {kind:'native', pick(signal)}（OS 对话框弹宿主屏幕）或 {kind:'browse', …}
 * （应用内浏览器，归 ui-workspace 流程所有，插件不重复造）；未知 kind 按 seam
 * 文档默认做法隐藏入口而不是报错。
 */
export function getDirectoryPickerCapability(ctx) {
  try {
    let p
    try { p = ctx.reflect?.get?.('directoryPicker') } catch { p = undefined }
    if (!p) { try { p = ctx.directoryPicker } catch { p = null } } // 已 inject 的组合走直接访问
    if (!p || typeof p.capability !== 'function') return null
    const cap = p.capability()
    return cap && (cap.kind === 'native' || cap.kind === 'browse') ? cap : null
  } catch {
    return null
  }
}

/** 能力种类（'native' | 'browse' | null）—— 给设置页决定「浏览」按钮露不露。 */
export function pickerCapabilityKind(ctx) {
  return getDirectoryPickerCapability(ctx)?.kind ?? null
}

/**
 * 「插件是否仍被某个 profile 安装着」的判据 —— 纯函数，selftest 直接钉场景。
 *
 * 为什么需要它（1.2.3，用户要求「点红色卸载就该自动清干净」）：
 * 宿主 README 的 Failure behavior 写明移除顺序是
 *   ① 从 `dsh.profile.bundles` 摘掉 → ② 卸载运行时贡献（= 调我们的 dispose）
 *   → ③ 跑 `pnpm remove`。
 * 所以 dispose 时**依赖还在**（③ 没跑），而「停用插件」也只动 bundles 不动
 * dependencies。两者在 dispose 那一刻长得一模一样 —— 只看 bundles 会把「停用」
 * 误判成「卸载」并删掉用户环境。唯一可靠的分辨点：**等 pnpm remove 跑完再看
 * dependencies 里还有没有我们**（调用方用延时复核，见 scheduleUninstallCleanup）。
 *
 * @param manifests 读到的 profile 清单（已解析对象数组，读不到的置 null）
 * @returns true = 仍有 profile 依赖本包（停用/重载/退出，环境必须留着）
 */
export function manifestsStillInstall(manifests, name) {
  return manifests.some((m) => {
    if (!m || typeof m !== 'object') return false
    const deps = m.dependencies
    return !!deps && typeof deps === 'object' && Object.prototype.hasOwnProperty.call(deps, name)
  })
}

/** 读 <DSH_HOME>/profiles/<名>/package.json 与 <DSH_HOME>/profiles/package.json；读不到的置 null。 */
export function readProfileManifests(home) {
  const out = []
  const profileRoot = path.join(home, 'profiles')
  const push = (file) => {
    try { out.push(JSON.parse(readFileSync(file, 'utf8'))) } catch { /* 读不到就跳过 */ }
  }
  push(path.join(profileRoot, 'package.json'))
  let dirs = []
  try { dirs = readdirSync(profileRoot, { withFileTypes: true }) } catch { /* 没有 profiles 目录 */ }
  for (const d of dirs) {
    if (d.isDirectory()) push(path.join(profileRoot, d.name, 'package.json'))
  }
  return out
}

/**
 * 一个 NDJSON JSON-RPC 连接：自己解析行、写请求、匹配 id。
 * （改自 bundle 同名类：clientInfo 名换成独立插件名，新增 alive 只读状态。）
 */
class BridgeConnection {
  #child = null
  #pending = new Map()
  #buffer = ''
  #nextId = 1
  #onLog = () => {}
  #onExit = () => {}

  constructor(child, hooks = {}) {
    this.#child = child
    this.#onLog = hooks.onLog ?? (() => {})
    this.#onExit = hooks.onExit ?? (() => {})
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => this.#onData(chunk))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      const text = String(chunk).trim()
      if (text) this.#onLog('WARN', `[py-bridge stderr] ${text}`)
    })
    // ⚠ 'error' 必须监听（bundle 真机教训 2026-10-18）：spawn 的 ENOENT 是异步 emit，
    // 无监听者时是未捕获异常，直接杀宿主进程。桥接挂了绝不能拖垮 DSH。
    child.on('error', (err) => {
      this.#settleAll(err)
      this.#onExit(null, null, err)
    })
    child.on('exit', (code, signal) => {
      this.#settleAll(new Error(`Python 桥接进程已退出（code=${code} signal=${signal}）`))
      this.#onExit(code, signal)
    })
  }

  get alive() {
    return !!this.#child && this.#child.exitCode === null
  }

  #settleAll(err) {
    for (const { reject } of this.#pending.values()) reject(err)
    this.#pending.clear()
  }

  #onData(chunk) {
    this.#buffer += chunk
    let idx
    while ((idx = this.#buffer.indexOf('\n')) >= 0) {
      const line = this.#buffer.slice(0, idx).trim()
      this.#buffer = this.#buffer.slice(idx + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        this.#onLog('WARN', `[py-bridge] 收到非 JSON 行：${line.slice(0, 200)}`)
        continue
      }
      this.#dispatch(msg)
    }
  }

  #dispatch(msg) {
    if (msg.method === 'bridge/log') {
      const { level = 'INFO', message = '' } = msg.params ?? {}
      this.#onLog(level, `[py-bridge] ${message}`)
      return
    }
    if (msg.id === undefined) return
    const entry = this.#pending.get(msg.id)
    if (!entry) return
    this.#pending.delete(msg.id)
    if (msg.error) {
      const e = new Error(msg.error.message || `Python 桥接错误 ${msg.error.code}`)
      e.code = msg.error.code
      e.kind = msg.error.data?.kind
      entry.reject(e)
    } else {
      entry.resolve(msg.result)
    }
  }

  request(method, params, timeoutMs = CALL_TIMEOUT_MS) {
    if (!this.#child || this.#child.exitCode !== null) {
      return Promise.reject(new Error('Python 桥接进程未运行'))
    }
    const id = this.#nextId++
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        const e = new Error(`Python 桥接调用超时：${method}`)
        e.code = CODE_TIMEOUT
        reject(e)
      }, timeoutMs)
      this.#pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
      })
      this.#child.stdin.write(payload, (err) => {
        if (err) {
          this.#pending.delete(id)
          clearTimeout(timer)
          reject(err)
        }
      })
    })
  }

  kill() {
    if (this.#child && this.#child.exitCode === null) {
      try { this.#child.kill() } catch { /* 已经死了就算了 */ }
    }
  }
}

/** runtime 侧报「没装依赖 / 版本不匹配 / 解释器不在」时的人话兜底。 */
function describeStartupFailure(err, pythonPath, bridgeDir) {
  const raw = String(err?.message ?? err)
  if (/Cannot find module|No module named|MissingDependency/i.test(raw)) {
    // 提示说 bridgeDir，不是 cwd（2026-10-20 起两者分家：cwd 刻意在别处）。
    return `Python 侧缺少依赖（解释器 ${pythonPath}）。自动 provisioning 会尝试 pip 安装；` +
      `若反复失败，请检查网络与 PyPI 可达性，或手动往该解释器安装 ` +
      `markitdown / python-docx / python-pptx / openpyxl 等基本包（桥接代码在 ${bridgeDir}）。`
  }
  if (/protocol-mismatch|-32006/i.test(raw)) {
    return `dsh-python-bridge 版本与宿主不匹配（客户端 ${CLIENT_VERSION}）：${raw}`
  }
  if (/ENOENT|not found/i.test(raw) && /spawn|pythonPath/i.test(raw + String(pythonPath))) {
    return `找不到 Python 解释器 ${pythonPath}。请检查插件配置（cordis.patch.yml 的 pythonPath）` +
      `或让它留空以自动探测。`
  }
  return raw
}

/**
 * 选一个真实存在的工作目录给 spawn 用（改自 bundle，逐条保留原教训）：
 * cwd 不存在时 spawn 报 ENOENT 且指向 exe 路径，极易误判成「Python 被删了」；
 * ⚠ 刻意**不含 bridgeDir** —— Windows 进程 cwd 锁目录，卸载时删不掉 bridgeDir。
 * 回退：配置值 → 用户主目录 → 当前进程 cwd → undefined（交给 Node 默认）。
 */
function pickUsableCwd(...candidates) {
  let logger = null
  const tail = candidates[candidates.length - 1]
  if (tail && typeof tail === 'object' && typeof tail.logger !== 'undefined') {
    logger = tail.logger
    candidates = candidates.slice(0, -1)
  }
  const fallbacks = [process.env.USERPROFILE, process.env.HOME, process.cwd()].filter(Boolean)
  const tried = []
  for (const c of [...candidates, ...fallbacks]) {
    const v = isStr(c) ? c.trim() : ''
    if (!v) continue
    tried.push(v)
    try {
      if (existsSync(v) && statSync(v).isDirectory()) {
        if (tried.length > 1) logger?.warn?.(`[py-office] 工作目录不可用，改用 ${v}（原值：${tried[0]}）`)
        return v
      }
    } catch { /* 权限问题等：当不可用，试下一个 */ }
  }
  logger?.warn?.(`[py-office] 找不到可用的工作目录（试过：${tried.join(' | ')}），交给 Node 默认值`)
  return undefined
}

/** 把 Python 工具的返回值包装成 DSH 需要的 ContentBlock。 */
function toContentBlocks(value) {
  if (typeof value === 'string') return [{ type: 'text', text: value }]
  try {
    return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
  } catch {
    return [{ type: 'text', text: String(value) }]
  }
}

/**
 * 卸载残留清扫（用户拍板的语义：装了扩展包后不点卸载、直接从右上角移除插件
 * = 所有包都要卸载，Python 解释器本体除外）。
 *
 * 信号对（全部磁盘事实，不依赖任何 dispose/优雅退出配合 —— 实测 remove 只改
 * profile 清单、宿主退出走 Job Object 强杀，插件无法在卸载时刻落盘任何东西）：
 *   · pkgInstalledAt —— 包目录（PKG_ROOT）的 birthtime：pnpm 每次 add/replace
 *     都重新解包，它就是「这份包何时进入 profile」；正常重启不变。
 *   · 旧环境时刻（staleInstallSignal，按可靠程度三级）：
 *     ① bridgeDir/provision.json 的 at —— 最近一次**成功 provisioning** 的时刻
 *        （冷路径全链跑通才写；失败/中断不落戳）；
 *     ② 没戳 ≠ 没残留！1.1.7 测试机实测踩到：上次 provisioning 从未完整成功
 *        （pip 失败）→ 戳从未写 → 旧判据「无戳直接返回」= 卸载重装后残留 venv
 *        **永远清不掉**，而且坏 venv 还会把状态页骗成「解释器已就绪」。
 *        目录本身就是证据：venv（pyvenv.cfg 在场）与 bridgeDir 的 birthtime 取较晚者；
 *     ③ 两者都没有 = 真正的首次安装，零副作用返回。
 * 判定「旧环境 + 新解包」= pkgInstalledAt > 旧环境时刻：
 *   · remove → 重新 add（同宿主或重启后）→ 解包晚于旧环境 → 清扫 ✓
 *     （venv 整体删除 = 办公库与扩展包一并卸载，正是用户要的语义）
 *   · 正常重启 / 停用再启用 → 上次解包在前、旧环境在后 → 不清扫，沿用环境 ✓
 *   · 安装失败后重启（venv 建了、戳没写）→ 同上不清扫：ensureVenv 会复用/自愈，
 *     不该每次重启都砸掉用户半完成的环境
 *   · 升级安装（replace 重新解包）→ 判成重装 → 清扫后全新 provisioning。
 *     代价是依赖重装一次（pip 缓存命中约 1~2 分钟），换来干净基线 —— 刻意接受。
 *   · 卸载后从不重装 → 插件不再运行，无人可扫：残留只是磁盘占用，README 写明。
 *
 * 安全边界：venvDir 只在「像 venv」（pyvenv.cfg 在场）时删除；bridgeDir 归插件
 * 自管。**Python 解释器本体任何情况下都不动。**
 *
 * 返回 [{level, msg}] 或 null。报告**不直接写日志**而是交给调用方在释放 .py
 * 之后补写 —— 清扫删掉的就是 bridgeDir（旧 plugin.log 躺在里面，先写就被一起删，
 * 证据消失；1.0.6 实测踩过）。
 */

/**
 * 「旧环境时刻」的取值 —— 纯函数（判据与执行分家，selftest 直接钉场景表）。
 * stampAt 有效就用它（最可靠：全链跑通的证据）；否则退回目录 birthtime 里较晚的
 * 一个；两个都没有返回 null（= 没有旧环境，不该清扫）。
 */
export function staleInstallSignal({ stampAt, venvBirthMs, bridgeBirthMs }) {
  const t = Date.parse(stampAt ?? '')
  if (Number.isFinite(t)) return t
  const known = [venvBirthMs, bridgeBirthMs].filter((n) => Number.isFinite(n))
  if (known.length === 0) return null
  return Math.max(...known)
}

export function sweepStaleInstall(cfg, pkgInstalledAt) {
  let stamp = null
  try {
    stamp = JSON.parse(readFileSync(path.join(cfg.bridgeDir, 'provision.json'), 'utf8'))
  } catch { /* 没戳：不代表没残留，见 staleInstallSignal */ }
  const birthMs = (p) => { try { return statSync(p).birthtimeMs } catch { return NaN } }
  const venvBirthMs = existsSync(path.join(cfg.venvDir, 'pyvenv.cfg')) ? birthMs(cfg.venvDir) : NaN
  const bridgeBirthMs = birthMs(cfg.bridgeDir)
  const lastKnown = staleInstallSignal({ stampAt: stamp?.at, venvBirthMs, bridgeBirthMs })
  if (lastKnown === null) return null // 真·首次安装：没有任何旧环境痕迹
  if (!(pkgInstalledAt > lastKnown)) return null // 正常重启 / 停用再启用 / 失败后重试：沿用现状
  const why = Number.isFinite(Date.parse(stamp?.at ?? ''))
    ? `上次成功安装 ${stamp.at}`
    : `旧环境目录建于 ${new Date(lastKnown).toISOString()}（provision 从未完整成功，没有戳）`
  const report = []
  report.push({ level: 'INFO', msg: `检测到旧环境上的新解包（本次 ${new Date(pkgInstalledAt).toISOString()}，${why}）—— 判定为卸载后重装/升级安装，清扫上次留下的全部残留` })
  const targets = []
  if (existsSync(path.join(cfg.venvDir, 'pyvenv.cfg'))) targets.push(cfg.venvDir)
  if (existsSync(cfg.bridgeDir)) targets.push(cfg.bridgeDir)
  for (const dir of targets) {
    try {
      rmSync(dir, { recursive: true, force: true })
      report.push({ level: 'INFO', msg: `已清除上次安装的残留：${dir}` })
    } catch (e) {
      report.push({ level: 'WARN', msg: `清除残留失败：${dir}（${e.message}）—— 按现状继续 provisioning；如需手动清理请删除该目录` })
    }
  }
  report.push({ level: 'INFO', msg: '清扫完成：所有包（含数据分析扩展包）随 venv 一起移除，等同于「卸载办公包」。' +
    'Python 解释器本体未动 —— 如需卸载本体请使用系统包管理程序（Windows 设置 → 应用）。本次启动将全新 provisioning' })
  return report
}

/**
 * 插件主体。
 * @param {object} ctx
 * @param {{ pythonPath?: string, entryModule?: string, bridgeDir?: string, venvDir?: string,
 *           cwd?: string, autoProvision?: boolean, failOnStartupError?: boolean }} config
 */
export function apply(ctx, config = {}) {
  const cfg = {
    ...resolveDirs(config),
    pythonPath: str(config.pythonPath),
    entryModule: str(config.entryModule) || 'bridge_entry',
    cwdRaw: str(config.cwd),
    autoProvision: config.autoProvision !== false,
    failOnStartupError: config.failOnStartupError === true,
    pluginVersion: PKG_VERSION,
    // 安装包缓存目录（2026-11-19 用户两轮意见：先要缓存，再要求**不放 DSH_HOME**、
    // 像 OnlyOffice 一样放 npm 缓存目录旁）：留空 = 问 npm `config get cache` 的
    // 结果拼 `dsh-python\`（resolveInstallerCacheDir）；显式指定可换盘。
    installerCacheDir: str(config.installerCacheDir),
  }
  // 用户设置的「Python 安装位置」（plugin-settings.json，与 DeepSeek 开关同文件；
  // 空 = 官方默认 per-user）—— **实时 getter，不是启动快照**（1.2.1 测试机实测：
  // 快照让「浏览/保存新目录 → 点安装」链断裂：装完 3.14.7 后 provision 拿旧空值探测，
  // roots 不含新目录，刚装好的解释器「找不到」；状态页输入框也不回填）。
  // 合法性仍由消费方（provision / pythonInstallJob）安装前重新校验，坏值中止不回落。
  Object.defineProperty(cfg, 'pythonInstallDir', {
    get: () => str(loadSettings(cfg.bridgeDir).python_install_dir),
    enumerable: true,
  })

  // 文件日志镜像：ctx.logger 在 headless/无 exporter 配置下不落盘，真机故障会「静默失败」
  // （隔离验证第一轮实测：provisioning 错误完全不可见）。bridgeDir/plugin.log 兜底，
  // 超过 1MB 在下次启动时截断重来。
  const logFile = path.join(cfg.bridgeDir, 'plugin.log')
  let logDirReady = false
  const ensureLogDir = () => {
    if (logDirReady) return
    try { mkdirSync(cfg.bridgeDir, { recursive: true }); logDirReady = true } catch { /* 目录建不出就只剩 console 日志 */ }
  }
  try {
    ensureLogDir()
    if (existsSync(logFile) && statSync(logFile).size > 1_048_576) rmSync(logFile, { force: true })
  } catch { /* ignore */ }

  const logRaw = (level, message) => {
    const fn = level === 'ERROR' ? 'error' : level === 'WARN' ? 'warn' : 'info'
    ctx.logger?.[fn]?.(`[py-office] ${message}`)
    try {
      ensureLogDir()
      appendFileSync(logFile, `[${new Date().toISOString()}] [${level}] ${message}\n`)
    } catch { /* 日志失败不反噬功能 */ }
  }

  logRaw('INFO',
    `${PKG_NAME} ${PKG_VERSION} 启动：bridgeDir=${cfg.bridgeDir} venvDir=${cfg.venvDir} ` +
      `pythonPath=${cfg.pythonPath || '(自动探测)'} autoProvision=${cfg.autoProvision}`)

  // 生效解释器（冷路径 provisioning 完成后由 provisionAndStart 回填）
  let pythonPath = ''
  let pythonPrefix = []

  /** @type {BridgeConnection | null} */
  let conn = null
  let disposed = false
  let restartCount = 0
  // toggle 开关后主动 kill 桥接以换 env：onExit 不能走退避重启（backoff 计数
  // 是给真崩溃留的），由 toggle 路由自己 start()。一次性标志，onExit 消费。
  let manualRestartOnce = false
  let starting = null
  let provisionChain = null
  let healAttempts = 0
  let registeredCount = 0
  // 最近一次桥接/provisioning 失败的原因（1.1.9：测试机截图「桥接进程 未运行」但
  // 页面说不出为什么 —— 可观测性缺口。失败点写入，status 带出，UI 红字显示；
  // start() 成功后清空，避免旧错误一直挂着误导用户）。
  let lastStartupError = ''
  let unregister = () => {}
  const routeDisposers = []
  const manifestTools = []
  let capabilityText = ''
  // 能力发现段落的 disposer（registerCapabilities 填；「卸载办公包」时摘指向）
  let unregisterPromptSection = () => {}

  const resetCapabilities = () => { capabilityText = '' }

  // ------------------------------------------------------------------
  // spawn + 握手（继承 bundle 的 start()，参数改由 cfg/stamp 供给）
  async function start() {
    if (disposed) return
    if (starting) return starting

    starting = (async () => {
      // existsSync 预检（bundle 教训）：ENOENT 异步报，白等 60s 超时不如提前说清
      if (!existsSync(pythonPath)) {
        throw new Error(
          `找不到 Python 解释器：${pythonPath}。请检查插件配置（pythonPath），` +
            `或清空它让插件自动探测（≥3.10）。`,
        )
      }
      const entryPath = path.join(cfg.bridgeDir, 'bridge_entry.py')
      if (!existsSync(entryPath)) {
        throw new Error(`桥接代码缺失：${entryPath} 不存在。autoProvision 开启时会自动重新释放。`)
      }
      const child = spawn(
        pythonPath,
        // ⚠ -u 绝不能省：Python 管道块缓冲 stdout，缺了它握手响应卡在缓冲区
        [...pythonPrefix, '-u', '-m', 'dsh_bridge.runtime', cfg.entryModule],
        {
          // ⚠ cwd 刻意避开 bridgeDir（真机故障 2026-10-20）：cwd 锁目录 → 卸载删不掉。
          // 模块查找由下面的 PYTHONPATH 负责（sys.path 第一项）。
          cwd: pickUsableCwd(cfg.cwdRaw, ctx),
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: {
            ...process.env,
            // 桥接产物目录（utils.bridge_home 消费）
            DSH_PY_BRIDGE_HOME: cfg.bridgeDir,
            // PYTHONPATH 送 bridgeDir 进 sys.path；已有 PYTHONPATH 时追加不覆盖
            PYTHONPATH: process.env.PYTHONPATH
              ? `${process.env.PYTHONPATH}${path.delimiter}${cfg.bridgeDir}`
              : cfg.bridgeDir,
            PYTHONIOENCODING: 'utf-8',
            PYTHONUTF8: '1',
            // 付费引擎开关：每次 spawn 现读设置文件（toggle 后重启即生效）。
            // 默认关闭 —— 文件不存在/没有该项 = 不注入 = Python 侧 enabled()=False。
            ...(loadSettings(cfg.bridgeDir).deepseek_ocr_enabled === true
              ? { DSH_DEEPSEEK_OCR: 'on' }
              : {}),
          },
        },
      )
      conn = new BridgeConnection(child, {
        onLog: logRaw,
        onExit: (code, signal, spawnError) => {
          resetCapabilities()
          if (disposed) return
          // spawn 失败（ENOENT/EACCES）不重启：退避重试只是刷同一条错误
          if (spawnError) {
            logRaw('ERROR', describeStartupFailure(spawnError, pythonPath, cfg.bridgeDir))
            return
          }
          // toggle 开关触发的主动 kill：路由自己 start()，这里不走退避重启
          if (manualRestartOnce) { manualRestartOnce = false; return }
          restart()
          if (code !== 0) logRaw('ERROR', `桥接进程退出（code=${code} signal=${signal}）`)
        },
      })

      const handshake = conn.request(
        'initialize',
        { clientInfo: { name: PKG_NAME, version: CLIENT_VERSION } },
        HANDSHAKE_TIMEOUT_MS,
      )
      let result
      try {
        result = await handshake
      } catch (err) {
        conn.kill()
        conn = null
        throw new Error(describeStartupFailure(err, pythonPath, cfg.bridgeDir))
      }

      const manifest = result?.manifest ?? {}
      manifestTools.length = 0
      for (const t of manifest.tools ?? []) {
        // ⚠ name 必须显式带上（bundle 第八轮真机教训 2026-10-13）
        if (!isStr(t.name) || t.name.length === 0) {
          logRaw('WARN', 'manifest 里有一个没有名字的工具，已跳过')
          continue
        }
        manifestTools.push({
          name: t.name,
          description: t.description,
          parameters: t.parameters ?? { type: 'object', properties: {} },
        })
      }
      restartCount = 0
      logRaw('INFO', `握手完成：server ${result?.serverInfo?.name} ${result?.serverInfo?.version}，` +
        `${manifestTools.length} 个工具已就绪`)

      // 能力发现：文案由 Python 侧 describe_python_capabilities 生成（两边各写一份必漂移）
      try {
        const res = await conn.request('describe_python_capabilities', {}, 60_000)
        capabilityText = res?.ok && isStr(res.text) ? res.text : ''
        if (!capabilityText) logRaw('WARN', '能力发现：Python 侧没返回文案（不影响工具）')
        else logRaw('INFO', `能力发现：已写入 ${capabilityText.split('\n').length} 行环境说明`)
      } catch (e) {
        capabilityText = ''
        logRaw('WARN', `能力发现：取文案失败（不影响工具）：${e.message}`)
      }
      // 桥接活着 = 旧的启动失败原因作废（否则页面上挂着一条早已恢复的错误，比没有更糟）
      lastStartupError = ''
    })()

    try {
      await starting
    } finally {
      starting = null
    }
  }

  function restart() {
    if (disposed || restartCount >= MAX_RESTARTS) return
    const delay = Math.min(1000 * 2 ** restartCount, 10_000)
    restartCount += 1
    logRaw('WARN', `桥接进程异常退出，${delay / 1000}s 后重启（第 ${restartCount}/${MAX_RESTARTS} 次）`)
    setTimeout(() => { if (!disposed) start().catch((e) => { lastStartupError = String(e?.message ?? e); logRaw('ERROR', `重启失败：${e.message}`) }) }, delay)
  }

  // ------------------------------------------------------------------
  // 工具注册（手写 tool 对象，形状照 dsh-multimedia —— 不 import @deepseek-ai/*）
  function registerAll() {
    const disposers = []
    let count = 0
    for (const t of manifestTools) {
      try {
        const tool = {
          name: t.name,
          description: t.description,
          parameters: (t.parameters && typeof t.parameters === 'object')
            ? t.parameters
            : { type: 'object', properties: {} },
          output: {
            // 返回值形状不统一 → 宽松输出（{} 是官方认可的无约束 JSON 形式）
            schema: {},
            render: (_args, value) => toContentBlocks(value),
          },
          execute: async (args) => {
            if (!conn || !conn.alive) await start()
            if (!conn) throw new Error('Python 桥接不可用（正在 provisioning 或启动失败，见日志）')
            return await conn.request(t.name, args ?? {}, CALL_TIMEOUT_MS)
          },
        }
        disposers.push(ctx.tools.register(tool))
        count += 1
      } catch (e) {
        logRaw('ERROR', `注册工具 ${t.name} 失败：${e?.message ?? e}`)
      }
    }
    registeredCount = count
    logRaw('INFO', `已注册 ${count}/${manifestTools.length} 个工具`)
    return () => { for (const d of disposers) { try { d() } catch { /* 已卸载 */ } } }
  }

  function registerCapabilities() {
    try {
      const disposer = ctx.systemPrompt.section({
        name: PROMPT_SECTION,
        order: 200,
        interpolate: false,
        text: () => capabilityText,
      })
      // 记住 disposer（1.2.2，「卸载办公包」对齐桌面端 setup_uninstall_python）：
      // 工具注册与能力段就是插件侧的「指向」—— 桌面端卸载时走 dsh plugin remove
      // 摘清单条目 + clear_pending 清激活标记，插件的等价物就是把这两类注册摘掉，
      // 否则会话里还挂着 12 个指向已删环境的工具。
      if (typeof disposer === 'function') unregisterPromptSection = disposer
    } catch (e) {
      logRaw('WARN', `能力发现段落注册失败（不影响工具）：${e.message}`)
    }
  }

  // ------------------------------------------------------------------
  // 自举（冷路径）：provision → 回填解释器 → start → 注册
  function provisionAndStart(reason) {
    if (disposed) return
    if (provisionChain) return provisionChain
    provisionChain = (async () => {
      logRaw('INFO', `开始自动 provisioning（${reason}）：探测 Python → venv → 真实 PyPI 装依赖 → 释放 .py`)
      const interp = await provision(cfg, logRaw)
      pythonPath = interp.program
      pythonPrefix = interp.prefix
      await start()
      registerCapabilities()
      const prev = unregister
      unregister = registerAll()
      // 换代注册后旧的 disposer 也要放（正常只有空操作）
      try { prev() } catch { /* 已卸载 */ }
      logRaw('INFO', '自动 provisioning 完成，桥接工具已可用')
      lastStartupError = ''
    })()
    provisionChain = provisionChain
      .catch((e) => {
        lastStartupError = String(e?.message ?? e)
        logRaw('ERROR', `自动 provisioning 失败：${e?.message ?? e}（DSH 照常可用；` +
          `修复 Python 环境或网络后重启 DSH 重试，或在插件配置里显式指定 pythonPath）`)
      })
      .finally(() => { provisionChain = null })
    return provisionChain
  }

  // ------------------------------------------------------------------
  // 设置页路由（same-origin；webServer 不可用时只降级 UI，不影响 12 个工具）
  function sendJson(res, code, payload) {
    res.statusCode = code
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    res.end(JSON.stringify(payload))
  }

  /**
   * POST 守卫（CSRF）：浏览器永远带 Sec-Fetch-Site，非 same-origin 一律拒；
   * 头缺失时（无头客户端）要求 Origin/Referer 至少一个存在且 host 与本服务相符。
   * 跨站表单攻击必然带不符的 Origin/Referer；浏览器发起的本页 fetch 带 same-origin，
   * 不进此分支。
   */
  function guardPost(req, res) {
    if ((req.method || 'GET').toUpperCase() !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' })
      return false
    }
    const site = String(req.headers['sec-fetch-site'] || '').toLowerCase()
    if (site && site !== 'same-origin') {
      sendJson(res, 403, { error: `跨站请求已拒绝（sec-fetch-site=${site}）：该接口只接受 DSH 界面的 same-origin 调用` })
      return false
    }
    if (!site) {
      const host = String(req.headers.host || '').toLowerCase()
      const origin = String(req.headers.origin || '').replace(/^https?:\/\//i, '').toLowerCase()
      let refererHost = ''
      try { refererHost = new URL(String(req.headers.referer || '')).host.toLowerCase() } catch { /* 无 referer */ }
      const claims = [origin, refererHost].filter(Boolean)
      if (claims.length === 0 || !claims.includes(host)) {
        sendJson(res, 403, { error: '跨站请求已拒绝：Origin/Referer 缺失或与本服务地址不符' })
        return false
      }
    }
    return true
  }

  async function buildStatus() {
    const stamp = readProvisionStamp(cfg.bridgeDir)
    const entryOk = existsSync(path.join(cfg.bridgeDir, 'bridge_entry.py'))
    let interp = currentInterpreterSync(cfg)
    let detection = null
    if (!interp && cfg.autoProvision) {
      // 还没 provision 过：给状态页一个「探测会选谁」的预览（按需跑，只有状态页触发）。
      // 带上自定义安装目录（1.2.1）—— 不带的话，装在 D:\Programs\Python 这类
      // 非 roots 位置的刚装好的解释器会在预览里显示「找不到」，与实际探测不一致。
      try {
        const found = await resolveInterpreter({
          pythonPath: cfg.pythonPath,
          installDir: cfg.pythonInstallDir,
        })
        detection = { program: found.program, version: found.version }
      } catch (e) {
        detection = { error: String(e?.message ?? e) }
      }
    }
    let deps = null
    if (interp) {
      // 探针失败必须把错误**装进 deps** 带出去：1.1.6 实测踩过 —— 错误放顶层字段、
      // UI 条件写的是 `deps && deps.probeError`，永远为假 → 残留坏 venv 的机器上
      // 用户点「刷新」毫无反应（错误被吞），也看不到「安装 Python」按钮。
      // 超时 30s：坏 python.exe（base 解释器被删的 venv 空壳）可能挂住，60s 太久。
      try {
        const p = await probeModules(interp, 30_000)
        deps = {
          basicOk: p.basicOk,
          extraOk: p.extraOk,
          missingBasic: p.missingBasic,
          missingExtra: p.missingExtra,
        }
      } catch (e) {
        deps = {
          basicOk: false, extraOk: false,
          missingBasic: [], missingExtra: [],
          probeError: String(e?.message ?? e),
        }
      }
    }
    return {
      plugin: { name: PKG_NAME, version: PKG_VERSION },
      python: interp
        ? { found: true, path: interp.program, prefix: interp.prefix, version: interp.version || '' }
        : { found: false, detection },
      venv: { dir: cfg.venvDir, exists: existsSync(cfg.venvDir) },
      // 实时 getter（plugin-settings.json 当前值）——「浏览/保存」后刷新立刻回填，
      // 不用等重启（1.2.1 修：旧版是启动快照，用户选完目录输入框不动，只能手动再填一遍）
      pythonInstallDir: cfg.pythonInstallDir,
      bridge: {
        dir: cfg.bridgeDir,
        entryOk,
        stamp,
        connAlive: !!(conn && conn.alive),
        toolsRegistered: registeredCount,
        provisioningInFlight: !!provisionChain,
        lastError: lastStartupError,
      },
      deps,
      extraPkgs: PY_EXTRA_PKGS,
      deepseek: {
        enabled: loadSettings(cfg.bridgeDir).deepseek_ocr_enabled === true,
        key_source: deepseekKeySource(),
      },
      // 安装包缓存（2026-11-19 用户要求：安装包应当缓存，别每次重下）。
      // 只报「缓存目录 + 里面有哪些文件 + 每个多大」，不报哈希（无必要）。
      installerCache: await describeInstallerCache(cfg),
      // 目录浏览能力（'native' 时设置页露出「浏览」按钮；null/browse 隐藏）
      picker: pickerCapabilityKind(ctx),
      urls: { pypiIndex: PYPI_INDEX, oxrBaseUrl: process.env.DSH_OXR_BASE_URL?.trim() || OXR_BASE_URL_DEFAULT },
    }
  }

  /**
   * pip 任务器（同一时刻只允许一个；输出滚动保留尾部 200 行）：
   *   install / uninstall → 数据分析扩展包（四个），只动这四项，不碰基本包。
   * 「卸载办公包」**没有**按钮（用户 2026-11-21 拍板：红色卸载就该自动做）——
   * 那条路在 dispose 里走 scheduleUninstallCleanup，与本任务器无关。
   */
  const extras = { seq: 0, current: null, last: null }
  const pushJobLine = (entry, line) => {
    entry.lines.push(line)
    if (entry.lines.length > 200) entry.lines.shift()
  }

  /**
   * 通用安装任务器（与 startPipJob 共用同一条队列：同一时刻只有一个任务）。
   * work(append) 里每 append 一行，设置页「任务」卡实时滚动显示 ——
   * 「下载了多少 MB、在校验还是在安装」必须看得见（用户实测反馈 2026-11-18：
   * 只有一行红字、半天没反应，像卡死）。
   */
  function startSetupJob(kind, work) {
    if (extras.current) {
      return { ok: false, error: `已有任务在运行（${extras.current.kind}），请等它结束`, jobId: extras.current.id }
    }
    const entry = {
      id: ++extras.seq,
      kind,
      status: 'running',
      lines: [],
      startedAt: new Date().toISOString(),
      endedAt: null,
      exitCode: null,
    }
    extras.current = entry
    const run = (async () => {
      const append = (line) => pushJobLine(entry, line)
      try {
        await work(append)
        if (entry.status === 'running') { entry.status = 'done'; entry.exitCode = 0 }
      } catch (e) {
        entry.status = 'failed'
        entry.exitCode = -1
        pushJobLine(entry, `失败：${String(e?.message ?? e)}`)
        logRaw('ERROR', `任务失败（${kind}）：${e?.message ?? e}`)
      } finally {
        entry.endedAt = new Date().toISOString()
        if (extras.current === entry) { extras.last = entry; extras.current = null }
      }
    })()
    return { ok: true, jobId: entry.id }
  }

  /**
   * 「安装 Python」按钮的任务体（用户实测反馈 2026-11-18 后的设计：本体安装
   * 从首次自动 provisioning 里摘出来，改成按钮触发 —— 用户先填「安装位置」
   * 再点，不存在「来不及填就装进默认目录」的竞态；桌面端「基本安装」同样是
   * 按钮触发，行为对齐）。
   */
  function pythonInstallJob() {
    return startSetupJob('python', async (line) => {
      if (provisionChain) throw new Error('首次 provisioning 正在进行，请等它结束后再点')
      const feed = (lvl, msg) => { logRaw(lvl, msg); line(msg) }
      // cfg.pythonInstallDir 是实时 getter（读 plugin-settings.json）—— 这里再校验一次
      // 拿规范化值（非法值在这一步就中止，不静默回落）；provision 内部走同一 getter，
      // 探测 roots 自动带上最新目录（1.2.1 修：快照导致「刚装好的解释器找不到自己」）。
      const settingsDir = validatePythonInstallDir(cfg.pythonInstallDir)
      let hasBase = false
      try {
        await resolveInterpreter({ pythonPath: cfg.pythonPath, log: feed, installDir: settingsDir })
        hasBase = true
        line('已找到可用的 Python —— 跳过本体安装，直接补齐基本环境')
      } catch (e) {
        line(`开始安装官方 Python（位置：${settingsDir || '官方默认，per-user'}）`)
        const v = await installPythonOfficial(feed, settingsDir, {
          installerCacheDir: cfg.installerCacheDir,
        })
        line(`Python ${v} 安装完成`)
      }
      // ⚠ provision 的返回值必须回填闭包（1.1.8 测试机实测：旧代码丢弃返回值，
      // start() 拿着空 pythonPath 报「找不到 Python 解释器：（空）」—— 明明
      // venv、依赖、本体全装好了，桥接却起不来，工具一个都没注册）。
      // 与 provisionAndStart 的收尾完全对齐：回填 → start → 能力段 → 注册工具。
      const interp = await provision(cfg, feed)
      pythonPath = interp.program
      pythonPrefix = interp.prefix
      line('基本环境就绪，正在启动桥接进程…')
      if (!conn || !conn.alive) {
        await start().catch((e) => { throw new Error(`桥接启动失败：${e.message}`) })
      }
      registerCapabilities()
      const prev = unregister
      unregister = registerAll()
      try { prev() } catch { /* 已卸载 */ }
      line(`完成 —— ${registeredCount} 个工具已可用`)
    })
  }

  /**
   * 卸载时的自动清理（1.2.3，用户拍板：「点插件详情页右上角的红色卸载按钮，
   * 这些就应该自动做了」——所以**没有**显式「卸载办公包」按钮）。
   *
   * 触发点：宿主移除阶段会先摘 `dsh.profile.bundles`、再**卸载运行时贡献**
   * （= 调我们的 dispose），最后才跑 `pnpm remove`（plugin-manager README 的
   * Failure behavior 明写这个顺序）。所以 dispose 那一刻「依赖还在」既可能是
   * 卸载（pnpm 还没跑）也可能是**停用**（只动 bundles 不动 dependencies）——
   * 当场判断必然误杀，故延后复核：等 pnpm remove 落盘后再看 dependencies，
   * 仍在 = 停用/重载 → 一个字节都不动；已不在 = 真卸载 → 清干净。
   *
   * 清什么（对齐桌面端「卸载办公包」的清理面）：
   *   · 独立 venv 整体删除（办公包 + 扩展包全在里面）；
   *   · 桥接代码与设置目录（含 DeepSeek 开关、安装位置设置、日志、戳）。
   * 不清什么：**Python 解释器本体**（桌面端同样不碰，走 Windows 设置 → 应用）、
   * **安装包缓存**（在 npm 缓存目录，重装秒下）。
   *
   * 兜底：万一进程在复核前退出（比如卸完立刻关 DSH），下次装回来时
   * sweepStaleInstall 会按解包时间判定并清掉上次残留 —— 两条路互为保险。
   */
  function scheduleUninstallCleanup() {
    const DELAY_MS = 20_000 // 等 pnpm remove 落盘（实测几秒内；超时也只是本轮跳过）
    const timer = setTimeout(() => {
      try {
        const manifests = readProfileManifests(cfg.home)
        // 一条清单都没读到 = 判断不了归属 → 保守不动（宁可留残留，也不误删用户环境）
        if (manifests.length === 0) {
          logRaw('WARN', `卸载复核跳过：读不到任何 profile 清单（${cfg.home}\\profiles），环境保持原样`)
          return
        }
        if (manifestsStillInstall(manifests, PKG_NAME)) {
          // 依赖还在 = 停用/重载/配置刷新 —— 环境必须留着
          return
        }
        logRaw('INFO', `插件已从 profile 移除：开始清理本插件自管环境（venv + 桥接目录）`)
        try { conn?.kill() } catch { /* 已死 */ }
        conn = null
        if (existsSync(path.join(cfg.venvDir, 'pyvenv.cfg'))) {
          try {
            rmSync(cfg.venvDir, { recursive: true, force: true })
            logRaw('INFO', `已删除独立 venv（办公包与扩展包随之移除）：${cfg.venvDir}`)
          } catch (e) {
            logRaw('WARN', `venv 删除失败（${e.message}）—— 多半有进程占着它，手动删除该目录即可：${cfg.venvDir}`)
          }
        }
        if (existsSync(cfg.bridgeDir)) {
          try {
            rmSync(cfg.bridgeDir, { recursive: true, force: true })
            logRaw('INFO', `已删除桥接代码与设置目录：${cfg.bridgeDir}`)
          } catch (e) {
            logRaw('WARN', `桥接目录未能整体删除（${e.message}）—— 空壳不影响任何判定，下次重装会覆盖释放：${cfg.bridgeDir}`)
          }
        }
        logRaw('INFO', '卸载清理完成：Python 解释器本体与安装包缓存按纪律保留（本体走 Windows 设置 → 应用，缓存供重装秒下）')
      } catch (e) {
        logRaw('WARN', `卸载复核失败（不影响 DSH）：${e?.message ?? e}`)
      }
    }, DELAY_MS)
    // 不拖住进程退出（DSH 关掉时这次复核没跑成也没关系，sweepStaleInstall 兜底）
    timer.unref?.()
  }

  function startPipJob(kind) {
    if (extras.current) {
      return { ok: false, error: `已有任务在运行（${extras.current.kind}），请等它结束`, jobId: extras.current.id }
    }
    const entry = {
      id: ++extras.seq,
      kind,
      status: 'running',
      lines: [],
      startedAt: new Date().toISOString(),
      endedAt: null,
      exitCode: null,
    }
    extras.current = entry
    const run = (async () => {
      let child = null
      entry.kill = () => { try { child?.kill() } catch { /* 已死 */ } }
      try {
        const interp = currentInterpreterSync(cfg)
        if (!interp) {
          throw new Error('Python 环境还没就绪：首次 provisioning 尚未完成（或失败）。等基本安装完成后再试。')
        }
        // 「卸载办公包」没有按钮（用户拍板）：卸载入口 = 本插件页面右上角的红色卸载，
        // 移除后再安装时由启动清扫（sweepStaleInstall）把上次的包连 venv 一起清掉。
        // 安装装四项（numpy 是「恢复语义」）；卸载**只卸三项，绝不碰 numpy**
        // （1.2.4 修的缺陷：卸掉 numpy 会让 onnxruntime 访问冲突崩进程，
        //  连 `import markitdown` 都段错误 —— 见 provision.js::PY_EXTRA_UNINSTALL_PKGS）。
        const pkgs = kind === 'install' ? PY_EXTRA_PKGS : PY_EXTRA_UNINSTALL_PKGS
        logRaw('INFO', `扩展包${kind === 'install' ? '安装' : '卸载'}开始：${pkgs.join(' ')} → ${interp.program}`)
        pushJobLine(entry, `${kind === 'install' ? '安装' : '卸载'}：${pkgs.join(' ')}`
          + (kind === 'uninstall' ? '（numpy 保留 —— 它是 markitdown → magika → onnxruntime 的必需依赖，删了会让 markitdown 崩）' : ''))
        const r = await pipRun(interp, pkgs, {
          action: kind === 'install' ? 'install' : 'uninstall',
          timeoutMs: 30 * 60_000,
          onLine: (l) => pushJobLine(entry, l),
          onSpawn: (c) => { child = c },
          // pip 缓存与安装包同根（1.2.0 用户要求：都放 npm cache 旁，一处清理）
          cacheDir: path.join(await resolveInstallerCacheDir(cfg), 'pip-cache'),
        })
        entry.exitCode = r.code
        entry.status = r.code === 0 ? 'done' : 'failed'
        if (r.code !== 0) pushJobLine(entry, `pip 退出码 ${r.code}`)
        // 健康检查（1.2.5）：真跑一次**插件自己的** markitdown 转换路径（桥接的
        // magika 占位 + 惰性构造），而不是裸 `import markitdown` —— 后者在部分
        // Python 3.14 / Windows 机器上会因 onnxruntime 原生初始化直接崩（上游问题，
        // 插件从不需要它，桥接早已用 stub 绕过）。用裸导入当判据会在这类机器上
        // 每次误报「环境坏了」（1.2.4 的缺陷）。
        if (kind === 'uninstall') {
          pushJobLine(entry, '检查插件转换路径：构造 MarkItDown …')
          const health = await verifyPluginMarkitdownPath(interp, cfg.bridgeDir)
          if (health.ok) {
            pushJobLine(entry, '环境健康：插件转换路径正常（markitdown 可构造）')
          } else {
            pushJobLine(entry, `⚠ 转换路径异常：${health.detail}`)
            pushJobLine(entry, '建议点「安装 Python」重建环境；若只是你自己脚本里 `import markitdown` 崩，'
              + '那是本机 onnxruntime 原生扩展的上游问题（插件用 magika 占位绕开，不受影响）')
            logRaw('WARN', `卸载扩展包后插件转换路径异常：${health.detail}`)
            entry.status = 'failed'
          }
        }
        logRaw('INFO', `扩展包${kind === 'install' ? '安装' : '卸载'}${entry.status === 'done' ? '完成' : '失败'}（exit ${r.code}）`)
      } catch (e) {
        entry.status = 'failed'
        entry.exitCode = -1
        pushJobLine(entry, String(e?.message ?? e))
        logRaw('ERROR', `pip 任务失败（${kind}）：${e?.message ?? e}`)
      } finally {
        entry.endedAt = new Date().toISOString()
        if (extras.current === entry) {
          extras.last = entry
          extras.current = null
        }
      }
    })()
    return { ok: true, jobId: entry.id }
  }
  const jobSnapshot = () => extras.current ?? extras.last ?? null

  function registerRoutes() {
    const webServer = ctx.webServer
    if (!webServer || typeof webServer.register !== 'function') {
      logRaw('WARN', 'webServer 不可用：设置页路由未注册（12 个工具不受影响）')
      return
    }
    const push = (def) => {
      try { routeDisposers.push(webServer.register(def)) } catch (e) {
        logRaw('WARN', `路由 ${def.path} 注册失败：${e.message}`)
      }
    }
    push({
      kind: 'exact',
      path: `${BASE}/status`,
      handler: async (req, res) => {
        if ((req.method || 'GET').toUpperCase() !== 'GET') { sendJson(res, 405, { error: 'method not allowed' }); return }
        try { sendJson(res, 200, await buildStatus()) } catch (e) { sendJson(res, 500, { error: String(e?.message ?? e) }) }
      },
    })
    push({
      kind: 'exact',
      path: `${BASE}/extras/install`,
      handler: (req, res) => {
        if (!guardPost(req, res)) return
        sendJson(res, 202, startPipJob('install'))
      },
    })
    push({
      kind: 'exact',
      path: `${BASE}/extras/uninstall`,
      handler: (req, res) => {
        if (!guardPost(req, res)) return
        sendJson(res, 202, startPipJob('uninstall'))
      },
    })
    push({
      kind: 'exact',
      path: `${BASE}/extras/job`,
      handler: (_req, res) => sendJson(res, 200, { job: jobSnapshot() }),
    })
    // 「安装 Python」按钮（本体安装 + 补齐基本环境 + 起桥接，全程走 job 日志）
    push({
      kind: 'exact',
      path: `${BASE}/python-install`,
      handler: (req, res) => {
        if (!guardPost(req, res)) return
        sendJson(res, 202, pythonInstallJob())
      },
    })
    // 「卸载办公包」不需要按钮：宿主红色卸载会调 dispose，那里延时复核后自动清
    // （见 scheduleUninstallCleanup —— 用户 2026-11-21 拍板）
    /**
     * DeepSeek OCR 开关：写设置文件 → 重启桥接（新 env 立即生效）。
     * 付费引擎的开关只认这里与系统环境变量两个入口；默认关闭。
     * 重启走 manualRestartOnce（onExit 不叠加退避计数），start() 自带
     * starting 守卫，双击/并发 toggle 也只会有一次 spawn。
     */
    push({
      kind: 'exact',
      path: `${BASE}/deepseek/toggle`,
      handler: async (req, res) => {
        if (!guardPost(req, res)) return
        let enabled = null
        try {
          const chunks = []
          for await (const c of req) chunks.push(c)
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
          enabled = body.enabled === true
        } catch {
          sendJson(res, 400, { error: '请求体必须是 JSON，如 {"enabled": true}' })
          return
        }
        try {
          const settings = loadSettings(cfg.bridgeDir)
          settings.deepseek_ocr_enabled = enabled
          saveSettings(cfg.bridgeDir, settings)
        } catch (e) {
          sendJson(res, 500, { error: `写入设置失败：${e.message}` })
          return
        }
        logRaw('INFO', `DeepSeek OCR 开关：${enabled ? '启用' : '关闭'}（重启桥接以生效）`)
        sendJson(res, 202, { ok: true, enabled, restarting: true })
        manualRestartOnce = true
        try { conn?.kill() } catch { /* 已死 */ }
        start().catch((e) => { lastStartupError = String(e?.message ?? e); logRaw('ERROR', `toggle 后重启桥接失败：${e.message}`) })
      },
    })
    /**
     * 「Python 安装位置」保存：校验（桌面端同款规则）→ 通过才写进
     * plugin-settings.json（空串 = 清除 = 官方默认）。**非法值拒绝保存**，
     * 错误原样返回给设置页显示 —— 装的时候还会再校验一次（防外部篡改）。
     */
    push({
      kind: 'exact',
      path: `${BASE}/python-dir`,
      handler: async (req, res) => {
        if (!guardPost(req, res)) return
        let dir
        try {
          const chunks = []
          for await (const c of req) chunks.push(c)
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
          dir = String(body.dir ?? '')
        } catch {
          sendJson(res, 400, { ok: false, error: '请求体必须是 JSON，如 {"dir": "D:\\\\Dev\\\\Python"}' })
          return
        }
        try {
          const norm = validatePythonInstallDir(dir)
          const settings = loadSettings(cfg.bridgeDir)
          settings.python_install_dir = norm
          saveSettings(cfg.bridgeDir, settings)
          sendJson(res, 200, { ok: true, dir: norm })
        } catch (e) {
          sendJson(res, 400, { ok: false, error: String(e?.message ?? e) })
        }
      },
    })
    /**
     * 「浏览…」目录选择（1.1.8，用户要求）：消费宿主的 native 目录选择能力 ——
     * OS 文件夹对话框弹在宿主屏幕（测试机上宿主=用户面前的机器，直接可见）。
     * browse 能力不在此消费（应用内浏览器归 ui-workspace 流程所有，插件不重复造）；
     * 能力缺失时返回 501 + 说明，前端把按钮隐藏/降级为手填。
     * 选中即校验并保存（与「保存位置」同一后端路径 —— 校验规则只有一份）。
     */
    push({
      kind: 'exact',
      path: `${BASE}/pick-dir`,
      handler: async (req, res) => {
        if (!guardPost(req, res)) return
        const cap = getDirectoryPickerCapability(ctx)
        if (!cap || cap.kind !== 'native' || typeof cap.pick !== 'function') {
          sendJson(res, 501, { error: '当前宿主没有可用的系统目录选择器（远程部署或最小组合）——请在输入框里手动填写路径。' })
          return
        }
        let picked
        try {
          picked = await cap.pick(new AbortController().signal)
        } catch (e) {
          sendJson(res, 500, { error: `打开目录选择器失败：${e?.message ?? e}` })
          return
        }
        if (picked === null || picked === undefined) {
          sendJson(res, 200, { ok: true, cancelled: true })
          return
        }
        try {
          const norm = validatePythonInstallDir(picked)
          const settings = loadSettings(cfg.bridgeDir)
          settings.python_install_dir = norm
          saveSettings(cfg.bridgeDir, settings)
          sendJson(res, 200, { ok: true, dir: norm })
        } catch (e) {
          // 选中的目录不合法（比如用户进了 Program Files）：原样把拒绝理由带回显示
          sendJson(res, 400, { ok: false, error: String(e?.message ?? e) })
        }
      },
    })
    logRaw('INFO', `设置页路由已注册：${BASE}/status、${BASE}/extras/{install,uninstall,job}、${BASE}/deepseek/toggle、${BASE}/python-dir、${BASE}/pick-dir`)
  }

  // ------------------------------------------------------------------
  // 主体：热路径直接起；冷路径异步自举（不阻塞 profile 启动）；
  // 路由无论如何都挂（依赖 webServer 注入）。
  return ctx.effect(async () => {
    registerRoutes()

    if (cfg.autoProvision) {
      // 卸载残留清扫（信号对与场景表见 sweepStaleInstall）：
      // 包解包 birthtime 晚于上次成功 provisioning ⇒ 「旧环境 + 新解包」⇒ 清空残留
      //（venv 整体删除 = 办公库与扩展包一并卸载，Python 本体不动），随后全新 provisioning。
      let sweepReport = null
      try {
        sweepReport = sweepStaleInstall(cfg, statSync(PKG_ROOT).birthtimeMs)
      } catch (e) {
        sweepReport = [{ level: 'WARN', msg: `卸载残留清扫跳过：${e?.message ?? e}（不影响启动）` }]
      }

      // 释放 .py：幂等、版本戳、纯文件操作 —— 热路径也做（毫秒级），保证入口文件在
      try {
        const rel = releaseBridgeSources(cfg.bridgeDir, PKG_VERSION)
        if (rel.copied > 0) logRaw('INFO', `桥接代码已释放：${rel.copied} 个文件 → ${rel.dir}`)
      } catch (e) {
        logRaw('ERROR', `桥接代码释放失败：${e?.message ?? e}`)
      }
      // 清扫报告在目录重建后补写（写在旧日志里会随清扫一起消失）
      for (const line of sweepReport ?? []) logRaw(line.level, line.msg)
    }

    const warm = cfg.autoProvision ? warmInterpreter(cfg) : null

    if (warm) {
      pythonPath = warm.program
      pythonPrefix = warm.prefix
      try {
        await start()
        registerCapabilities()
        unregister = registerAll()
        lastStartupError = ''
      } catch (e) {
        lastStartupError = String(e?.message ?? e)
        logRaw('ERROR', `热启动失败：${e.message}`)
        // 自愈一次：无论失败原因（典型：venv 被删/依赖被动过/上次 provisioning 半途而废），
        // 补跑完整幂等链（探针命中即跳过 pip）再 spawn。只给一次机会，避免失败循环。
        if (cfg.autoProvision && healAttempts < 1) {
          healAttempts += 1
          logRaw('INFO', '触发自愈：重新运行 provisioning 链（幂等）后再启动')
          provisionAndStart(`热启动失败（${String(e?.message ?? e).slice(0, 140)}）`)
        }
      }
    } else if (!cfg.autoProvision) {
      logRaw('WARN', 'autoProvision=false 且未 provision 过：工具暂不可用。' +
        '请在插件页面完成基本安装或改回 autoProvision: true')
    } else {
      logRaw('INFO', '首次运行：后台自动 provisioning（不阻塞启动），完成后工具自动可用')
      provisionAndStart('首次运行（无 provision 记录）')
    }

    return () => {
      disposed = true
      try { unregister() } catch { /* 已卸载 */ }
      try { unregisterPromptSection() } catch { /* 已卸载 */ }
      for (const d of routeDisposers) { try { d() } catch { /* 已卸载 */ } }
      routeDisposers.length = 0
      try { extras.current?.kill?.() } catch { /* 已死 */ }
      if (conn) conn.kill()
      conn = null
      // 卸载时自动清理（延时复核，见 scheduleUninstallCleanup 的完整理由）
      scheduleUninstallCleanup()
    }

    // ---- 以下为上面闭包引用的内部函数声明（提升到返回值之后仅为组织顺序） ----
  })
}

// 注入 tools（注册桥接工具）、systemPrompt（能力发现段落）、webServer（设置页路由）。
// webServer 缺席（headless profile）会导致整个插件不加载 —— 与 dsh-Wallpaper 的取舍一致：
// 本插件面向 Web GUI（设置页是功能的一部分），headless 场景请勿安装。
export const inject = ['tools', 'systemPrompt', 'webServer']

export default { inject, apply }

// ---------------------------------------------------------------------------
// 模块可加载性自检（DSH_PY_BRIDGE_SELFTEST=1 时跑）
// 为什么需要它：顶层 import 写错 @deepseek-ai/* 裸包名会让整包静默消失（见文件头）。
// 只要能 import 本文件就说明顶层依赖全部解析成功。
if (process.env.DSH_PY_BRIDGE_SELFTEST === '1') {
  const failures = []
  if (typeof apply !== 'function') failures.push('缺少 export apply')
  if (!Array.isArray(inject) || inject.length === 0) failures.push('缺少 export inject')
  for (const need of ['tools', 'systemPrompt', 'webServer']) {
    if (!inject.includes(need)) failures.push(`inject 必须含 '${need}'`)
  }
  if (failures.length > 0) {
    console.error('[py-office] 自检失败:\n  ' + failures.join('\n  '))
    process.exitCode = 1
  } else {
    console.log('[py-office] 自检通过：模块可加载、插件契约完整')
  }
}
