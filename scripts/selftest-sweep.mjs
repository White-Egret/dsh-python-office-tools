// 卸载残留清扫的场景测试（1.1.7 回归 —— 测试机实测 bug：
// 上次 provisioning 从未完整成功 → provision.json 没写 → 旧判据「无戳直接返回」
// → 卸载重装后残留 venv 永远清不掉，还把状态页骗成「解释器已就绪」）
import assert from 'node:assert'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const { staleInstallSignal, sweepStaleInstall } = await import('../index.js')

const FUTURE = () => Date.now() + 60_000   // 「本次解包晚于旧环境」= 卸载后重装
const PAST = () => Date.now() - 60_000     // 「解包早于旧环境」= 正常重启/失败后重试

// 0. 纯函数判据：戳优先，无戳取目录 birthtime 较晚者，都没有 = null
{
  assert.equal(staleInstallSignal({ stampAt: '2026-11-01T00:00:00Z', venvBirthMs: Date.now(), bridgeBirthMs: Date.now() }),
    Date.parse('2026-11-01T00:00:00Z'), '戳有效时以戳为准（最可靠证据）')
  assert.equal(staleInstallSignal({ stampAt: 'not-a-date', venvBirthMs: 100, bridgeBirthMs: 200 }), 200,
    '无戳取两个目录 birthtime 的较晚者')
  assert.equal(staleInstallSignal({ stampAt: undefined, venvBirthMs: NaN, bridgeBirthMs: 300 }), 300)
  assert.equal(staleInstallSignal({ venvBirthMs: NaN, bridgeBirthMs: NaN }), null,
    '什么痕迹都没有 = null（真首次安装）')
}

// 1. 真·首次安装：目录都不存在 → null，零副作用
{
  const home = mkdtempSync(path.join(os.tmpdir(), 'dsh-sweep-'))
  const r = sweepStaleInstall({ venvDir: path.join(home, 'venv'), bridgeDir: path.join(home, 'bridge') }, FUTURE())
  assert.equal(r, null)
  rmSync(home, { recursive: true, force: true })
}

// 2. 原语义不回归：戳存在 + 解包晚于戳 → 清扫 venv + bridgeDir
{
  const home = mkdtempSync(path.join(os.tmpdir(), 'dsh-sweep-'))
  const venvDir = path.join(home, 'venv')
  const bridgeDir = path.join(home, 'bridge')
  mkdirSync(venvDir, { recursive: true }); writeFileSync(path.join(venvDir, 'pyvenv.cfg'), 'home = x')
  mkdirSync(bridgeDir, { recursive: true })
  writeFileSync(path.join(bridgeDir, 'provision.json'), JSON.stringify({ at: new Date(PAST()).toISOString() }))
  const r = sweepStaleInstall({ venvDir, bridgeDir }, FUTURE())
  assert.ok(r && r.length >= 3, '应给出清扫报告')
  assert.ok(r.some((x) => x.msg.includes('上次成功安装')), '有戳时理由应说戳')
  assert.equal(existsSync(venvDir), false, 'venv 应被删')
  assert.equal(existsSync(bridgeDir), false, 'bridgeDir 应被删')
  rmSync(home, { recursive: true, force: true })
}

// 3. 正常重启：戳晚于解包时刻 → 不清扫（沿用环境）
{
  const home = mkdtempSync(path.join(os.tmpdir(), 'dsh-sweep-'))
  const venvDir = path.join(home, 'venv')
  const bridgeDir = path.join(home, 'bridge')
  mkdirSync(venvDir, { recursive: true }); writeFileSync(path.join(venvDir, 'pyvenv.cfg'), 'home = x')
  mkdirSync(bridgeDir, { recursive: true })
  writeFileSync(path.join(bridgeDir, 'provision.json'), JSON.stringify({ at: new Date(FUTURE()).toISOString() }))
  assert.equal(sweepStaleInstall({ venvDir, bridgeDir }, PAST()), null)
  assert.equal(existsSync(venvDir), true, '正常重启不能删用户环境')
  rmSync(home, { recursive: true, force: true })
}

// 4. ★ 本轮回归核心：**无戳**残留（provision 从未完整成功）+ 卸载后重装 → 必须清扫
{
  const home = mkdtempSync(path.join(os.tmpdir(), 'dsh-sweep-'))
  const venvDir = path.join(home, 'venv')
  const bridgeDir = path.join(home, 'bridge')
  mkdirSync(venvDir, { recursive: true }); writeFileSync(path.join(venvDir, 'pyvenv.cfg'), 'home = x')
  mkdirSync(venvDir + '\\Scripts', { recursive: true })
  writeFileSync(path.join(venvDir, 'Scripts', 'python.exe'), 'fake') // 残留的坏 venv 空壳
  mkdirSync(bridgeDir, { recursive: true })
  writeFileSync(path.join(bridgeDir, 'plugin.log'), 'old log')
  // 没有 provision.json —— 1.1.6 在这里直接 return null，残留永存
  const r = sweepStaleInstall({ venvDir, bridgeDir }, FUTURE())
  assert.ok(r, '无戳残留 + 新解包必须判成清扫（1.1.6 的盲区）')
  assert.ok(r.some((x) => x.msg.includes('没有戳')), '理由要说清是没戳')
  assert.equal(existsSync(venvDir), false, '残留 venv 必须删')
  assert.equal(existsSync(bridgeDir), false, '残留 bridgeDir 必须删')
  rmSync(home, { recursive: true, force: true })
}

// 5. 安装失败后重启（无戳，但目录是解包**之后**建的）→ 不清扫：
//    每次重启都砸掉半完成的环境是错的，ensureVenv/provision 自己会续建
{
  const home = mkdtempSync(path.join(os.tmpdir(), 'dsh-sweep-'))
  const venvDir = path.join(home, 'venv')
  const bridgeDir = path.join(home, 'bridge')
  mkdirSync(venvDir, { recursive: true }); writeFileSync(path.join(venvDir, 'pyvenv.cfg'), 'home = x')
  mkdirSync(bridgeDir, { recursive: true })
  assert.equal(sweepStaleInstall({ venvDir, bridgeDir }, PAST()), null)
  assert.equal(existsSync(venvDir), true)
  rmSync(home, { recursive: true, force: true })
}

// 6. 安全边界：目录存在但「不像 venv」（没有 pyvenv.cfg）→ venvDir 绝不删
{
  const home = mkdtempSync(path.join(os.tmpdir(), 'dsh-sweep-'))
  const venvDir = path.join(home, 'venv')
  const bridgeDir = path.join(home, 'bridge')
  mkdirSync(venvDir, { recursive: true }) // 空目录，无 pyvenv.cfg
  mkdirSync(bridgeDir, { recursive: true })
  const r = sweepStaleInstall({ venvDir, bridgeDir }, FUTURE())
  assert.ok(r, 'bridgeDir 残留同样触发清扫')
  assert.equal(existsSync(venvDir), true, '不像 venv 的目录不碰（安全边界）')
  assert.equal(existsSync(bridgeDir), false, 'bridgeDir 应被删')
  rmSync(home, { recursive: true, force: true })
}

console.log('OK   卸载残留清扫场景测试全部通过（戳优先 / 无戳残留必清 / 正常重启不动 / 半完成环境保留 / 不像 venv 不删）')
