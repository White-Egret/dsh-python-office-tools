// Python 安装包缓存的纯函数测试（不联网、不真装）
//
// 缓存判据（桌面端 OnlyOffice office.rs 同款纪律，逐条对齐）：
//   ① 命中 = **本地文件的 SHA-256 == 官方发布页给出的 SHA-256**（同一版本）；
//      哈希不符 → 就地删除坏缓存 → 重新下载，绝不将就（绝不拿来源不明的 exe 去装）。
//   ② 体积粗筛：不在 [5MB, 250MB] 区间 → 视为半份/被改 → 删除重下。
//   ③ 缓存文件名带哈希前 16 位：同版本不同哈希不会互相顶掉（上游重发时旧的仍留着）。
//   ④ 缓存目录跟着 DSH_HOME 走（默认 <DSH_HOME>\cache\python-installers\）。
import assert from 'node:assert'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

import {
  resolveInstallerCacheDir,
  installerCachePath,
  checkInstallerCache,
  storeInstallerCache,
  sha256OfFile,
  pickPathLine,
  npmEffectiveCacheDir,
  resetNpmCacheDirMemo,
  describeError,
  parseContentRangeTotal,
} from '../lib/provision.js'

const MB = 1048576

// 0a. describeError —— 「Failed: terminated」的解药（1.1.8 测试机实测：undici 把
//     真正成因埋在 cause 里，UI 只显示 message → 用户「原因不明」）
{
  const e = new TypeError('terminated')
  e.cause = Object.assign(new Error('other side closed'), { code: 'ECONNRESET' })
  const s = describeError(e)
  assert.ok(s.includes('terminated'), '本体 message 要在')
  assert.ok(s.includes('other side closed'), 'cause.message 要展开')
  assert.ok(s.includes('ECONNRESET'), 'cause.code 要带出')
  // 无 cause 不炸；深链只取 4 层
  assert.equal(describeError(new Error('plain')), 'plain')
  let deep = new Error('l0'); for (let i = 1; i <= 6; i += 1) { const n = new Error('l' + i); n.cause = deep; deep = n }
  assert.equal(describeError(deep).split('←').length, 4, 'cause 链最多展开 4 层')
}

// 0b. parseContentRangeTotal —— 断点续传的总大小来源
{
  assert.equal(parseContentRangeTotal('bytes 2097152-27443000/27443001'), 27443001)
  assert.equal(parseContentRangeTotal('bytes */27443001'), 27443001, '416 形态也要认')
  assert.equal(parseContentRangeTotal(null), 0)
  assert.equal(parseContentRangeTotal('garbage'), 0)
}

// 0. 缓存目录解析（2026-11-19 用户第二轮修正：不放 DSH_HOME，改放 npm 缓存目录旁，
//    与桌面端 OnlyOffice 的 <npm_cache_dir>\dsh-office\ 同构）
{
  // 显式指定优先，不触发问 npm
  assert.equal(await resolveInstallerCacheDir({ cacheDir: 'D:\\Cache\\Py' }), 'D:\\Cache\\Py')
  assert.equal(await resolveInstallerCacheDir({ installerCacheDir: 'E:\\PyCache' }), 'E:\\PyCache')
  // 默认链：真实问一次本机 npm（npm 不可用/被沙箱挡时落 LOCALAPPDATA 兜底 ——
  // 两种来源都必须得到 <缓存根>\dsh-python 的形状）
  resetNpmCacheDirMemo()
  const root = await npmEffectiveCacheDir()
  assert.ok(root && /\S/.test(root), '问 npm/兜底必须给出一个缓存根')
  assert.ok(path.isAbsolute(root), `缓存根应是绝对路径：${root}`)
  const d = await resolveInstallerCacheDir({})
  assert.equal(path.basename(d), 'dsh-python', '默认缓存目录应是 npm 缓存根下的 dsh-python')
  assert.equal(d, path.join(root, 'dsh-python'))
  resetNpmCacheDirMemo()
}

// 0b. pickPathLine —— 桌面端 detect.rs::pick_path_line 的规则逐条移植：
//     末行优先、`npm ` 开头的告警行不算、`undefined` 不算、必须绝对路径、
//     Windows 上还要含 `:`（光 `/x/y` 不算盘符路径，与 Rust 版一致）
{
  const isWin = process.platform === 'win32'
  const ABS = isWin ? 'D:\\Programs\\npm-cache' : '/home/u/.npm'
  assert.equal(pickPathLine(`npm warn exec The following package was not found\n${ABS}`), ABS,
    '值在末行、warn 行在前：取末行')
  assert.equal(pickPathLine(ABS), ABS)
  assert.equal(pickPathLine(`${ABS}\n`), ABS, '尾部空行不影响')
  assert.equal(pickPathLine('undefined'), null, 'npm 回 undefined 不算路径（不猜）')
  assert.equal(pickPathLine(''), null)
  assert.equal(pickPathLine('   \n  \n'), null)
  assert.equal(pickPathLine('npm warn only this'), null, '全是 npm 告警行 → null')
  assert.equal(pickPathLine('some\\relative\\path'), null, '相对路径不算')
  if (isWin) {
    assert.equal(pickPathLine('/usr/local/npm-cache'), null, 'Windows 上不含盘符冒号的路径不算')
    assert.equal(pickPathLine('npm warn\nC:\\a\nD:\\b'), 'D:\\b', '取**最后**一条合格行')
  }
}

// 1. 缓存文件名：带哈希前 16 位，同版本不同哈希不互相顶掉
{
  const p1 = installerCachePath('C:\\c', 'python-3.14.7-amd64.exe', 'a'.repeat(64))
  const p2 = installerCachePath('C:\\c', 'python-3.14.7-amd64.exe', 'b'.repeat(64))
  assert.notEqual(p1, p2, '不同哈希必须落在不同缓存文件')
  assert.ok(p1.includes('a'.repeat(16)), '文件名应含哈希前 16 位')
  assert.ok(p1.endsWith('.exe'), '扩展名应保留')
  assert.ok(path.basename(p1).includes('python-3.14.7'), '版本号应保留')
}

// 2. 命中判据：SHA-256 一致 → hit
{
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-cache-hit-'))
  const file = path.join(dir, 'python-3.14.7-amd64.exe')
  const payload = Buffer.alloc(6 * MB, 0x41) // 6MB，落在 [5MB, 250MB] 区间内
  writeFileSync(file, payload)
  const sha = createHash('sha256').update(payload).digest('hex')

  const r = checkInstallerCache(file, sha)
  assert.equal(r.hit, true, 'SHA-256 一致应命中')
  assert.equal(r.bytes, payload.length, '应报出正确的体积')
  assert.equal(r.actual, sha, '应报出实际哈希')
  assert.equal(r.removed, false, '命中时不该删文件')
  rmSync(dir, { recursive: true, force: true })
}

// 3. 哈希不符 → 不命中 + **就地删除**（绝不拿坏包去装）
{
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-cache-bad-'))
  const file = path.join(dir, 'python-3.14.7-amd64.exe')
  writeFileSync(file, Buffer.alloc(6 * MB, 0x41))
  const wrong = 'c'.repeat(64)

  const r = checkInstallerCache(file, wrong)
  assert.equal(r.hit, false, '哈希不符不得命中')
  assert.equal(r.removed, true, '坏缓存应被删除')
  assert.equal(existsSync(file), false, '坏缓存文件应确实不在了')
  rmSync(dir, { recursive: true, force: true })
}

// 4. 体积不对（半份文件 / 被改过）→ 不命中 + 删除
{
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-cache-small-'))
  const file = path.join(dir, 'python-3.14.7-amd64.exe')
  writeFileSync(file, Buffer.alloc(1024, 0x41)) // 1KB，远小于 5MB 下限
  const sha = createHash('sha256').update(Buffer.alloc(1024, 0x41)).digest('hex')

  const r = checkInstallerCache(file, sha)
  assert.equal(r.hit, false, '体积过小不得命中（哪怕哈希「对」）')
  assert.equal(r.removed, true, '半份文件应被删除')
  assert.equal(existsSync(file), false, '半份文件应确实不在了')
  rmSync(dir, { recursive: true, force: true })
}

// 5. 文件不存在 → 不命中、不报错、不删
{
  const r = checkInstallerCache(path.join(tmpdir(), 'definitely-not-here-py.exe'), 'd'.repeat(64))
  assert.equal(r.hit, false, '文件不存在不得命中')
  assert.equal(r.removed, false, '文件不存在时不该报删除')
}

// 6. 没有期望哈希 → 绝不命中（不拿无校验的包去装）
{
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-cache-nohash-'))
  const file = path.join(dir, 'python-3.14.7-amd64.exe')
  writeFileSync(file, Buffer.alloc(6 * MB, 0x41))
  const r = checkInstallerCache(file, '')
  assert.equal(r.hit, false, '没有期望哈希时绝不命中')
  assert.equal(existsSync(file), true, '没有期望哈希时不该删文件（留给正常下载流程覆盖）')
  rmSync(dir, { recursive: true, force: true })
}

// 7. 入缓存：从临时安装包**复制**到缓存路径（先 .partial 再改名）+ 写 .meta.json
{
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-cache-store-'))
  const installer = path.join(dir, 'tmp', 'python-3.14.7-amd64.exe') // 模拟临时目录里的安装包
  mkdirSync(path.join(dir, 'tmp'), { recursive: true })
  const payload = Buffer.alloc(6 * MB, 0x42)
  writeFileSync(installer, payload)

  const sha = createHash('sha256').update(payload).digest('hex')
  const cacheFile = installerCachePath(path.join(dir, 'cache'), 'python-3.14.7-amd64.exe', sha)
  const storedBytes = storeInstallerCache(cacheFile, installer)

  assert.equal(storedBytes, payload.length, '应返回入缓存的字节数')
  assert.equal(existsSync(cacheFile), true, '缓存文件必须真的被复制出来（不是只写 meta）')
  assert.equal(sha256OfFile(cacheFile), sha, '缓存内容应与安装包逐字节一致')
  assert.equal(existsSync(cacheFile + '.partial'), false, '.partial 中转文件必须被改名消费掉')

  const metaFile = cacheFile + '.meta.json'
  assert.equal(existsSync(metaFile), true, '应写出 .meta.json')
  const meta = JSON.parse(readFileSync(metaFile, 'utf8'))
  assert.equal(meta.bytes, payload.length, '元数据应记字节数')
  assert.equal(meta.sha256, sha, '元数据应记哈希')
  assert.equal(meta.file, path.basename(cacheFile), '元数据应记缓存文件名')
  assert.ok(meta.at, '元数据应记时间')

  // 入缓存后再判定 → 命中（往返闭环）
  const r = checkInstallerCache(cacheFile, sha)
  assert.equal(r.hit, true, '入缓存后应命中')
  rmSync(dir, { recursive: true, force: true })
}

// 8. sha256OfFile：与 node:crypto 逐字一致
{
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-cache-sha-'))
  const file = path.join(dir, 'x.bin')
  const payload = Buffer.from('hello 缓存世界', 'utf8')
  writeFileSync(file, payload)
  assert.equal(
    sha256OfFile(file),
    createHash('sha256').update(payload).digest('hex'),
    'sha256OfFile 应与 node:crypto 一致',
  )
  assert.equal(sha256OfFile(path.join(dir, 'missing.bin')), '', '读不到文件应返回空串而不是抛错')
  rmSync(dir, { recursive: true, force: true })
}

// 9. 缓存目录不存在时 describeInstallerCache 不报错（index.js 侧，async）
{
  const { describeInstallerCache } = await import('../index.js')
  const r = await describeInstallerCache({ installerCacheDir: path.join(tmpdir(), 'definitely-not-here-' + Date.now()) })
  assert.ok(r.dir, '应报出缓存目录')
  assert.deepEqual(r.files, [], '目录不存在时文件列表应为空')
  assert.equal(r.totalBytes, 0, '目录不存在时总字节应为 0')
}

// 10. describeInstallerCache：列出真实文件与总字节（不含 .meta.json / .partial）
{
  const { describeInstallerCache } = await import('../index.js')
  const cacheDir = mkdtempSync(path.join(tmpdir(), 'dsh-home-cache-'))
  writeFileSync(path.join(cacheDir, 'python-3.14.7-amd64.exe'), Buffer.alloc(6 * MB, 0x43))
  writeFileSync(path.join(cacheDir, 'python-3.14.7-amd64.exe.meta.json'), '{}')
  writeFileSync(path.join(cacheDir, 'python-3.15.2-amd64.exe.partial'), 'half')
  const r = await describeInstallerCache({ installerCacheDir: cacheDir })
  assert.equal(r.files.length, 1, '只应列安装包，不列 .meta.json 也不列半份 .partial')
  assert.equal(r.files[0].name, 'python-3.14.7-amd64.exe')
  assert.equal(r.totalBytes, 6 * MB, '总字节应只算安装包')
  rmSync(cacheDir, { recursive: true, force: true })
}

console.log('OK   安装包缓存测试全部通过（npm 缓存根解析 / pickPathLine 规则 / 文件名 / 命中判据 / 坏缓存删除 / 入缓存复制往返 / 状态列举）')
