// Python 本体安装的纯函数测试（不联网、不真装 —— 下载/安装链路由测试机实测）
import assert from 'node:assert'
import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  isSafePythonVersion,
  pythonInstallerFileName,
  pythonInstallerUrl,
  pythonReleasePageUrl,
  findPythonVersionInDownloadsPage,
  extractSha256ForFile,
  validatePythonInstallDir,
  stripHtmlTags,
  pickInstallerVersion,
  PY_TOOLCHAIN_MAX_MINOR,
  PYTHON_FALLBACK_VERSION,
} from '../lib/provision.js'

// -1. 安装版本上限（1.2.0，测试机实测钉死：3.15.2 → markitdown 被 pip 解回 0.0.2
//     老打包，pandas/dateutil/tzdata/azure/openai 整套被动带入，
//     「基本安装不碰扩展包」的桌面端边界被打穿。本机 0.1.9 元数据核实
//     Requires-Python = <3.15,>=3.10）
assert.equal(PY_TOOLCHAIN_MAX_MINOR, 14)
assert.equal(pickInstallerVersion('3.12.8'), '3.12.8', '3.12 直接用')
assert.equal(pickInstallerVersion('3.14.3'), '3.14.3', '3.14 直接用')
assert.equal(pickInstallerVersion('3.14.7'), PYTHON_FALLBACK_VERSION, '3.14.7 恰好是兜底号')
assert.equal(pickInstallerVersion('3.15.2'), PYTHON_FALLBACK_VERSION, '3.15 必须退到 3.14 补丁版')
assert.equal(pickInstallerVersion('3.16.0'), PYTHON_FALLBACK_VERSION, '3.16 同理')
assert.equal(pickInstallerVersion('4.0.0'), PYTHON_FALLBACK_VERSION, '4.x 越界')
assert.equal(pickInstallerVersion('garbage'), PYTHON_FALLBACK_VERSION, '解析不出版本走兜底')
assert.equal(pickInstallerVersion('3.14'), '3.14', '两段号（无补丁位）在界内直接用')

// 0. 「Python 安装位置」校验 —— 桌面端 validate_python_install_dir 同款用例
assert.equal(validatePythonInstallDir(''), '')
assert.equal(validatePythonInstallDir('   '), '')
assert.equal(validatePythonInstallDir('d:\\dev\\python'), 'D:\\dev\\python') // 盘符大写、其余保留
assert.equal(validatePythonInstallDir('D:\\a\\b\\'), 'D:\\a\\b') // 尾部反斜杠规范化
assert.equal(validatePythonInstallDir('D:\\\\a///b'), 'D:\\a\\b') // 重复分隔符折叠
assert.throws(() => validatePythonInstallDir('C:\\'), /驱动器根/, '盘根必须拒')
assert.throws(() => validatePythonInstallDir('D:'), /驱动器根|绝对路径/, '裸盘符必须拒')
assert.throws(() => validatePythonInstallDir('\\\\server\\share'), /绝对路径|UNC/, 'UNC 必须拒')
assert.throws(() => validatePythonInstallDir('relative\\path'), /绝对路径/, '相对路径必须拒')
assert.throws(() => validatePythonInstallDir('D:\\a\\..\\b'), /上级段/, '.. 必须拒')
assert.throws(() => validatePythonInstallDir('D:\\a<b'), /非法字符/, '< 必须拒')
assert.throws(() => validatePythonInstallDir('D:\\a:b'), /非法字符/, '盘符位以外的冒号必须拒')
assert.throws(() => validatePythonInstallDir('C:\\Windows\\Python'), /系统目录/, 'Windows 子树必须拒')
assert.throws(() => validatePythonInstallDir('C:\\ProgramData\\Py'), /系统目录/, 'ProgramData 子树必须拒')
// Python 特有的加码：整个 Program Files 子树（含官方默认形状的子目录）
assert.throws(() => validatePythonInstallDir('C:\\Program Files\\Python315'), /Program Files/, 'Program Files 子目录也要拒（不提权写不进去）')
assert.throws(() => validatePythonInstallDir('C:\\Program Files'), /Program Files/, 'Program Files 根本身必须拒')
assert.throws(() => validatePythonInstallDir('D:\\' + 'x'.repeat(210)), /过长/, '超过 200 字符必须拒')
// 同名文件占位（用**包根**的 package.json —— 必然存在且是文件；本脚本在 scripts/ 下，
//   所以取上一级，不能用脚本自身目录，否则 scripts/package.json 并不存在、断言会失效）
const aFile = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json')
assert.throws(() => validatePythonInstallDir(aFile), /同名文件/, '目标被文件占用必须拒')
// 合法自定义目录（存在的盘 + 不存在的子目录 = 允许，安装器会建）
assert.equal(validatePythonInstallDir('D:\\DSH\\Workspace\\.definitely-not-there-py'),
  'D:\\DSH\\Workspace\\.definitely-not-there-py')

// 1. 版本白名单
assert.ok(isSafePythonVersion('3.14.7'))
assert.ok(isSafePythonVersion('3.10'))
assert.ok(!isSafePythonVersion('3.14.7;calc.exe'))
assert.ok(!isSafePythonVersion('../evil'))
assert.ok(!isSafePythonVersion('3..14'))
assert.ok(!isSafePythonVersion(''))

// 2. URL/文件名构造（x64 → amd64；与桌面端 detect.rs 单测同款断言）
assert.equal(pythonInstallerFileName('3.14.7'), 'python-3.14.7-amd64.exe')
assert.equal(pythonInstallerUrl('3.14.7'), 'https://www.python.org/ftp/python/3.14.7/python-3.14.7-amd64.exe')
assert.equal(pythonReleasePageUrl('3.14.7'), 'https://www.python.org/downloads/release/python-3147/')

// 3. 下载页解析（真实首屏按钮格式：`Download Python 3.14.7</a>`，版本号紧跟空格；
//    与桌面端 find_python_version_in_downloads_page 同一扫描方式。
//    干扰项：`Download Python older releases` 没有版本号，必须被跳过而不是报错）
const downloadsPage = `
  <p>Looking for the latest source code? <a href="#">Python Release Candidate</a></p>
  <a class="button" href="/ftp/">Download Source</a>
  <a class="button-3" href="#">Download Python 3.14.7</a>
  <p>Download Python older releases</p>
`
assert.equal(findPythonVersionInDownloadsPage(downloadsPage), '3.14.7')
// 只有无版本号的干扰条目 → null（走兜底版本，不是崩）
assert.equal(findPythonVersionInDownloadsPage('<p>Download Python older releases</p>'), null)
assert.equal(findPythonVersionInDownloadsPage('<html>no button here</html>'), null)

// 4. sha256 提取 —— python.org 真实格式：文件名出现多次（正文先提一次是干扰），
//    表格行里哈希被 checksum-half 两段 + wbr 切碎
const HASH = 'a'.repeat(32) + 'b'.repeat(32)
const releasePage = `
  <p>Also see <code>python-3.14.7-amd64.exe</code> mentioned in prose before the table</p>
  <table>
    <tr><td>File</td><td>SHA-256</td></tr>
    <tr>
      <td>python-3.14.7-amd64.exe</td>
      <td><span class="checksum-half">${'a'.repeat(16)}<wbr>${'a'.repeat(16)}</span><wbr><span class="checksum-half">${'b'.repeat(16)}<wbr>${'b'.repeat(16)}</span></td>
    </tr>
    <tr><td>python-3.14.7-embed-amd64.exe</td><td>${'c'.repeat(64)}</td></tr>
  </table>
`
assert.equal(extractSha256ForFile(releasePage, 'python-3.14.7-amd64.exe'), HASH,
  '必须取表格行内、剥标签（结构标签补空格、wbr/span 消失）后的连续 64 位')
// 桌面端注释里的两条事故线，同样要守住：
// ① 短串粘连：63 位 + 文件名词尾 e 粘成恰好 64 位 —— 结构标签补空格后必须不粘
assert.equal(extractSha256ForFile('<tr><td>x.exe</td><td>' + 'd'.repeat(63) + '</td></tr>', 'x.exe'), null,
  'exe 词尾 e 不得与 63 位短串粘成假哈希')
// ② 隔壁格以 `31.7 MB` 结尾：空格边界后哈希仍是干净的 64 位
const sizeRow = '<tr><td>python-3.14.7-amd64.exe</td><td>31.7 MB</td><td>' + HASH + '</td></tr>'
assert.equal(extractSha256ForFile(sizeRow, 'python-3.14.7-amd64.exe'), HASH)
// 行内哈希不足 64 位 → 不认
assert.equal(extractSha256ForFile('<tr><td>x.exe</td><td>' + 'd'.repeat(65) + '</td></tr>', 'x.exe'), null)
// 没有任何表格 → null（宁可不装）
assert.equal(extractSha256ForFile('<p>python-3.14.7-amd64.exe</p>', 'python-3.14.7-amd64.exe'), null)
// 兜底版本本身可用
assert.ok(isSafePythonVersion(PYTHON_FALLBACK_VERSION))

console.log('OK   Python 本体安装纯函数测试全部通过（白名单/URL/版本解析/sha256 提取）')
