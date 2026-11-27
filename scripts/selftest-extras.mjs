// 扩展包「卸载清单」不变量测试（1.2.4）
//
// 背景（2026-11-21 测试机实测的缺陷）：点「卸载扩展包」曾把 numpy 一起卸掉，
// 于是 `import markitdown` 直接段错误 —— markitdown 无条件 import magika，
// magika → onnxruntime，onnxruntime 缺 numpy 时不是抛异常而是**访问冲突崩进程**
// （0xC0000005，faulthandler 栈指向 onnxruntime/capi/_pybind_state.py）。
// 本测试把「卸载清单永不含 numpy / 安装清单仍含 numpy（恢复语义）」钉死。
import assert from 'node:assert'
import {
  PY_EXTRA_PKGS,
  PY_EXTRA_MODULES,
  PY_EXTRA_UNINSTALL_PKGS,
  PY_BASIC_PKGS,
} from '../lib/provision.js'

// 1. 卸载清单**绝不能**含 numpy —— 这条是本次缺陷的回归钉子
assert.ok(!PY_EXTRA_UNINSTALL_PKGS.includes('numpy'),
  '卸载扩展包不得卸载 numpy：markitdown → magika → onnxruntime 硬依赖它，缺了会崩进程')
assert.ok(!PY_EXTRA_UNINSTALL_PKGS.some((p) => p.toLowerCase().startsWith('numpy')),
  '连 numpy 的变体名也不许出现')

// 2. 安装清单保留 numpy（「恢复语义」：用户误删后能一键补回；与桌面端 PY_EXTRA_PKGS 同源）
assert.ok(PY_EXTRA_PKGS.includes('numpy'), '安装清单应显式点名 numpy（恢复语义）')

// 3. 卸载清单 = 安装清单去掉 numpy，一项不多一项不少（防止将来只改一边导致漂移）
assert.deepEqual(
  [...PY_EXTRA_UNINSTALL_PKGS].sort(),
  PY_EXTRA_PKGS.filter((p) => p !== 'numpy').sort(),
  '卸载清单必须恰好是「安装清单减去 numpy」',
)

// 4. 扩展包与基本包不能重叠（重叠会导致「卸扩展包」误伤基本环境）
const basic = new Set(PY_BASIC_PKGS.map((p) => p.toLowerCase()))
for (const p of PY_EXTRA_UNINSTALL_PKGS) {
  assert.ok(!basic.has(p.toLowerCase()), `扩展包 ${p} 不应出现在基本包里（会互相误删）`)
}

// 5. 导入名清单仍覆盖四项（状态行靠它判断「已安装」；numpy 恒在，故状态仍诚实）
assert.deepEqual([...PY_EXTRA_MODULES].sort(), ['dateutil', 'numpy', 'pandas', 'tzdata'])

console.log('OK   扩展包卸载清单测试通过（不含 numpy / 安装仍点名 / 恰好等于安装减去 numpy / 与基本包不重叠）')