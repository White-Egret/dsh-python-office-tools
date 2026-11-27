// dsh-python-office-tools —— 自举（bootstrap/provisioning）模块
//
// 职责：把 DSH-Desktop 桌面端「基本安装」承担的安装器职责搬进插件 ——
//   ① 释放 py-bridge/*.py 到桥接数据目录（版本变化时重释放，幂等）；
//   ② 探测 ≥3.10 的 Python 解释器（显式配置优先，其次 PATH / py 启动器 / 常见安装根）；
//   ③ 建独立 venv（默认路径，避免污染用户环境）；
//   ④ 模块探针（importlib.util.find_spec，说真话：装了 import 不动一样算没装）；
//   ⑤ pip 安装缺失依赖 —— **只用真实 PyPI**（--index-url https://pypi.org/simple，
//      显式钉死，即使本机 pip.conf 配了镜像也以命令行为准），严禁任何代理索引。
//
// 本文件不 import 任何 @deepseek-ai/* 裸包名（profile 的 node_modules 里没有它们，
// 顶层 import 会在模块加载期 ERR_MODULE_NOT_FOUND——见 index.js 顶部的教训记录）。

import { spawn } from 'node:child_process'
import {
  existsSync,
  statSync,
  mkdirSync,
  readdirSync,
  copyFileSync,
  writeFileSync,
  appendFileSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

/** 包根目录（lib/ 的上一级）：释放 .py 的来源。 */
export const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** pip 唯一允许的索引：真实 PyPI。URL 纪律（任务 §3）：严禁 routify 等代理。 */
export const PYPI_INDEX = 'https://pypi.org/simple'

/** OXR 默认端点（仅用于状态页展示；真正的消费方是 py-bridge/oxr_client.py，
 *  它自己读 DSH_OXR_BASE_URL，本插件不改它的默认值）。 */
export const OXR_BASE_URL_DEFAULT = 'https://free-oxr.somark.cn/api/v1'

/** 最低可用 Python：3.10.0（与 DSH-Desktop detect.rs 的 PYTHON_MIN_VERSION 一致：
 *  markitdown Requires-Python >=3.10,<3.15；dsh-python-bridge Requires-Python >=3.10）。 */
export const PYTHON_MIN = [3, 10, 0]

// ---------------------------------------------------------------------------
// 依赖清单 —— 与 DSH-Desktop src-tauri/src/process.rs 逐字同源（2026-11 版）。
// 改这里之前先对照桌面端，两边必须保持一致。

/** 基本安装的办公/文档库（14 项）。firecrawl-anydoc 钉版 ==0.2.4：
 *  0.2.x 行为随小版本变化（连字丢失在 0.2.3→0.2.4 之间被修复）。 */
export const PY_BASIC_PKGS = [
  'markitdown',
  'pdfminer-six',
  'pdfplumber',
  'pypdf',
  'mammoth',
  'olefile',
  'python-docx',
  'python-pptx',
  'openpyxl',
  'XlsxWriter',
  'lxml',
  'Pillow',
  'et_xmlfile',
  'firecrawl-anydoc==0.2.4',
]

/** 桥接运行时：与办公库同一次 pip 装完，但语义分开 —— 它装不上 = 桥接不可用，
 *  不等于办公库没装上（桌面端同一条注释的 Node 版）。 */
export const PY_BRIDGE_PKGS = ['dsh-python-bridge']

/** 基本组对应的**导入名**（python-docx → docx、Pillow → PIL、XlsxWriter → xlsxwriter）。
 *  状态检查回答「import 得了吗」，不是「pip list 里有没有」。 */
export const PY_BASIC_MODULES = [
  'markitdown', 'dsh_bridge', 'docx', 'pptx', 'openpyxl', 'xlsxwriter', 'lxml',
  'PIL', 'et_xmlfile', 'pdfminer', 'pdfplumber', 'pypdfium2', 'mammoth',
  'olefile', 'pypdf', 'requests', 'anydoc',
]

/**
 * 数据分析扩展包（可选装，插件页按钮触发；与桌面端 PY_EXTRA_PKGS 一致）。
 *
 * 注意 numpy 的**双重身份**（2026-11-21 测试机实测）：它其实随 markitdown 的依赖链
 * 本来就在 —— `markitdown/_markitdown.py` 无条件 `import magika`，
 * `magika → onnxruntime`，`onnxruntime` 硬依赖 `numpy`。这里仍然显式点名它，是
 * **「恢复语义」**（桌面端注释原话：用户卸载后能靠这颗按钮补回），不是「安装入口语义」。
 * 真正由本按钮装进去的只有 pandas / python-dateutil / tzdata 三项。
 */
export const PY_EXTRA_PKGS = ['numpy', 'pandas', 'python-dateutil', 'tzdata']

/** 扩展包对应的导入名（python-dateutil → dateutil）。 */
export const PY_EXTRA_MODULES = ['numpy', 'pandas', 'dateutil', 'tzdata']

/**
 * 「卸载扩展包」实际卸的包 —— **刻意不含 numpy**（1.2.4 修的缺陷）。
 *
 * 为什么不能卸 numpy：onnxruntime 缺 numpy 时不是抛 Python 异常，而是**直接访问冲突
 * 崩进程**（0xC0000005，faulthandler 栈指向 onnxruntime/capi/_pybind_state.py）——
 * 连 `import markitdown` 都会段错误。测试机实测：点「卸载扩展包」把四项一起卸掉后，
 * 插件自己的工具还能用（沙箱把 magika/onnxruntime 拦成「未装」），但用户在自己脚本里
 * `import markitdown` 就崩 —— 那是**把用户的 venv 弄坏**，不是「卸载扩展包」。
 * （桌面端 setup_uninstall_python_extra 同样把 numpy 一起卸，属同一缺陷；本插件不跟。）
 */
export const PY_EXTRA_UNINSTALL_PKGS = ['pandas', 'python-dateutil', 'tzdata']

/** 释放进 bridgeDir 的文件清单 —— 与桌面端 py_bridge.rs::BRIDGE_FILES 一一对应。
 *  doc_route / oxr_client 不注册工具，但少一个就是 import 阶段直接崩。 */
const BRIDGE_FILES = [
  'bridge_entry.py',
  'utils.py',
  'markitdown_tools.py',
  'excel_tools.py',
  'docx_tools.py',
  'pptx_tools.py',
  'sandbox_tools.py',
  'env_tools.py',
  'doc_route.py',
  'oxr_client.py',
  'deepseek_ocr_client.py',
  // 用户脚本的 magika 占位（1.2.6）：桥接自己走 markitdown_tools.py 的
  // `_install_magika_stub()`，但用户手写的脚本不该被迫复制那二十行。
  // 这个模块随其余文件一起释放，再配一个指向 bridgeDir 的 `magika-stub.pth`，
  // `import magika_stub` 就在用本插件解释器的脚本里可用。见 ensureMagikaStubPth。
  'magika_stub.py',
]

const RELEASE_STAMP = '.release-version.json'
const PROVISION_STAMP = 'provision.json'

const str = (v) => (typeof v === 'string' ? v.trim() : '')

// ---------------------------------------------------------------------------
// 目录解析

/**
 * 解析桥接数据目录与 venv 目录。默认都落在 DSH_HOME 下（任务约定）；
 * DSH_HOME 取不到时退到 ~/.dsh。config.bridgeDir / config.venvDir 可覆盖。
 */
export function resolveDirs(config = {}) {
  const home = str(process.env.DSH_HOME) || path.join(os.homedir(), '.dsh')
  const bridgeDir = str(config.bridgeDir) || path.join(home, 'py-bridge-office-tools')
  const venvDir = str(config.venvDir) || path.join(home, 'py-venv-office-tools')
  return { home, bridgeDir, venvDir }
}

// ---------------------------------------------------------------------------
// 释放 .py

/**
 * 幂等释放 py-bridge/*.py：版本戳一致且 12 个文件俱在 → 跳过；否则全量覆盖拷贝。
 * 来源是随包发布的 py-bridge/（package.json files 已包含），不是任何运行期产物。
 */
export function releaseBridgeSources(bridgeDir, version) {
  const srcDir = path.join(PKG_ROOT, 'py-bridge')
  if (!existsSync(path.join(srcDir, 'bridge_entry.py'))) {
    throw new Error(`随包桥接代码缺失：${srcDir}（安装包不完整？）`)
  }
  mkdirSync(bridgeDir, { recursive: true })
  const stampFile = path.join(bridgeDir, RELEASE_STAMP)
  const allExist = BRIDGE_FILES.every((f) => existsSync(path.join(bridgeDir, f)))
  let stamped = false
  try {
    stamped = JSON.parse(readFileSync(stampFile, 'utf8')).version === version
  } catch { /* 没有戳 = 需要释放 */ }
  if (allExist && stamped) return { copied: 0, skipped: BRIDGE_FILES.length, dir: bridgeDir }
  for (const f of BRIDGE_FILES) {
    copyFileSync(path.join(srcDir, f), path.join(bridgeDir, f))
  }
  writeFileSync(stampFile, JSON.stringify({ version, at: new Date().toISOString() }, null, 2))
  return { copied: BRIDGE_FILES.length, skipped: 0, dir: bridgeDir }
}

// ---------------------------------------------------------------------------
// 子进程工具

/**
 * 跑一条命令，按行收集 stdout+stderr（去空行，滚动保留尾部 400 行）。
 * 返回 { code, tail, lines }；spawn 失败 / 超时（杀进程）也 resolve，不 reject ——
 * 调用方据 code 与 tail 组织错误信息。
 */
export function runCapture(program, args, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 60_000
  return new Promise((resolve) => {
    const lines = []
    let child = null
    let done = false
    const finish = (code, err) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({
        code,
        tail: (err ? [err] : []).concat(lines.slice(-15)).join('\n'),
        lines,
      })
    }
    const timer = setTimeout(() => {
      try { child?.kill() } catch { /* 已死就算了 */ }
      finish(-1, `超时（${Math.round(timeoutMs / 1000)}s），进程已终止`)
    }, timeoutMs)
    try {
      child = spawn(program, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: opts.cwd,
        env: opts.env,
      })
    } catch (e) {
      finish(-1, `spawn 失败：${e.message}`)
      return
    }
    opts.onSpawn?.(child)
    const feed = (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        const s = line.trim()
        if (!s) continue
        lines.push(s)
        if (lines.length > 400) lines.shift()
        opts.onLine?.(s)
      }
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', feed)
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', feed)
    child.on('error', (e) => finish(-1, `spawn error：${e.message}`))
    child.on('exit', (code) => finish(code ?? -1, null))
  })
}

// ---------------------------------------------------------------------------
// Python 探测

/** 从 `Python 3.14.7` 一类输出里解析 [major, minor, patch]；解析不出返回 null。 */
export function parsePythonVersion(out) {
  const line = String(out).split(/\r?\n/).map((s) => s.trim()).find(Boolean) || ''
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(line)
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3] || 0)]
}

const atLeastMin = (v) => Array.isArray(v) && (
  v[0] > PYTHON_MIN[0] ||
  (v[0] === PYTHON_MIN[0] && (v[1] > PYTHON_MIN[1] ||
    (v[1] === PYTHON_MIN[1] && (v[2] || 0) >= PYTHON_MIN[2])))
)

/** Microsoft Store 执行别名（WindowsApps）是「文件在但点开会去商店」的假解释器；
 *  与桌面端 usable_python_file 同一套双保险：路径排除 + 非零字节。 */
function usablePythonFile(p) {
  if (!existsSync(p)) return false
  try {
    if (!statSync(p).isFile() || statSync(p).size === 0) return false
  } catch { return false }
  if (process.platform === 'win32' && p.toLowerCase().includes('\\windowsapps\\')) return false
  return true
}

/** venv 的解释器路径（Windows Scripts\python.exe，其余 bin/python）。 */
export function venvInterpreterPath(venvDir) {
  if (!venvDir) return null
  return process.platform === 'win32'
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python')
}

/** 跑一次 `<候选> --version`（带前缀参数），版本 ≥3.10 才算数。 */
async function checkCandidate(program, prefix, tried) {
  if (!usablePythonFile(program)) {
    tried.push(`${program}（文件不存在或不可用）`)
    return null
  }
  const r = await runCapture(program, [...prefix, '--version'], { timeoutMs: 15_000 })
  const v = parsePythonVersion(r.lines.join('\n'))
  if (!v) {
    tried.push(`${program}${prefix.join(' ')}（读不出版本：${(r.lines[0] || '无输出').slice(0, 80)}）`)
    return null
  }
  if (!atLeastMin(v)) {
    tried.push(`${program}（版本 ${v.join('.')} < 3.10）`)
    return null
  }
  return { program, prefix, version: v.join('.') }
}

/** PATH 里的候选（按 PATH 顺序收**全部**命中 —— 桌面端 where_all 的教训：
 *  只取第一个会让排在 WindowsApps 别名后面的真实解释器整个丢掉）。 */
function pathCandidates() {
  const names = process.platform === 'win32' ? ['python.exe', 'python3.exe'] : ['python3', 'python']
  const out = []
  const seen = new Set()
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    for (const name of names) {
      const p = path.join(dir, name)
      const key = p.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      if (usablePythonFile(p)) out.push(p)
    }
  }
  return out
}

/** 常见安装根下的 Python 目录（%LOCALAPPDATA%\Programs\Python\Python3xx 等）。
 *  排序同桌面端：目录名长的优先（Python314 排在 Python39 前）。
 *  `extraDirs`：用户设置过的自定义安装位置（TargetDir 的语义是**最终目录**，
 *  python.exe 就在其下）—— 排在最前，装完立刻探测得到，不依赖 PATH 刷新。 */
function installRootCandidates(tried, extraDirs = []) {
  if (process.platform !== 'win32') return []
  const roots = []
  if (process.env.LOCALAPPDATA) roots.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Python'))
  if (process.env.ProgramFiles) roots.push(process.env.ProgramFiles)
  if (process.env['ProgramFiles(x86)']) roots.push(process.env['ProgramFiles(x86)'])
  const out = []
  for (const d of extraDirs) {
    if (d) out.push(path.join(d, 'python.exe'))
  }
  for (const root of roots) {
    let entries = []
    try { entries = readdirSync(root, { withFileTypes: true }) } catch { continue }
    const dirs = entries
      .filter((e) => e.isDirectory() && /^python/i.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => (b.length - a.length) || (b > a ? 1 : b < a ? -1 : 0))
    for (const d of dirs) out.push(path.join(root, d, 'python.exe'))
  }
  if (out.length) tried.push(`常见安装根（${roots.join(' | ')}）下 ${out.length} 个候选`)
  return out
}

/**
 * 解析「基础解释器」（还没有 venv 时用它建 venv；显式指定时直接作为目标）。
 * 优先级：
 *   ① config.pythonPath（cordis.patch.yml 里显式指定 —— 指定后**不再探测**，
 *      不可用就直接报错，绝不静默换一个：用户指定了什么就用什么）；
 *   ② 环境变量 DSH_PYTHON（同样视为显式覆盖）；
 *   ③ PATH 里的 python/python3（全部命中逐个验证）；
 *   ④ Windows：py 启动器（`py -3`）；
 *   ⑤ Windows：常见安装根下的 Python3xx 目录。
 * 失败时抛错，错误信息**列出找过的所有地方**（可行动）。
 */
export async function resolveInterpreter(opts = {}) {
  const log = opts.log ?? (() => {})
  const tried = []
  const explicit = str(opts.pythonPath) || str(process.env.DSH_PYTHON)
  if (explicit) {
    const source = str(opts.pythonPath) ? 'config.pythonPath' : '环境变量 DSH_PYTHON'
    const hit = await checkCandidate(explicit, [], tried)
    if (hit) {
      log('INFO', `使用显式指定的解释器（${source}）：${hit.program}（Python ${hit.version}）`)
      return hit
    }
    throw new Error(
      `显式指定的解释器不可用（${source}）。Searched:\n  ${explicit}\n` +
        `请修正该路径，或清空它让插件自动探测（≥3.10）。`,
    )
  }

  for (const p of pathCandidates()) {
    const hit = await checkCandidate(p, [], tried)
    if (hit) return hit
  }
  tried.push('PATH 里的 python/python3（无 ≥3.10 命中）')

  if (process.platform === 'win32') {
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      if (!dir) continue
      const py = path.join(dir, 'py.exe')
      if (usablePythonFile(py)) {
        const hit = await checkCandidate(py, ['-3'], tried)
        if (hit) return hit
      }
    }
    tried.push('py 启动器（py -3）')

    for (const p of installRootCandidates(tried, opts.installDir ? [opts.installDir] : [])) {
      const hit = await checkCandidate(p, [], tried)
      if (hit) return hit
    }
  }

  throw new Error(
    `没有找到可用的 Python ≥3.10。找过：\n  ${tried.join('\n  ')}\n` +
      `请在插件设置页点「安装 Python」自动安装官方 Python（可先填「安装位置」，留空 = 官方默认），` +
      `或自行安装 ≥3.10（https://www.python.org/downloads/）` +
      `，或在插件配置（cordis.patch.yml 的 pythonPath）里显式指定解释器路径。`,
  )
}

// ---------------------------------------------------------------------------
// Python 本体安装（2026-11-18，用户拍板：与桌面端「基本安装」行为一致 ——
// 系统有 ≥3.10 就跳过复用，没有就自动装官方 Python，而不是甩一句「请自行安装」）
//
// 移植 DSH-Desktop process.rs::install_python_verified 的六步与全部安全纪律：
//   ① 最新稳定版：python.org 下载页上那句 `Download Python X.Y.Z`（拿不到用兜底版本）；
//   ② 官方发布页取**这个文件**的 SHA-256 —— 取不到就中止，绝不无校验安装；
//   ③ 下载 `https://www.python.org/ftp/python/<版本>/<安装包>`（真实 python.org，不走代理）；
//   ④ 体积粗筛 + SHA-256 严格比对（不一致中止，不重试不降级）；
//   ⑤ 官方安装程序 `/passive InstallAllUsers=0 PrependPath=1 Include_test=0`
//      —— per-user 静默安装、不弹 UAC，进度窗口可见（桌面端同款参数）；
//   ⑥ 装完重新探测（默认落点在 LOCALAPPDATA 的常见安装根里，roots 扫描直接命中，
//      不依赖本进程 PATH 刷新）。
// 触发条件刻意收窄：只有「自动探测失败」**且没有显式指定**才装 —— 用户显式指定的
// 解释器坏了要报错换配置，绝不静默装一个新的顶替（桌面端同一纪律）。

/**
 * 「Python 安装位置」校验 —— 桌面端 config.rs::validate_python_install_dir 的逐条移植
 * （2026-11-18）。返回规范化后的绝对路径；空/纯空白 → ''（= 官方默认 per-user 位置，
 * 这不是错误）。不合法抛 Error，消息就是给人看的拒绝理由。
 *
 * 规则（与桌面端同源，改动前对照 config.rs:598-735）：
 *   - 必须是盘符绝对路径（`D:\x`），UNC 与 `\\?\` 前缀拒绝；不允许 `..` 段；
 *   - 驱动器根拒绝（`D:\` 会把解释器直接撒进盘根）；
 *   - Windows 非法字符（控制字符、`< > " | ? *`）与盘符位以外的 `:` 拒绝；
 *   - 长度 ≤200（标准库、Lib\site-packages 在它下面还要建好几层）；
 *   - 盘符必须真实存在（否则安装器吐一个和路径无关的错误码）；
 *   - `Windows` / `ProgramData` 连同子树拒绝；
 *   - **`Program Files` 整棵树拒绝**（比通用规则严：本安装走 InstallAllUsers=0 不提权，
 *     根本写不进去，报错发生在下载与校验**之后**，症状还指错原因——提前拦）；
 *   - 目标已存在但不是文件夹 → 拒绝。
 */
export function validatePythonInstallDir(raw) {
  const field = 'Python 安装位置'
  const trimmed = str(raw)
  if (!trimmed) return ''
  if (trimmed.length > 200) {
    throw new Error(`${field}过长（${trimmed.length} 字符，上限 200）：标准库与 site-packages 在它下面还要建好几层。`)
  }
  // 盘符绝对路径；顺带挡掉 UNC（`\\…`）与 `\\?\` 前缀
  if (!/^[A-Za-z]:[\\/]/.test(trimmed)) {
    throw new Error(`${field}必须是带盘符的绝对路径（如 D:\\Dev\\Python），不支持 UNC 或相对路径：${trimmed}`)
  }
  // 非法字符：控制字符 + Windows 保留 + 盘符位以外的冒号
  for (let i = 0; i < trimmed.length; i += 1) {
    const c = trimmed[i]
    if (c.charCodeAt(0) < 32 || '<>|"?*'.includes(c) || (c === ':' && i !== 1)) {
      throw new Error(`${field}含非法字符（${JSON.stringify(c)}）：${trimmed}`)
    }
  }
  // 分段规范化：反斜杠统一、折叠连续分隔符、去 `.` 段、拒 `..` 段、去尾部分隔符
  const parts = []
  for (const seg of trimmed.split(/[\\/]+/)) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') throw new Error(`${field}不允许上级段（..）：${trimmed}`)
    parts.push(seg)
  }
  const drive = parts[0].toUpperCase() // "C:"
  const rest = parts.slice(1)
  if (rest.length === 0) throw new Error(`${field}不能是驱动器根（${drive}\\）：那会把解释器直接撒进盘根。`)
  const norm = `${drive}\\${rest.join('\\')}`
  // 盘符存在性
  if (!existsSync(`${drive}\\`)) {
    throw new Error(`${field}所在盘符不存在：${drive}\\（${norm}）`)
  }
  const lower = norm.toLowerCase()
  const under = (p, root) => p === root || p.startsWith(root.endsWith('\\') ? root : `${root}\\`)
  // 系统目录：Windows / ProgramData（env + 兜底常量，桌面端同款两层）
  const sysRoots = []
  for (const v of ['SystemRoot', 'windir', 'ProgramData']) {
    if (process.env[v]) sysRoots.push(process.env[v].toLowerCase())
  }
  sysRoots.push('c:\\windows', 'c:\\programdata')
  for (const root of sysRoots) {
    if (under(lower, root)) {
      throw new Error(`${field}不能位于系统目录（Windows / ProgramData）之下：${norm}`)
    }
  }
  // Program Files 整棵树（Python 特有的加码，理由见函数头注释）
  const pfRoots = []
  for (const v of ['ProgramFiles', 'ProgramFiles(x86)']) {
    if (process.env[v]) pfRoots.push(process.env[v].toLowerCase())
  }
  pfRoots.push('c:\\program files', 'c:\\program files (x86)')
  for (const root of pfRoots) {
    if (under(lower, root)) {
      throw new Error(`${field}不能位于 Program Files 之下：本安装不提权（InstallAllUsers=0），写不进那里，而且报错会发生在下载与校验之后、原因还不好懂。请换普通目录（如 D:\\Dev\\Python）或留空用官方默认。`)
    }
  }
  // 已存在但不是文件夹
  if (existsSync(norm) && !statSync(norm).isDirectory()) {
    throw new Error(`${field}的位置被一个同名文件占用：${norm}`)
  }
  return norm
}

/** python.org 下载页（版本号来源）与兜底版本（与桌面端 detect.rs 一致）。 */
export const PYTHON_DOWNLOADS_PAGE = 'https://www.python.org/downloads/'
export const PYTHON_FALLBACK_VERSION = '3.14.7'

/**
 * 工具链支持的 Python 上限：3.14（1.2.0，测试机实测钉死）。
 * markitdown 0.1.x 的 Requires-Python = `<3.15,>=3.10`（本机 0.1.9 元数据核实；
 * 桌面端 detect.rs 的 PYTHON_MIN 注释同源）。装上 3.15+ 后 pip 只能解到
 * **markitdown 0.0.2** —— extras 拆分之前的老打包，元数据把 pandas / python-dateutil /
 * tzdata / azure / openai / 音频一整套全带进来，「基本安装不碰扩展包」的桌面端边界
 * 被无声打穿（1.1.9 测试机实测：pip 日志里 pandas-3.1.1 就这么来的），
 * 且转换链跑在一个桌面端从未验证过的旧版本上。
 * 所以自动安装**不越过这个上限**：最新稳定版超了就装 3.14 的补丁版。
 */
export const PY_TOOLCHAIN_MAX_MINOR = 14

/**
 * 选安装版本（纯函数，selftest 钉住）：latest 在 3.10~3.14 内 → 用它；
 * 3.15+ / 4.x → 回退 PYTHON_FALLBACK_VERSION（3.14.7，桌面端同源兜底，
 * 是已验证 3.14 系列的补丁号 —— 3.14.8 发布时桌面端更新兜底，这里跟着同源走）。
 */
export function pickInstallerVersion(latest) {
  const p = String(latest).split('.').map(Number)
  if (!Number.isFinite(p[0])) return PYTHON_FALLBACK_VERSION
  const over = p[0] > 3 || (p[0] === 3 && Number.isFinite(p[1]) && p[1] > PY_TOOLCHAIN_MAX_MINOR)
  return over ? PYTHON_FALLBACK_VERSION : String(latest)
}

/** 安装包体积粗筛（防截断、防把 HTML 错误页当安装包）；真正的判断是哈希比对。 */
const PY_INSTALLER_MIN_BYTES = 5 * 1024 * 1024
const PY_INSTALLER_MAX_BYTES = 250 * 1024 * 1024

/** 版本号白名单（桌面端 is_safe_python_version 同尺度）：纯数字分段、至少两段。
 *  版本串会拼进 URL 与落盘文件名，必须挡住 `..`、空段与任何路径片段。 */
export function isSafePythonVersion(v) {
  if (typeof v !== 'string') return false
  const parts = v.split('.')
  return parts.length >= 2 && parts.every((p) => p.length > 0 && /^\d+$/.test(p))
}

/** 本机架构对应的安装包后缀（桌面端 python_installer_arch 同映射；认不出就拒装）。 */
function pythonInstallerArch() {
  if (process.arch === 'x64') return 'amd64'
  if (process.arch === 'arm64') return 'arm64'
  return ''
}

export function pythonInstallerFileName(version) {
  const arch = pythonInstallerArch()
  return arch ? `python-${version}-${arch}.exe` : `python-${version}.exe`
}

export function pythonInstallerUrl(version) {
  return `https://www.python.org/ftp/python/${version}/${pythonInstallerFileName(version)}`
}

/** 发布页：版本号去点（python-3147），与 python.org 的链接形式一致。 */
export function pythonReleasePageUrl(version) {
  return `https://www.python.org/downloads/release/python-${version.replace(/\./g, '')}/`
}

/** 下载页 HTML 里找 `Download Python X.Y.Z`（首屏按钮），返回版本号；找不到 null。 */
export function findPythonVersionInDownloadsPage(html) {
  const MARKER = 'Download Python '
  let from = 0
  for (;;) {
    const rel = html.indexOf(MARKER, from)
    if (rel === -1) return null
    const m = /^(\d+(?:\.\d+)+)/.exec(html.slice(rel + MARKER.length))
    if (m && isSafePythonVersion(m[1])) return m[1]
    from = rel + MARKER.length
  }
}

/**
 * 标签是否行内（不该产生文本边界）—— 名单与桌面端 is_inline_html_tag 逐字一致。
 * 只列「纯排版」标签：它们要么出现在文本内部，要么**就长在校验和中间**（wbr）。
 */
const INLINE_HTML_TAGS = new Set([
  'wbr', 'span', 'code', 'b', 'i', 'em', 'strong', 'u', 's', 'small', 'sub', 'sup',
  'font', 'tt', 'kbd', 'samp', 'var', 'cite', 'q', 'abbr', 'time', 'mark', 'big',
])

function isInlineHtmlTag(tag) {
  const m = /^[\s/]*([A-Za-z0-9]+)/.exec(tag)
  return !!m && INLINE_HTML_TAGS.has(m[1].toLowerCase())
}

/**
 * 剥标签，按桌面端 strip_html_tags 的同一规则：结构标签（td/tr/div/…及一切不认识
 * 的）换成**空格**，行内标签（wbr/span/…）**直接消失**。
 * 两条事故线桌面端都踩过（注释原话）：全替空串会让文件名 `…amd64.exe` 的词尾 `e`
 * 与隔壁格 63 位的短串粘成恰好 64 位、被当成哈希接受；全替空格则会把 python.org
 * 用 `<wbr>` 切碎的校验和永远拼不回。
 */
export function stripHtmlTags(s) {
  let out = ''
  let inTag = false
  let tag = ''
  for (const c of s) {
    if (c === '<') { inTag = true; tag = '' }
    else if (c === '>' && inTag) {
      inTag = false
      if (!isInlineHtmlTag(tag)) out += ' '
    } else if (inTag) tag += c
    else out += c
  }
  return out
}

/**
 * 发布页 HTML 里取 file_name **所在表格行**的 64 位十六进制（小写）。
 * 规则照抄桌面端 extract_sha256_for_file 的保守纪律：
 *   - 只在 `<tr …>…</tr>` 行内认（正文里提到同名文件不算 —— 早期实现会取到隔壁行
 *     的哈希，比对必然失败，还报成「下载可能被篡改」）；
 *   - 行内先剥标签再找：python.org 把校验和切成两段 `<span class="checksum-half">`、
 *     每 16 位插一个 `<wbr>`，原始 HTML 里根本没有连续的 64 位；
 *   - 只接受恰好 64 位（前后不能再接十六进制字符）：短了不是 SHA-256，长了属于别的东西。
 */
export function extractSha256ForFile(html, fileName) {
  let idx = html.indexOf(fileName)
  while (idx !== -1) {
    const before = html.slice(0, idx)
    const open = before.lastIndexOf('<tr')
    if (open !== -1) {
      const close = before.lastIndexOf('</tr>')
      if (close <= open) {
        const rest = html.slice(idx)
        const end = rest.indexOf('</tr>')
        if (end !== -1) {
          const plain = stripHtmlTags(rest.slice(0, end))
          const m = /(?:^|[^0-9a-fA-F])([0-9a-fA-F]{64})(?:[^0-9a-fA-F]|$)/.exec(plain)
          if (m) return m[1].toLowerCase()
        }
      }
    }
    idx = html.indexOf(fileName, idx + fileName.length)
  }
  return null
}

async function fetchText(url, timeoutMs = 60_000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`HTTP ${res.status}（${url}）`)
  return res.text()
}

/**
 * 错误链展开（1.1.8，测试机实测：下载失败只显示「Failed: terminated」——
 * undici 的 TypeError.message 就这俩词，真正的成因（ECONNRESET / TimeoutError /
 * socket hang up）全在 cause 里被吞了，用户「原因不明」）。
 * 沿 cause 链最多取 4 层，每层 message + code，用 ← 连接。
 */
export function describeError(e) {
  const parts = []
  let cur = e
  for (let i = 0; i < 4 && cur; i += 1) {
    const msg = (cur.message || String(cur)).trim()
    parts.push(msg + (cur.code ? ` [${cur.code}]` : ''))
    cur = cur.cause
  }
  return parts.join(' ← ')
}

/**
 * `bytes 2097152-27443000/27443001` → 27443001；认不出返回 0。
 * 断点续传时 content-length 只是**本段**长度，总大小要从 content-range 取。
 */
export function parseContentRangeTotal(header) {
  const m = /\/(\d+)\s*$/.exec(String(header ?? ''))
  return m ? Number(m[1]) : 0
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 下载安装包到 dest：**断点续传 + 最多 4 次尝试**（2026-11-19 测试机实测：
 * 一次直下 27MB 被掐断，报「terminated」，全部白下 —— python.org 是海外 CDN，
 * 慢链路中断是常态而非异常；桌面端对 874MB 的 OnlyOffice 包走 curl 断点续传 +
 * 10 次尝试（office.rs::download_installer「中途停摆是常态」），这里对齐同纪律）。
 *
 * 每轮：本地已有 N 字节 → `Range: bytes=N-` → 206 追加 / 200（服务器不支持 Range）
 * 清空重来 / 416（本地已到全长）删掉重来。每 ~2MB 报一次累计进度（进度必须可见，
 * 1.1.4 的用户反馈）。失败：已下到的字节**留在盘上**，下一轮接着下；
 * 错误信息带 cause 链（describeError）与已下量。
 * 返回最终字节数。调用方负责体积粗筛与 SHA-256 —— 续传拼接坏没坏，哈希说了算。
 */
export async function downloadInstallerResumable(url, dest, log = () => {}, opts = {}) {
  const attempts = opts.attempts ?? 4
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000
  const backoffMs = opts.backoffMs ?? 5_000
  const mb = (n) => (n / 1048576).toFixed(1)
  let lastErr = ''
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let have = existsSync(dest) ? statSync(dest).size : 0
    try {
      const res = await fetch(url, {
        headers: have > 0 ? { range: `bytes=${have}-` } : {},
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (res.status === 416 && have > 0) {
        // 本地比服务器说的还长：多半是上次写坏/上游换文件 —— 删掉整轮重来
        log('WARN', `本地已有 ${mb(have)} MB 但服务器不接受续传（416），清空重来`)
        rmSync(dest, { force: true })
        have = 0
        continue
      }
      if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`)
      if (have > 0 && res.status === 200) {
        // 有 Range 却回 200 = 不支持续传，从头覆盖
        log('WARN', '服务器不支持断点续传（回 200），本轮从头下载')
        rmSync(dest, { force: true })
        have = 0
      }
      const total = parseContentRangeTotal(res.headers.get('content-range'))
        || have + (Number(res.headers.get('content-length')) || 0)
      let got = have
      let lastReport = have
      for await (const c of res.body) {
        appendFileSync(dest, c)
        got += c.length
        if (got - lastReport >= 2 * 1024 * 1024) {
          lastReport = got
          log('INFO', `已下载 ${mb(got)}${total ? ` / ${mb(total)}` : ''} MB`)
        }
      }
      return got
    } catch (e) {
      lastErr = describeError(e)
      const partial = existsSync(dest) ? statSync(dest).size : 0
      if (attempt < attempts) {
        log('WARN', `下载中断（${lastErr}），已下到 ${mb(partial)} MB —— ${Math.round(backoffMs * attempt / 1000)}s 后断点续传（第 ${attempt + 1}/${attempts} 次尝试）`)
        await sleep(backoffMs * attempt)
      } else {
        throw new Error(
          `下载失败（${attempts} 次尝试后）：${lastErr}。` +
          (partial > 0 ? `已保留 ${mb(partial)} MB，重试会从断点继续。` : '') +
          `也可以手动下载安装包：${PYTHON_DOWNLOADS_PAGE}`,
        )
      }
    }
  }
  throw new Error(`下载失败：${lastErr || '未知原因'}`)
}

// ---------------------------------------------------------------------------
// Python 安装包缓存（2026-11-19，用户要求：安装包应当缓存，别每次重下）
//
// 事实核对（用户问「Desktop 的 python 基本安装把包都存到哪里了」，逐处查证）：
//   · **桌面端的 Python 安装包不缓存** —— process.rs::install_python_verified 下载到
//     create_private_temp_dir("py")（%TEMP%\dsh-py-setup-*），跑完安装器立刻
//     remove_file(dest) + remove_dir_all(dir)。重装 = 重下一次。
//   · **但桌面端确实有跨运行缓存的同类范例**：OnlyOffice 安装包（office.rs）
//     缓存在 `npm_cache_dir` 下（用户本机实地确认：D:\Programs\npm-cache\dsh-office\
//     onlyoffice-documentserver.exe，873.77 MB）。它的三条纪律本模块照抄：
//     ① 缓存判据 = **字节数 + SHA-256 双对**，命中即「已验过」，不放宽任何校验；
//     ② 先写 `.partial` 再改名 —— 半份文件不会被下一次当成命中；
//     ③ 缓存位置跟着用户配的「缓存位置」走，不强塞系统盘。
//
// 本模块的判据设计（Python 版与 OnlyOffice 版有一处必要差别）：
//   OnlyOffice 的期望 SHA-256 是**编译期常量**；Python 安装包的期望哈希必须联网
//   从官方发布页取（取不到就中止安装 —— 这条纪律不动）。所以缓存的判据不能是
//   「对某个固定常量」，只能是「**对本次联网取到的官方哈希**」：
//     · 缓存命中 = 本地文件的 SHA-256 == 官方发布页上的 SHA-256（同一版本）；
//     · 命中判据用**同版本 + 同哈希**双重比对，哈希不符就地丢弃重下，绝不将就。
//   缓存命中后仍然走一遍「体积粗筛 + 哈希比对」——命中即等于「已验过」，
//   但校验代码只有一份，不因命中而跳过（OnlyOffice 同款纪律）。
//
// 缓存目录（2026-11-19 用户第二轮修正：**不放 DSH_HOME**——「清理磁盘会很麻烦」；
// 改成像 OnlyOffice 那样放到 npm 缓存目录旁边）：
//   ① 配置项 installerCacheDir 显式指定优先（= 桌面端 npm_cache_dir 的地位）；
//   ② 否则问 npm 自己：`npm config get cache` —— 桌面端 detect.rs::npm_effective_cache_dir
//     的理由原样成立：光解析 ~/.npmrc 看不见**环境变量与项目级 .npmrc 的覆盖**，
//     问 npm 拿到的才是它实际在用的位置。取值规则照抄 pick_path_line（末行、
//     不以 "npm " 开头、认绝对路径），认不出返回 null，绝不猜；
//   ③ 问不到（npm 缺失/超时）回落 Windows 默认 %LOCALAPPDATA%\npm-cache（桌面同款兜底）。
//   最终位置 = <缓存根>\dsh-python\ —— 子目录与 npm 自己的 _cacache 分开
//   （office.rs 的 dsh-office\ 同思路），删整个 npm-cache 时顺带清掉，不新增游离目录。

/** 缓存文件名的后缀元数据（记版本与哈希，便于排查与清理）。 */
const CACHE_META_SUFFIX = '.meta.json'

/**
 * `npm config get cache` 输出的取值规则 —— 桌面端 detect.rs::pick_path_line 逐条移植：
 * 从**最后一行**往前找第一条「非空、不以 `npm ` 开头、是绝对路径」的行
 * （npm 的告警/日志行 `npm warn …` 永远不会长这样；`undefined` 不是路径也被挡）。
 * Windows 上额外要求含 `:`（盘符），与 Rust 版语义一致；认不出返回 null（不猜）。
 */
export function pickPathLine(out) {
  const lines = String(out).split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const l = lines[i]
    if (l.startsWith('npm ')) continue
    if (process.platform === 'win32' && !l.includes(':')) continue
    if (path.isAbsolute(l)) return l
  }
  return null
}

/** PATH 上的 npm 命令（Windows 优先 npm.cmd —— 裸 `npm` 在 PowerShell 策略下可能是 .ps1）。 */
function findNpmCmd() {
  const names = process.platform === 'win32' ? ['npm.cmd', 'npm.exe'] : ['npm']
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    for (const name of names) {
      const p = path.join(dir, name)
      try {
        if (statSync(p).isFile()) return p
      } catch { /* 不在这里，试下一个 */ }
    }
  }
  return null
}

/** 问 npm 结果的进程内记忆（问一次就够了：npm 配置在一次运行里不会自己变，桌面端按进程缓存同源）。 */
let npmCacheDirMemo = null

/**
 * 问 `npm config get cache` 并取路径行。为什么单独写而不用 runCapture：Windows 上
 * 找到的是 `npm.cmd`，Node ≥18.20/22.3 起**拒绝无 shell spawn 批处理**
 * （CVE-2024-27980 的 EINVAL）——裸 spawn 会把「能用的 npm」误报成「npm 不可用」，
 * 缓存就静默落错地方（1.1.6 移植时实测抓到）。而 shell:true 配 program+args 数组
 * 又触发 DEP0190 告警（参数只拼接不转义）；这里除 npm 路径（来自 PATH 扫描）外
 * 全是代码常量，所以拼**引号包裹的整条命令字符串**走 shell —— 引号是 cmd 认
 * 含空格单条路径的标准方式，没有用户输入注入面。
 * 任何失败（spawn 错误/超时/输出认不出）resolve(null)，由调用方落兜底。
 */
function askNpmCacheDir(npmPath) {
  return new Promise((resolve) => {
    let child = null
    let settled = false
    const finish = (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v) } }
    const timer = setTimeout(() => { try { child?.kill() } catch { /* 已死 */ } finish(null) }, 15_000)
    try {
      child = spawn(`"${npmPath}" config get cache`, {
        shell: true,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch { finish(null); return }
    let out = ''
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (d) => { out += d })
    child.on('error', () => finish(null))
    child.on('exit', () => finish(pickPathLine(out)))
  })
}

/**
 * 本机实际生效的 npm 缓存目录（含环境变量 / 项目级 .npmrc 的覆盖 —— 所以必须问 npm）。
 * 问不到回落 %LOCALAPPDATA%\npm-cache；连这个都没有（理论上到不了）→ homedir。
 */
export async function npmEffectiveCacheDir() {
  if (npmCacheDirMemo) return npmCacheDirMemo
  const npm = findNpmCmd()
  if (npm) {
    const got = await askNpmCacheDir(npm)
    if (got) {
      npmCacheDirMemo = got
      return got
    }
  }
  const la = process.env.LOCALAPPDATA
  npmCacheDirMemo = la ? path.join(la, 'npm-cache') : path.join(os.homedir(), '.npm-cache')
  return npmCacheDirMemo
}

/** 测试/热改配置用：丢掉「问 npm」的记忆。 */
export function resetNpmCacheDirMemo() { npmCacheDirMemo = null }

/**
 * 安装包缓存目录。opts 里三个键按优先级：
 *   cacheDir（调用方已解析的显式值）> installerCacheDir（插件配置项）> 问 npm 的默认链。
 * 默认结果 = <npm 缓存根>\dsh-python\（与 OnlyOffice 的 <npm 缓存根>\dsh-office\ 同构）。
 */
export async function resolveInstallerCacheDir(opts = {}) {
  const custom = str(opts.cacheDir) || str(opts.installerCacheDir)
  if (custom) return custom
  return path.join(await npmEffectiveCacheDir(), 'dsh-python')
}

/** 某个版本 + 某个哈希对应的缓存文件路径。 */
export function installerCachePath(cacheDir, fileName, sha256) {
  const stem = fileName.replace(/\.[^.]+$/, '')
  const ext = fileName.slice(stem.length)
  const tag = sha256.slice(0, 16).toLowerCase()
  return path.join(cacheDir, `${stem}.${tag}${ext}`)
}

/**
 * 缓存命中判据：文件在 + 体积合理 + SHA-256 与**官方哈希**一致。
 * 返回 { hit, path, bytes, actual } —— hit=false 时 actual 可能是 undefined。
 * 哈希对不上**就地删掉**坏缓存（宁可重下一次，也不拿一个来源不明的 exe 去装）。
 */
export function checkInstallerCache(cacheFile, expectedSha256) {
  const out = { hit: false, path: cacheFile, bytes: 0, actual: '', removed: false }
  if (!expectedSha256) return out
  let size = 0
  try {
    const st = statSync(cacheFile)
    if (!st.isFile()) return out
    size = st.size
  } catch {
    return out
  }
  if (size < PY_INSTALLER_MIN_BYTES || size > PY_INSTALLER_MAX_BYTES) {
    // 体积不对 = 半份文件或被改过：清掉，别再留着占地方
    try { rmSync(cacheFile, { force: true }); out.removed = true } catch { /* 删不掉就忽略 */ }
    return out
  }
  const actual = sha256OfFile(cacheFile)
  if (!actual || actual !== expectedSha256.toLowerCase()) {
    try { rmSync(cacheFile, { force: true }); out.removed = true } catch { /* 删不掉就忽略 */ }
    return out
  }
  out.hit = true
  out.bytes = size
  out.actual = actual
  return out
}

/**
 * 把校验通过的安装包存进缓存：先复制到 `<缓存文件>.partial` 再改名 ——
 * 半份文件不会被下一次当成命中（office.rs::cache_installer 同款纪律；
 * 命中另有 SHA-256 判据，这里只是双保险）。然后写 .meta.json 元数据。
 * `installerFile` = 本轮临时目录里已校验过的安装包。
 */
export function storeInstallerCache(cacheFile, installerFile) {
  mkdirSync(path.dirname(cacheFile), { recursive: true })
  const tmp = cacheFile + '.partial'
  try { rmSync(tmp, { force: true }) } catch { /* 不存在最好 */ }
  copyFileSync(installerFile, tmp)
  rmSync(cacheFile, { force: true }) // 同哈希旧文件在 = 已命中过，覆盖无信息损失
  renameSync(tmp, cacheFile)
  const bytes = statSync(cacheFile).size
  try {
    const metaFile = cacheFile + CACHE_META_SUFFIX
    writeFileSync(metaFile, JSON.stringify({
      file: path.basename(cacheFile),
      bytes,
      sha256: sha256OfFile(cacheFile),
      at: new Date().toISOString(),
    }, null, 2), 'utf8')
  } catch { /* 元数据写不上不影响缓存本体 */ }
  return bytes
}

/** 算文件 SHA-256（小文件，一次读进内存；安装包 ~30MB，可接受）。 */
export function sha256OfFile(file) {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex')
  } catch {
    return ''
  }
}

/**
 * 自动安装官方 Python（per-user 静默）。成功返回安装的版本号；失败抛错，
 * 错误信息带「找过/试过什么 + python.org 手动下载页」，可行动。
 *
 * `installDir`：用户在设置页填的「Python 安装位置」（validatePythonInstallDir
 * 的规范化输出；'' = 官方默认）。以 `TargetDir=` 交给官方安装程序 —— 与桌面端
 * 同一参数。**校验不通过就中止，绝不静默回落到默认位置**（填 D 盘却装进 C 盘
 * 是桌面端修过的同款事故）。
 *
 * `opts`：可选。`opts.installerCacheDir`（或 `opts.cacheDir`）显式指定安装包缓存
 * 目录；留空 = 问 npm 的实际缓存根拼 `dsh-python\`（见 resolveInstallerCacheDir，
 * 与桌面端 OnlyOffice 的 `<npm 缓存根>\dsh-office\` 同构，刻意**不放 DSH_HOME**）。
 * 缓存命中则跳过下载（判据 = 本地 SHA-256 == 本次联网取到的官方哈希）。
 */
export async function installPythonOfficial(log = () => {}, installDir = '', opts = {}) {
  if (process.platform !== 'win32') {
    throw new Error('自动安装 Python 本体目前只支持 Windows（与桌面端一致）。请手动安装 Python ≥3.10：' + PYTHON_DOWNLOADS_PAGE)
  }
  if (!pythonInstallerArch()) {
    throw new Error(`无法识别本机架构（process.arch=${process.arch}），不猜测安装包。请手动安装 Python ≥3.10：${PYTHON_DOWNLOADS_PAGE}`)
  }

  // ① 最新稳定版（拿不到用兜底版本，与桌面端同款降级）
  let version
  try {
    const page = await fetchText(PYTHON_DOWNLOADS_PAGE)
    version = findPythonVersionInDownloadsPage(page)
    if (!version) throw new Error('下载页里没有找到「Download Python X.Y.Z」条目（页面可能改版）')
  } catch (e) {
    log('WARN', `解析最新稳定版失败（${e.message}），回退固定版本 ${PYTHON_FALLBACK_VERSION}`)
    version = PYTHON_FALLBACK_VERSION
  }
  if (!isSafePythonVersion(version)) throw new Error(`版本号形状异常：${JSON.stringify(version)}`)
  // 上限核对（1.2.0）：最新稳定版越过 markitdown 的 <3.15 支持线时，装 3.14 补丁版 ——
  // 装 3.15 会把 markitdown 拖回 0.0.2 老打包（扩展包被整套带入 + 未验证的旧转换链）。
  const capped = pickInstallerVersion(version)
  if (capped !== version) {
    log('WARN', `最新稳定版 ${version} 超出工具链支持上限（markitdown 要求 <3.${PY_TOOLCHAIN_MAX_MINOR + 1}）—— 改安装 ${capped}（桌面端同源的 3.14 补丁版；装 ${version} 会让 pip 退回 markitdown 0.0.2，其老元数据会把扩展包整套带进来）`)
    version = capped
  }
  log('INFO', `没有找到可用 Python，自动安装官方 Python ${version}（静默 per-user，不弹 UAC）`)

  const installer = pythonInstallerFileName(version)
  const url = pythonInstallerUrl(version)

  // ② 发布页取该文件的 SHA-256 —— 拿不到就中止（不给无校验安装留退路）
  const releasePage = pythonReleasePageUrl(version)
  let expected
  try {
    const html = await fetchText(releasePage)
    expected = extractSha256ForFile(html, installer)
  } catch (e) {
    throw new Error(`取官方校验和失败（${releasePage}）：${e.message}。中止安装，不做无校验安装。`)
  }
  if (!expected) {
    throw new Error(`发布页里找不到 ${installer} 的 SHA-256（页面可能改版）。中止安装：${releasePage}`)
  }

  // ③④ 缓存命中检查 → 命中就复用，否则**断点续传下载** + 体积粗筛 + 哈希严格比对
  //
  // 缓存判据 = 本地文件的 SHA-256 == **本次联网取到的官方哈希**（同一版本）。
  // 命中即等于「已验过」，但体积粗筛与哈希比对仍然**照跑一遍** —— 校验只有一份代码，
  // 不因命中而开旁路（OnlyOffice office.rs 同款纪律：命中不放松任何一道校验）。
  const dir = path.join(os.tmpdir(), `dsh-office-py-${Date.now()}`)
  mkdirSync(dir, { recursive: true })
  const dest = path.join(dir, installer)
  const cacheDir = await resolveInstallerCacheDir(opts)
  const cacheFile = installerCachePath(cacheDir, installer, expected)
  try {
    const cached = checkInstallerCache(cacheFile, expected)
    if (cached.hit) {
      log('INFO', `命中本地缓存的安装包（${(cached.bytes / 1048576).toFixed(1)} MB）：${cacheFile}`)
      log('INFO', '复用缓存（已按官方 SHA-256 校验通过），跳过下载')
      copyFileSync(cacheFile, dest)
    } else {
      if (cached.removed) {
        log('WARN', `缓存里的安装包校验不过（已删除），改为重新下载：${cacheFile}`)
      }
      log('INFO', `下载 ${url}（断点续传，最多 4 次尝试；校验通过后存入缓存目录，下次安装直接复用）`)
      await downloadInstallerResumable(url, dest, log, { timeoutMs: opts.downloadTimeoutMs })

      // 体积粗筛 + SHA-256 严格比对。断点续传引入一种新失败模式：**拼接坏**
      // （上一轮截断在半个 TLS 记录上之类）—— 表现也是哈希不符。所以不符时
      // 先删掉本地文件**整轮重下一次**再判定：重下后仍不符才报「疑似篡改」中止。
      // 这不是放宽校验（最终仍必须严格相等），只是不把「自己续传坏的」误报成「上游坏的」。
      let size = statSync(dest).size
      let actual = sha256OfFile(dest)
      if (actual !== expected) {
        log('WARN', `SHA-256 不符（期望 ${expected}，实际 ${actual || '读失败'}）—— 删掉整轮重下一次（排除续传拼接损坏）`)
        rmSync(dest, { force: true })
        await downloadInstallerResumable(url, dest, log, { timeoutMs: opts.downloadTimeoutMs })
        size = statSync(dest).size
        actual = sha256OfFile(dest)
        if (actual !== expected) {
          throw new Error(`SHA-256 比对不一致（重下后仍不符：期望 ${expected}，实际 ${actual || '读失败'}）—— 中止安装，不重试。`)
        }
      }
      if (size < PY_INSTALLER_MIN_BYTES) {
        throw new Error(`下载内容只有 ${size} 字节（疑似截断/错误页），中止安装。手动下载页：${PYTHON_DOWNLOADS_PAGE}`)
      }
      if (size > PY_INSTALLER_MAX_BYTES) {
        throw new Error(`下载内容 ${size} 字节超过 ${PY_INSTALLER_MAX_BYTES} 上限，中止安装`)
      }
      // 三道校验都过了才进缓存：缓存里只留能直接装的那一份
      try {
        storeInstallerCache(cacheFile, dest)
        log('INFO', `安装包已存入缓存：${cacheFile}`)
      } catch (e) {
        log('WARN', `安装包入缓存失败（不影响本次安装）：${e.message}`)
      }
    }
    log('INFO', `SHA-256 校验通过（${expected}），启动官方安装程序（/passive，窗口可见）`)

    // ⑤ 官方安装程序：桌面端同款参数；0/3010 成功；30 分钟超时。
    //    /log 拿安装器自己的日志 —— ⑥ 落点核对失败时，它是唯一能说出
    //    「TargetDir 到底被怎么对待了」的证据。
    const installerLog = path.join(dir, 'installer.log')
    const args = ['/passive', 'InstallAllUsers=0', 'PrependPath=1', 'Include_test=0', '/log', installerLog]
    if (installDir) {
      args.push(`TargetDir=${installDir}`)
      log('INFO', `按用户设置装到指定位置：${installDir}`)
    }
    const code = await new Promise((resolve, reject) => {
      const child = spawn(dest, args, {
        windowsHide: false, // 刻意显示安装进度窗口（桌面端「安装页面要显示安装进程」同纪律）
        stdio: 'ignore',
      })
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* 已死 */ }
        reject(new Error(`Python 安装超过 30 分钟未完成，已终止。请手动安装：${PYTHON_DOWNLOADS_PAGE}`))
      }, 30 * 60_000)
      child.on('error', (e) => { clearTimeout(timer); reject(new Error(`启动安装程序失败：${e.message}`)) })
      child.on('exit', (c) => { clearTimeout(timer); resolve(c === null ? -1 : c) })
    })
    if (code !== 0 && code !== 3010) {
      throw new Error(`Python 安装程序退出码 ${code}（0/3010 之外都算失败）。手动安装：${PYTHON_DOWNLOADS_PAGE}${tailOfInstallerLog(installerLog) ? `；安装器日志尾部：${tailOfInstallerLog(installerLog)}` : ''}`)
    }

    // ⑥ 落点核对（桌面端 process.rs 原话：「返回 0 ≠ 装到了指定位置」——
    //    1.1.8 测试机实测同款事故：填了 D:\Programs\Python，安装器**忽略了
    //    TargetDir**、按默认位置装完还返回 0，D 盘目录留空而插件继续往下跑。
    //    3.15 起 full installer 在官方文档里已标 deprecated，行为不再有保障，
    //    这道核对更不能省）。核对不过 = 中止并说清实际落点，**绝不静默接受**。
    if (installDir) {
      const exe = path.join(installDir, 'python.exe')
      if (!existsSync(exe)) {
        const found = await findJustInstalledPython(version)
        throw new Error(
          `安装器返回 ${code}，但 ${installDir} 里没有 python.exe —— TargetDir 被安装器忽略了` +
          (found ? `；Python ${version} 实际装到了 ${path.dirname(found)}` : '；也没在常见位置找到本次安装的 Python') +
          `。${found ? 'venv 可以照常建在这个解释器上：把「安装位置」清空（= 接受默认位置）再点一次「安装 Python」即可续完。' : ''}` +
          `坚持自定义目录的话请用 python.org 页面手动安装到该目录（${PYTHON_DOWNLOADS_PAGE}）。` +
          `${tailOfInstallerLog(installerLog) ? `安装器日志尾部：${tailOfInstallerLog(installerLog)}` : ''}`,
        )
      }
      const check = await runCapture(exe, ['--version'], { timeoutMs: 15_000 })
      const v = parsePythonVersion(check.lines.join('\n'))
      if (check.code !== 0 || !v) {
        throw new Error(`${installDir}\\python.exe 存在但跑不起来（exit ${check.code}：${(check.lines[0] || '无输出').slice(0, 120)}）—— 中止，不拿坏解释器继续。`)
      }
      log('INFO', `落点核对通过：${exe}（Python ${v.join('.')}）`)
    }
    log('INFO', `Python ${version} 安装完成（退出码 ${code}${code === 3010 ? '，需重启生效——但落点探测不依赖 PATH' : ''}）`)
    return version
  } finally {
    // ⑦ 临时目录无论成败都清掉（安装器已执行完，exe 与日志留着没用 ——
    //    日志的关键内容已在错误消息里带出）
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* 删不掉只是占空间 */ }
  }
}

/** 安装器日志尾部（burn 的 .log 可能很大，只取最后 12 行非空、限 600 字）。 */
function tailOfInstallerLog(logPath) {
  try {
    const lines = readFileSync(logPath, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    return lines.slice(-12).join(' | ').slice(0, 600)
  } catch {
    return ''
  }
}

/**
 * 在常见安装根里找「刚装好的这个版本」的 python.exe —— 落点核对失败时告诉用户
 * 它实际装到了哪（默认位置是 TargetDir 被忽略时的去向，桌面端同款兜底扫描）。
 */
async function findJustInstalledPython(version) {
  const roots = []
  if (process.env.LOCALAPPDATA) roots.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Python'))
  if (process.env.ProgramFiles) roots.push(process.env.ProgramFiles)
  for (const root of roots) {
    let entries = []
    try { entries = readdirSync(root, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (!e.isDirectory() || !/^python/i.test(e.name)) continue
      const exe = path.join(root, e.name, 'python.exe')
      if (!existsSync(exe)) continue
      const r = await runCapture(exe, ['--version'], { timeoutMs: 10_000 })
      const v = parsePythonVersion(r.lines.join('\n'))
      if (r.code === 0 && v && v.join('.') === version) return exe
    }
  }
  return null
}

/**
 * 「插件自己的 markitdown 转换路径还能不能跑」的真跑检查（1.2.5 修正判据）。
 *
 * ⚠ 判据必须是**插件真实走的那条路**，不是裸 `import markitdown`：
 * 桥接 `py-bridge/markitdown_tools.py` 在 import markitdown 之前先装 magika 占位，
 * 因为 `markitdown → magika → onnxruntime` 这条链在**部分** Python 3.14 / Windows 机器上
 * 会在原生扩展初始化阶段直接访问冲突（0xC0000005，进程级崩溃，try/except 拦不住；
 * 代码注释里记的是 2026-10-11 真机）。插件从不需要 onnxruntime，所以：
 *   · 裸 `import markitdown` 崩 = **已知平台问题，不是插件环境坏了**；
 *   · 插件路径（stub + 延迟 import）能跑 = 环境健康。
 * 1.2.4 曾用裸导入当判据 → 在这种机器上每次卸载扩展包都误报「环境坏了」并白装 numpy。
 * 本函数改走 `markitdown_tools._converter()`（就是工具调用时用的那个惰性构造），
 * 与用户点「转换」时走的代码完全同一条。
 *
 * 返回 { ok, detail }：ok=false 时 detail 带失败原因（构造异常或 _CONVERTER_ERROR）。
 */
export async function verifyPluginMarkitdownPath(interp, bridgeDir, timeoutMs = 90_000) {
  if (!bridgeDir || !existsSync(path.join(bridgeDir, 'markitdown_tools.py'))) {
    return { ok: false, detail: `桥接代码目录里没有 markitdown_tools.py（${bridgeDir}）—— 先让插件释放代码` }
  }
  const script = [
    'import sys',
    'try:',
    '    import markitdown_tools as m',
    '    conv = m._converter()',
    "    print('__MD_OK__' if conv is not None else '__MD_FAIL__' + str(m._CONVERTER_ERROR))",
    'except BaseException as e:',
    "    print('__MD_FAIL__' + type(e).__name__ + ': ' + str(e))",
    'sys.stdout.flush()',
  ].join('\n')
  const r = await runCapture(interp.program, [...interp.prefix, '-c', script], {
    timeoutMs,
    env: {
      ...process.env,
      PYTHONPATH: process.env.PYTHONPATH ? `${process.env.PYTHONPATH}${path.delimiter}${bridgeDir}` : bridgeDir,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
    },
  })
  const line = r.lines.find((l) => l.startsWith('__MD_OK__') || l.startsWith('__MD_FAIL__')) || ''
  if (line.startsWith('__MD_OK__')) return { ok: true, detail: '' }
  if (line.startsWith('__MD_FAIL__')) return { ok: false, detail: line.slice('__MD_FAIL__'.length).slice(0, 400) }
  return { ok: false, detail: `检查脚本没有给出结论（exit ${r.code}）：${(r.tail || '无输出').slice(0, 300)}` }
}

// ---------------------------------------------------------------------------
// magika 占位（让用户脚本也能 import markitdown）

/** 写 `.pth` 的那一小段 Python（见 ensureMagikaStubPth）。 */
const MAGIKA_PTH_CODE = [
  'import sys, pathlib, sysconfig',
  "p = pathlib.Path(sysconfig.get_paths()['purelib']) / 'magika-stub.pth'",
  "p.write_text(sys.argv[1], encoding='utf-8')",
  'print(p)',
].join('\n')

/**
 * 把 `magika-stub.pth` 写进解释器的 site-packages，指向桥接代码目录。
 *
 * 为什么需要它：`magika_stub.py` 释放进 bridgeDir 之后，只有桥接进程
 * （spawn 时注入 PYTHONPATH=bridgeDir）能 import 到它。用户用本插件的 venv
 * 写脚本时要能 `import magika_stub`，就得让这个目录出现在 sys.path 上 ——
 * `.pth` 正是 Python 启动时自动处理的那个入口。
 *
 * 为什么问 Python 而不是自己拼路径：venv 是 `<venv>\Lib\site-packages`，而
 * python.exe 在 `<venv>\Scripts\`；显式指定 pythonPath 时布局又完全不同 ——
 * `sysconfig` 是唯一不猜的答案。路径用 `sys.argv[1]` 传，省掉 Windows
 * 反斜杠嵌进 Python 字面量时的转义问题。
 *
 * 失败不抛：写不进去（目录只读）只意味着「用户脚本用不了这个占位」；
 * 插件自己的工具走 sys.modules，不依赖这一步。
 */
export async function ensureMagikaStubPth(interp, bridgeDir, timeoutMs = 60_000) {
  if (!bridgeDir || !existsSync(path.join(bridgeDir, 'magika_stub.py'))) {
    return { ok: false, detail: `桥接目录里没有 magika_stub.py（${bridgeDir}）—— 先让插件释放代码` }
  }
  const r = await runCapture(interp.program, [...interp.prefix, '-c', MAGIKA_PTH_CODE, bridgeDir], {
    timeoutMs,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
  })
  if (r.code !== 0) return { ok: false, detail: (r.tail || '无输出').slice(0, 300) }
  return { ok: true, detail: (r.lines[0] || '').trim() }
}

// ---------------------------------------------------------------------------
// venv

/**
 * venv 自举：pyvenv.cfg + 解释器俱在 → **先验证再复用**；否则（重建）`<base> -m venv <dir>`。
 * 旧目录存在但解释器缺失/坏了 → 先删再建。失败信息可行动。
 *
 * 「在」≠「能用」（1.1.7 测试机实测：卸载插件留下旧 venv，base 解释器已不在，
 * venv 的 python.exe 是指向空壳的指针 —— 文件俱在但根本起不来，旧逻辑照单复用，
 * 后面每一步都失败且用户看不到按钮）。复用前跑一次 `--version`：过了才算数，
 * 不过就删掉重建 —— 与模块探针同一「说真话」原则。
 */
export async function ensureVenv(venvDir, base, log = () => {}) {
  const vpy = venvInterpreterPath(venvDir)
  if (vpy && existsSync(path.join(venvDir, 'pyvenv.cfg')) && existsSync(vpy)) {
    const check = await runCapture(vpy, ['--version'], { timeoutMs: 15_000 })
    const v = parsePythonVersion(check.lines.join('\n'))
    if (check.code === 0 && v && atLeastMin(v)) {
      return { program: vpy, prefix: [], version: v.join('.') }
    }
    log('WARN', `现成 venv 用不了（exit ${check.code}，输出 ${(check.lines[0] || '无').slice(0, 120)}）—— 删掉重建：${venvDir}`)
    try {
      rmSync(venvDir, { recursive: true, force: true })
    } catch (e) {
      throw new Error(`用不了的 venv 目录删不掉（${e.message}）。请关闭占用它的进程后手动删除：${venvDir}`)
    }
  } else if (existsSync(venvDir)) {
    try {
      rmSync(venvDir, { recursive: true, force: true })
      log('INFO', `旧 venv 目录已删除（半损坏）：${venvDir}`)
    } catch (e) {
      throw new Error(`旧 venv 目录删不掉（${e.message}）。请关闭占用它的进程后手动删除：${venvDir}`)
    }
  }
  mkdirSync(path.dirname(venvDir), { recursive: true })
  log('INFO', `创建独立 venv：${base.program} ${base.prefix.join(' ')} -m venv ${venvDir}`.replace(/\s+/g, ' '))
  const r = await runCapture(base.program, [...base.prefix, '-m', 'venv', venvDir], { timeoutMs: 10 * 60_000 })
  if (r.code !== 0) {
    throw new Error(`venv 创建失败（exit ${r.code}）：\n${r.tail}`)
  }
  if (!vpy || !existsSync(vpy)) {
    throw new Error(`venv 创建后找不到解释器：${vpy}`)
  }
  return { program: vpy, prefix: [], version: base.version }
}

// ---------------------------------------------------------------------------
// 模块探针 / pip

/**
 * 一次性探基本组 + 扩展组的导入名（importlib.util.find_spec —— 与桌面端
 * probe_python_packages 同款：比 pip list 慢一点但说真话）。
 * 输出带固定前缀 __PYSUM__：全装齐时 miss 是空串，打印出来是一行空白 ——
 * 没有前缀就无法区分「探测成功且全装了」与「脚本什么都没打印」。
 */
export async function probeModules(interp, timeoutMs = 60_000) {
  const all = [...PY_BASIC_MODULES, ...PY_EXTRA_MODULES]
  // 桌面端 Rust 版是 `('{b} {e}').split()`：空格分隔的字符串。这里必须同样拼
  // **字符串**——曾误写成 JSON 数组字面量直接 .split()，Python 对 list 调
  // .split() 抛 AttributeError，探针无输出、provisioning 整链失败（隔离实测）。
  const code =
    'import importlib.util as u\n' +
    `mods=${JSON.stringify(all.join(' '))}.split()\n` +
    'miss=[]\n' +
    'for m in mods:\n' +
    '    try:\n' +
    '        if u.find_spec(m) is None: miss.append(m)\n' +
    '    except Exception: miss.append(m)\n' +
    "print('__PYSUM__'+','.join(miss))"
  const r = await runCapture(interp.program, [...interp.prefix, '-c', code], { timeoutMs })
  const line = r.lines.map((s) => s.trim()).find((s) => s.startsWith('__PYSUM__'))
  if (!line) {
    throw new Error(`模块探针无输出（解释器 ${interp.program} 可能坏了）：${r.tail.slice(0, 200)}`)
  }
  const missing = line.slice('__PYSUM__'.length).split(',').map((s) => s.trim()).filter(Boolean)
  const missingBasic = PY_BASIC_MODULES.filter((m) => missing.includes(m))
  const missingExtra = PY_EXTRA_MODULES.filter((m) => missing.includes(m))
  return {
    missing,
    missingBasic,
    missingExtra,
    basicOk: missingBasic.length === 0,
    extraOk: missingExtra.length === 0,
  }
}

/**
 * pip 安装/卸载。**install 一律带 --index-url <真实 PyPI>**（CLI 优先级高于
 * 环境变量与 pip.conf，即使本机配了镜像也钉死真实 PyPI）；uninstall 带 -y
 * （无 stdin 的后台任务里，交互式确认必然卡死）。不传任何代理相关参数。
 *
 * PIP_DEFAULT_TIMEOUT=120：单次网络读超时放宽 —— 实测 2026-11-17 慢链路
 * （22KB/s）下 30 分钟总超时杀掉了 onnxruntime 17MB 的传输；per-read 放宽后
 * 慢而稳的连接能撑完，真断连照样被总超时兜底。
 *
 * PIP_CACHE_DIR（1.2.0，用户第二轮意见「pip 的包缓存同样要放到 npm cache 里」）：
 * 与安装包缓存同根（<npm 缓存根>\dsh-python\pip-cache），清理磁盘只看一处。
 * 走官方环境变量入口，语义与 --cache-dir 相同，不碰用户的 pip.conf。
 */
export async function pipRun(interp, pkgs, opts = {}) {
  const base = [...interp.prefix, '-m', 'pip']
  const args = opts.action === 'uninstall'
    ? [...base, 'uninstall', '-y', ...pkgs]
    : [...base, 'install', '--index-url', PYPI_INDEX, ...pkgs]
  const env = { ...process.env, PIP_DEFAULT_TIMEOUT: '120' }
  if (opts.cacheDir) env.PIP_CACHE_DIR = opts.cacheDir
  return runCapture(interp.program, args, {
    timeoutMs: opts.timeoutMs ?? 40 * 60_000,
    onLine: opts.onLine,
    onSpawn: opts.onSpawn,
    env,
  })
}

// ---------------------------------------------------------------------------
// provision 主流程 / 状态

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

export function readProvisionStamp(bridgeDir) {
  return readJson(path.join(bridgeDir, PROVISION_STAMP))
}

function writeProvisionStamp(bridgeDir, payload) {
  try {
    writeFileSync(path.join(bridgeDir, PROVISION_STAMP), JSON.stringify(payload, null, 2))
  } catch { /* 戳写不上不致命：下次冷启动多探一次 */ }
}

/**
 * 「热启动」判据：不开子进程就能确认可以直接 spawn。
 *   · bridge_entry.py 在；
 *   · 解释器可解析（显式配置存在，或 provision 戳记录的解释器仍存在）。
 */
export function warmInterpreter(cfg) {
  if (!existsSync(path.join(cfg.bridgeDir, 'bridge_entry.py'))) return null
  if (str(cfg.pythonPath)) {
    return existsSync(str(cfg.pythonPath))
      ? { program: str(cfg.pythonPath), prefix: [], version: '' }
      : null
  }
  const stamp = readProvisionStamp(cfg.bridgeDir)
  if (stamp && str(stamp.pythonPath) && existsSync(str(stamp.pythonPath))) {
    return { program: str(stamp.pythonPath), prefix: Array.isArray(stamp.pythonPrefix) ? stamp.pythonPrefix : [], version: str(stamp.pythonVersion) }
  }
  return null
}

/**
 * 当前生效的解释器（同步版，给状态页用）：显式配置 → provision 戳 → venv 现成解释器。
 * 都没有返回 null（状态页再去走完整探测）。
 */
export function currentInterpreterSync(cfg) {
  const warm = warmInterpreter(cfg)
  if (warm) return warm
  const vpy = venvInterpreterPath(cfg.venvDir)
  if (vpy && existsSync(vpy)) return { program: vpy, prefix: [], version: '' }
  return null
}

/**
 * 自举主流程（冷路径）：释放 → 解析解释器 →（无显式指定时）建 venv → 探针 → pip → 落戳。
 * 返回实际生效的解释器；任何一步失败都会抛错（调用方记日志、保持 DSH 可用）。
 *
 * 幂等：已释放的文件跳过；模块探针说基本组全在 → 跳过 pip；
 * venv 俱在 → 跳过创建。重复调用安全。
 */
export async function provision(cfg, log = () => {}) {
  const rel = releaseBridgeSources(cfg.bridgeDir, cfg.pluginVersion)
  log('INFO', rel.copied > 0
    ? `桥接代码已释放：${rel.copied} 个文件 → ${rel.dir}`
    : `桥接代码无变化（${rel.skipped} 个文件）→ ${rel.dir}`)

  // 解释器解析。探测失败**不再自动装本体**（用户实测反馈 2026-11-18：首次加载
  // 自动装导致用户来不及填「安装位置」就装进了默认目录）—— 报错停下，设置页
  // 出现「安装 Python」按钮：先填目录（可选）再点，装完继续 provisioning。
  // 与桌面端同构：桌面端「基本安装」本来就是按钮触发、目录在点击前填好。
  const installDir = validatePythonInstallDir(cfg.pythonInstallDir ?? '')
  const base = await resolveInterpreter({ pythonPath: cfg.pythonPath, log, installDir })
  let interp = base
  if (!str(cfg.pythonPath)) {
    // 未显式指定 → 独立 venv（默认路径），pip 只装进 venv，不碰用户环境
    interp = await ensureVenv(cfg.venvDir, base, log)
    log('INFO', `venv 就绪：${interp.program}`)
  } else {
    log('INFO', '已显式指定 pythonPath：跳过 venv，依赖将装入该解释器（与桌面端行为一致）')
  }

  // 让用户用本插件的解释器写脚本时也能 import magika_stub：往 site-packages 挂
  // 一个 .pth 指向 bridgeDir。失败只记一行日志 —— 插件工具走 sys.modules，不依赖它。
  const pth = await ensureMagikaStubPth(interp, cfg.bridgeDir)
  log(pth.ok ? 'INFO' : 'WARN', pth.ok
    ? `magika 占位已挂进解释器（${pth.detail}）—— 脚本可先 import magika_stub 再 import markitdown`
    : `magika 占位 .pth 写入失败（不影响插件工具）：${pth.detail}`)

  const probe = await probeModules(interp)
  if (probe.missingBasic.length === 0) {
    log('INFO', `基本依赖齐全（${PY_BASIC_MODULES.length} 个模块 import 通过），跳过 pip`)
  } else {
    // pip HTTP 缓存与安装包同根（<npm 缓存根>\dsh-python\pip-cache）：
    // 重装/换 venv 时 pip 秒装，且缓存集中在一个目录下好清理。
    const pipCacheDir = path.join(await resolveInstallerCacheDir(cfg), 'pip-cache')
    const pkgs = [...PY_BASIC_PKGS, ...PY_BRIDGE_PKGS]
    log('INFO', `缺少 ${probe.missingBasic.length} 个模块（${probe.missingBasic.join(' ')}）→ pip 安装 ${pkgs.length} 个包（索引：${PYPI_INDEX}，真实 PyPI；缓存：${pipCacheDir}）`)
    let r = await pipRun(interp, pkgs, {
      onLine: (line) => log('INFO', `[pip] ${line}`),
      cacheDir: pipCacheDir,
    })
    if (r.code !== 0) {
      // 索引/CDN 瞬断实测会报「from versions: none」（同一包 30 分钟前还命中缓存）。
      // 自举工具的成功率就靠这一步：退避 15s 重试一次；真失败（网络断了/包名错了）
      // 第二次照样报错，错误信息带两次的尾部。
      log('WARN', `pip install 失败（exit ${r.code}）—— 15s 后重试一次（索引/CDN 瞬时抖动是常见成因）`)
      await new Promise((res) => setTimeout(res, 15_000))
      r = await pipRun(interp, pkgs, {
        onLine: (line) => log('INFO', `[pip] ${line}`),
        cacheDir: pipCacheDir,
      })
    }
    if (r.code !== 0) {
      throw new Error(`pip install 失败（重试后 exit ${r.code}）。只用真实 PyPI（${PYPI_INDEX}）；输出尾部：\n${r.tail}`)
    }
    log('INFO', `pip 安装完成（${r.lines.length} 行输出）`)
    const re = await probeModules(interp)
    if (re.missingBasic.length > 0) {
      throw new Error(`安装后仍缺模块：${re.missingBasic.join(' ')}`)
    }
  }

  writeProvisionStamp(cfg.bridgeDir, {
    version: cfg.pluginVersion,
    pythonPath: interp.program,
    pythonPrefix: interp.prefix,
    pythonVersion: interp.version,
    at: new Date().toISOString(),
  })
  return interp
}
