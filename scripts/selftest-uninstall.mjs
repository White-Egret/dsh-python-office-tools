// 「插件是否仍被某 profile 安装」判据的场景测试（1.2.3）
//
// 这条判据决定「红色卸载后要不要真的删环境」，误判代价极高：
//   · 误判成「已卸载」→ 用户只是停用插件，环境却被删掉；
//   · 误判成「仍安装」→ 卸载后残留（用户要的正是别残留）。
// 宿主移除插件的顺序（plugin-manager README · Failure behavior）：
//   ① 从 dsh.profile.bundles 摘掉 → ② 卸载运行时贡献（调我们的 dispose）
//   → ③ 跑 pnpm remove（才真正删 dependencies）。
// 所以 dispose 当场看到的是「bundles 没了、dependencies 还在」—— 与「停用」
// 完全同形；唯一分辨点是**等 pnpm 跑完再看 dependencies**。本测试钉住该判据。
import assert from 'node:assert'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const { manifestsStillInstall, readProfileManifests } = await import('../index.js')
const NAME = 'dsh-python-office-tools'

// 1. 依赖里还有我们 → 仍安装（停用/重载/退出，环境必须留）
assert.equal(manifestsStillInstall([{ dependencies: { [NAME]: '1.2.3' } }], NAME), true)
assert.equal(
  manifestsStillInstall([{ dependencies: { other: '1.0.0' } }, { dependencies: { [NAME]: 'link:D:\\x' } }], NAME),
  true,
  '多个 profile 里只要有一个依赖我们就算仍安装',
)

// 2. 依赖里没有我们 → 已卸载（清理）
assert.equal(manifestsStillInstall([{ dependencies: {} }], NAME), false)
assert.equal(manifestsStillInstall([{ dependencies: { other: '1.0.0' } }], NAME), false)
assert.equal(manifestsStillInstall([], NAME), false)
assert.equal(manifestsStillInstall([null, undefined], NAME), false, '读不到的清单不能当成「还在装」')

// 3. 停用场景：只从 dsh.profile.bundles 摘掉、dependencies 保留 → 仍安装（绝不能删环境）
//    这是最容易误杀的形态：bundles 没了，dependencies 还在
assert.equal(
  manifestsStillInstall([{
    dependencies: { [NAME]: '1.2.3' },
    dsh: { profile: { bundles: [] } }, // 停用后 bundles 里没有我们
  }], NAME),
  true,
  '仅从 bundles 摘掉（停用）≠ 卸载：dependencies 还在，环境必须留',
)

// 4. 卸载完成形态：bundles 与 dependencies 都没有 → 清理
assert.equal(
  manifestsStillInstall([{ dependencies: {}, dsh: { profile: { bundles: [] } } }], NAME),
  false,
)

// 5. 同名但不同包不算（前缀/相似名不能误判）
assert.equal(manifestsStillInstall([{ dependencies: { 'dsh-python-office-tools-extra': '1.0.0' } }], NAME), false)
assert.equal(manifestsStillInstall([{ dependencies: { 'dsh-python-office': '1.0.0' } }], NAME), false)

// 6. readProfileManifests：读 <home>/profiles/package.json 与各子目录，坏 JSON 跳过不炸
{
  const home = mkdtempSync(path.join(tmpdir(), 'dsh-profiles-'))
  const profiles = path.join(home, 'profiles')
  mkdirSync(path.join(profiles, 'desktop'), { recursive: true })
  mkdirSync(path.join(profiles, 'web'), { recursive: true })
  writeFileSync(path.join(profiles, 'desktop', 'package.json'), JSON.stringify({ dependencies: { [NAME]: '9.9.9' } }))
  writeFileSync(path.join(profiles, 'web', 'package.json'), '{ this is not json')
  const got = readProfileManifests(home)
  assert.equal(got.length, 1, '坏清单被跳过，只返回能解析的那份')
  assert.equal(manifestsStillInstall(got, NAME), true)

  // 装到别的 profile、当前 profile 摘掉后 → 仍算安装（多 profile 语义）
  writeFileSync(path.join(profiles, 'web', 'package.json'), JSON.stringify({ dependencies: {} }))
  assert.equal(manifestsStillInstall(readProfileManifests(home), NAME), true)
  rmSync(path.join(profiles, 'desktop', 'package.json'))
  assert.equal(manifestsStillInstall(readProfileManifests(home), NAME), false, '两个 profile 都不再依赖 → 已卸载')

  // 完全没有 profiles 目录：返回空数组（调用方据此「判断不了 → 保守不动」）
  rmSync(profiles, { recursive: true, force: true })
  assert.deepEqual(readProfileManifests(home), [], '没有 profiles 目录时返回空数组（调用方保守跳过清理）')
  rmSync(home, { recursive: true, force: true })
}

console.log('OK   卸载判据测试全部通过（依赖仍在=保留 / 已移除=清理 / 停用不误杀 / 多 profile / 坏清单跳过）')