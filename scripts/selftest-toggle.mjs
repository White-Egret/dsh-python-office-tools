// 方案 B 新增逻辑的针对性测试：设置读写、key 来源、toggle 语义、Python 侧 env 消费
import assert from 'node:assert'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const { loadSettings, saveSettings, deepseekKeySource } = await import('../index.js')

// 1. 设置读写往返 + 缺文件 = {}
const dir = mkdtempSync(path.join(tmpdir(), 'dsh-office-test-'))
assert.deepEqual(loadSettings(dir), {}, '缺设置文件应返回 {}')
saveSettings(dir, { deepseek_ocr_enabled: true })
assert.equal(loadSettings(dir).deepseek_ocr_enabled, true, '写入后应读回 true')
saveSettings(dir, { deepseek_ocr_enabled: false })
assert.equal(loadSettings(dir).deepseek_ocr_enabled, false, '关闭应读回 false')

// 2. key 来源检测：环境变量优先
const savedKey = process.env.DSH_DEEPSEEK_API_KEY
const savedHome = process.env.DSH_HOME
try {
  process.env.DSH_DEEPSEEK_API_KEY = 'sk-test-not-real'
  assert.match(deepseekKeySource(), /DSH_DEEPSEEK_API_KEY/, 'env key 应被检出')
  delete process.env.DSH_DEEPSEEK_API_KEY
  const home = mkdtempSync(path.join(tmpdir(), 'dsh-home-test-'))
  writeFileSync(path.join(home, '.credentials.yaml'), 'DEEPSEEK_API_KEY: ***\n', 'utf8')
  process.env.DSH_HOME = home
  assert.match(deepseekKeySource(), /\.credentials\.yaml/, '凭据文件 key 应被检出')
  rmSync(path.join(home, '.credentials.yaml'))
  assert.equal(deepseekKeySource(), '', '都没有应返回空串')
  rmSync(home, { recursive: true, force: true })
} finally {
  if (savedKey === undefined) delete process.env.DSH_DEEPSEEK_API_KEY
  else process.env.DSH_DEEPSEEK_API_KEY = savedKey
  if (savedHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedHome
}

// 3. env→Python 的端到端语义由 pwsh 直测（沙箱禁止 node spawn python，EPERM）：
//    DSH_DEEPSEEK_OCR=on → deepseek_ocr_client.enabled() 必须 True。见 phase5b 验证脚本。

rmSync(dir, { recursive: true, force: true })
console.log('OK   方案 B 新增逻辑测试全部通过（设置读写 / key 来源）')
