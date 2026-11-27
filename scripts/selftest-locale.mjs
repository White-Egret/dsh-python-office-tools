// 双语一致性测试
//
// 三个必须对齐的地方（漂移任何一处，用户就会看到裸 key 或半中半英的界面）：
//   ① client.js 内联字典的 zh / en **键集必须完全相同**；
//   ② locale/zh.json 的 page.* 键集 == locale/en.json 的 page.* 键集；
//   ③ client.js 内联字典的键集 == locale/*.json 的键集（同一份文案的两个副本）。
//
// 为什么 client.js 要内联字典（不能 require JSON）：宿主模块系统的 require 只解析
// 「平台 seed / 已物化模块 / 已注册工厂」三类，**不能直接 require JSON**
// （见 dsh-client-modules/lib/client.js::makeRequire）。官方插件能 import JSON 是因为
// 它们的 client.js 是 tsdown 编译产物，JSON 已被内联。手写工厂只能自己内联 ——
// 所以内联字典与 locale/*.json 是同一份文案的两个副本，必须由这个测试钉住。
import assert from 'node:assert'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// 本脚本位于 <包根>/scripts/ 下，包根 = 上级目录
const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// ① 从 client.js 里抠出内联字典（按花括号配平截取 —— 不能用简单的行边界，
//    字典里嵌套了两层对象，提前收尾会截出半个字面量）
const clientSrc = readFileSync(path.join(here, 'client.js'), 'utf8')
const dictStart = clientSrc.indexOf('const DICT = {')
assert.ok(dictStart > -1, 'client.js 里应能找到内联字典 DICT')
const braceStart = clientSrc.indexOf('{', dictStart)
let depth = 0
let braceEnd = -1
for (let i = braceStart; i < clientSrc.length; i += 1) {
  const c = clientSrc[i]
  if (c === '{') depth += 1
  else if (c === '}') {
    depth -= 1
    if (depth === 0) { braceEnd = i; break }
  }
}
assert.ok(braceEnd > braceStart, '内联字典的花括号应配平')
const dictSrc = clientSrc.slice(braceStart, braceEnd + 1)
// 把 DICT 变成可求值的对象字面量（它是纯 JSON 风格的 JS 字面量）
const DICT = eval(`(${dictSrc})`)

// ① zh / en 键集一致
const zhKeys = Object.keys(DICT.zh).sort()
const enKeys = Object.keys(DICT.en).sort()
assert.deepEqual(zhKeys, enKeys, 'zh 与 en 的键集必须完全一致（漂移会让某语言显示裸 key）')

// 每个键都必须有非空文本
for (const [k, v] of Object.entries(DICT.zh)) {
  assert.equal(typeof v, 'string', `zh.${k} 应为字符串`)
  assert.ok(v.trim().length > 0, `zh.${k} 不应为空`)
}
for (const [k, v] of Object.entries(DICT.en)) {
  assert.equal(typeof v, 'string', `en.${k} 应为字符串`)
  assert.ok(v.trim().length > 0, `en.${k} 不应为空`)
}

// 占位符一致性：zh 与 en 同一个键里出现的 {name} 必须一致
// （不一致会导致某种语言下 {list} 之类原样留在界面上）
for (const k of zhKeys) {
  const ph = (s) => (String(s).match(/\{(\w+)\}/g) || []).sort()
  assert.deepEqual(ph(DICT.zh[k]), ph(DICT.en[k]), `占位符不一致：${k}`)
}

// ② locale/*.json 的键集一致
const zhJson = JSON.parse(readFileSync(path.join(here, 'locale', 'zh.json'), 'utf8'))
const enJson = JSON.parse(readFileSync(path.join(here, 'locale', 'en.json'), 'utf8'))
const jsonPageKeys = (o) => Object.keys(o.page || {}).sort()
assert.deepEqual(
  jsonPageKeys(zhJson),
  jsonPageKeys(enJson),
  'locale/zh.json 与 locale/en.json 的 page 键集必须一致',
)
for (const k of jsonPageKeys(zhJson)) {
  assert.equal(typeof zhJson.page[k], 'string', `zh.json page.${k} 应为字符串`)
  assert.equal(typeof enJson.page[k], 'string', `en.json page.${k} 应为字符串`)
  assert.ok(zhJson.page[k].trim().length > 0, `zh.json page.${k} 不应为空`)
  assert.ok(enJson.page[k].trim().length > 0, `en.json page.${k} 不应为空`)
}

// ③ 内联字典与 locale/*.json 对齐
//    内联用 'page.xxx' 平铺，JSON 用 page: { xxx: ... } 嵌套 —— 归一后比较。
const flatJson = (o) => {
  const out = {}
  for (const [k, v] of Object.entries(o.page || {})) out[`page.${k}`] = v
  if (o.nav && o.nav.label) out['nav.label'] = o.nav.label
  return out
}
const flatZh = flatJson(zhJson)
const flatEn = flatJson(enJson)

// 内联字典里以 'page.' 开头的键 == JSON 的 page.* 键（JSON 里另有 nav.label）
const inlinePageKeys = zhKeys.filter((k) => k.startsWith('page.')).sort()
const jsonFlatKeys = Object.keys(flatZh).filter((k) => k.startsWith('page.')).sort()
assert.deepEqual(
  inlinePageKeys,
  jsonFlatKeys,
  '内联字典的 page.* 键集必须与 locale/*.json 一致（否则两处文案会各说各话）',
)

// 同名键的文本必须一致（内联是 JSON 的副本，不是另写一份）
for (const k of inlinePageKeys) {
  assert.equal(DICT.zh[k], flatZh[k], `zh 文案不一致：${k}`)
  assert.equal(DICT.en[k], flatEn[k], `en 文案不一致：${k}`)
}

// nav.label 两边也要一致
assert.equal(DICT.zh['nav.label'], flatZh['nav.label'], 'zh nav.label 不一致')
assert.equal(DICT.en['nav.label'], flatEn['nav.label'], 'en nav.label 不一致')

// ④ client.js 里用到的每个 t('…') 键都必须在字典里（防止拼错 key 显示裸 key）
const used = new Set()
for (const m of clientSrc.matchAll(/\bt\('([^']+)'/g)) used.add(m[1])
for (const k of used) {
  assert.ok(DICT.zh[k] !== undefined, `client.js 用到的键 ${k} 不在字典里`)
  assert.ok(DICT.en[k] !== undefined, `client.js 用到的键 ${k} 不在英文字典里`)
}

// ⑤ 反向：字典里的键都应被用到（避免留下孤儿文案，提示该删还是该用）
const usedPage = new Set([...used].filter((k) => k.startsWith('page.')))
const orphan = inlinePageKeys.filter((k) => !usedPage.has(k))
assert.deepEqual(orphan, [], `字典里有未被使用的键（该删或该用）：${orphan.join(', ')}`)

console.log(
  `OK   双语一致性测试全部通过（${zhKeys.length} 个键 · zh/en 键集一致 · 占位符一致 · 与 locale/*.json 同源 · 无裸 key）`,
)
