# dsh-python-office-tools

把本机 Python 环境桥接成 DeepSeek Harness（DSH）的 12 个 AI 工具；安装器内嵌（自举），不依赖 DSH-Desktop。

English version: [README.en.md](./README.en.md)

> **溯源**：本插件原为 [White-Egret/DSH-Desktop](https://github.com/White-Egret/DSH-Desktop) 自带的 Python 能力桥接（`py-bridge` + `py-bridge-bundle`，桌面端「基本安装」负责装依赖、释放代码、写配置），现独立打包：安装器职责（Python 探测 / venv / pip 装依赖 / 释放 .py / 自填 spawn 参数）已搬进插件本体。Python 侧 12 个源文件（`py-bridge/*.py`）与桥接协议原样保留自上游项目，特此致谢。

## 功能

12 个工具：`convert_file_to_markdown`（三路路由）、`convert_files_to_markdown`（批量，仅本地引擎）、`markitdown_capabilities`、`read_docx_text` / `generate_word_report`、`read_pptx_outline` / `add_resized_image_to_pptx`、`read_excel_data` / `create_styled_excel`、`execute_python_sandbox`（受限沙箱）、`get_python_environment_info` / `describe_python_capabilities`。

**沙箱边界**（`execute_python_sandbox`）：禁止导入 os / sys / subprocess / socket / io / pathlib 等系统、网络与路径模块（`SandboxImportBlocked`）；eval / exec / compile 已移除，`__import__` 为只按白名单放行的版本。**内置 `open` 与白名单文档库可以按路径读写文件 —— 沙箱不是文件权限边界**（文件权限归 DSH 自己的沙箱/审批层）。

三路转换：**fast**（本地 anydoc 优先、markitdown 兜底，DOCX/CSV/干净文本层 PDF/LaTeX）→ **structural**（云端引擎：付费 DeepSeek OCR 可选，免费 OXR 兜底，双栏/表格/试卷类）→ **accuracy**（页面渲染成图交 Agent 读，逐字引用/早期印本/手写）。竖排与 OCR 藏字自动识别；早期印本自动转 accuracy 附转写规则。

## DeepSeek OCR（付费第四引擎，默认关闭）

设置页 **Settings → Python 办公工具** 有「DeepSeek OCR」开关：

- **开启后**：structural 路的现代件（表格 / 竖排 / 词典 / 现代扫描）优先调用 DeepSeek 官方 OCR（`api.deepseek.com/v1/tools/ocr`，**1.5 元/千页**、按成功页数计费，每次交付的 note 写明页数与预估花费）；输出命中早期印本信号（长 s 误 f）自动升级 Agent 视觉；失败 / 无 key / 余额不足自动回落免费 OXR。
- **关闭（默认）**：行为与没有这个引擎完全一致，零花费。`prefer="layout"` 永远指免费 OXR，不会进付费路。
- **API Key**：本页面不存储 key。读取顺序为系统环境变量 `DSH_DEEPSEEK_API_KEY` → 凭据文件 `<DSH_HOME>\.credentials.yaml` 的 `DEEPSEEK_API_KEY` 字段；设置页只显示「检测到（来源）/ 未检测到」。
- 开关写在 `<DSH_HOME>/py-bridge-office-tools/plugin-settings.json`，卸载插件即清空（重装回到默认关闭）。

## 安装

前置：**Python ≥ 3.10** —— 系统里有就直接复用（从不重装本体）。没有时，在设置页点 **「安装 Python」** 按钮自动安装官方 Python：解析最新稳定版（**尊重工具链上限**：markitdown 要求 <3.15，所以装的是 3.14 系列补丁版而非 3.15+ —— 装 3.15 会让 pip 把 markitdown 解回 extras 拆分前的 0.0.2 老包，把 pandas/dateutil/tzdata 一整套扩展包被动带入，依赖边界与已验证行为双双失守）→ 官方发布页取 SHA-256 严格比对 → `/passive` 静默 per-user 安装、不弹 UAC，**下载/校验/安装/依赖全程在「任务」卡逐行可见**。装完**核对落点**：选了自定义目录但安装器忽略了 TargetDir（3.15 起 full installer 已弃用，实测会静默装到默认位置还返回 0）时，插件中止并报告实际位置，绝不静默接受。可先填 **「安装位置」**（留空 = 官方默认；校验规则与桌面端同源：拒系统目录 / Program Files 整树 / 盘根 / UNC，非法值拒绝保存、安装时绝不静默回落到默认位置），也可以点 **「浏览…」** 用系统文件夹对话框选（宿主挂载了原生选择器时出现；选中即校验即保存）。本体安装刻意**不是**首次加载自动跑的 —— 自动装会抢在用户填目录之前（用户实测反馈，2026-11-18）。也可在配置 `pythonPath` 显式指定 —— 指定的解释器不可用会**直接报错**，绝不静默装一个新的顶替。

**安装包缓存**：官方安装包校验通过后存入 **npm 缓存目录下的 `dsh-python\`**（默认位置 = 问 npm `config get cache` 拿到的实际缓存根，即桌面端「npm 缓存位置」配的那里，与桌面端 OnlyOffice 安装包的 `dsh-office\` 同处一家 —— 安装包缓存集中在同一盘同一目录，清理磁盘只需看一处；刻意不放 DSH_HOME）。下次装同一版本**直接复用、不再下载**（设置页的「安装包缓存」行能直接看到已缓存了几个包、多大）。命中判据是「本地文件的 SHA-256 == 本次从官方发布页取到的 SHA-256」——哈希对不上就地删掉重下，绝不拿来源不明的 exe 去装（与桌面端 OnlyOffice 安装包的缓存纪律同款）。下载带**断点续传**（最多 4 次尝试，慢链路中断不再白下）。**pip 的包缓存同根存放**（`dsh-python\pip-cache\`，走 `PIP_CACHE_DIR`，不碰用户的 pip.conf）——重装依赖命中缓存时秒装，清理时与安装包一个目录全收。要改位置在配置里填 `installerCacheDir`。

```sh
dsh plugin --profile <name> add <目录|tarball|包名>
```

### 从 npm 安装（推荐）

```sh
dsh plugin --profile <name> add dsh-python-office-tools
```

### 从 GitHub 安装

本仓库即插件本体，DSH 支持直接从 Git 仓库安装（钉 commit 更稳，避免分支移动导致装到不同代码）：

```sh
# 钉到某个 commit（推荐：可复现）
dsh plugin --profile <name> add github:White-Egret/dsh-python-office-tools#<commit>

# 或装分支最新版（分支移动就会拿到新代码）
dsh plugin --profile <name> add github:White-Egret/dsh-python-office-tools
```

### 从 tarball 安装

Releases 页提供打包好的 `.tgz`（等价于 `npm pack` 的产物）：

```sh
dsh plugin --profile <name> add ./dsh-python-office-tools-1.2.10.tgz
```

> 仓库为 **public**：Git 仓库安装方式对所有人开放；也可以直接用上面的 npm 安装方式（省去手动下载）。

### 从本地目录安装（开发用）

```sh
dsh plugin --profile <name> add D:\path\to\dsh-python-office-tools
```

首次加载自动 provisioning（后台，不阻塞 DSH 启动）：释放 `py-bridge/*.py` 到 `<DSH_HOME>/py-bridge-office-tools/` → 建独立 venv（`<DSH_HOME>/py-venv-office-tools/`）→ `pip install` 基本依赖 + `dsh-python-bridge` → spawn 桥接、注册 12 工具。

> **装好 ≠ 就绪，先别急着重启。** 插件页显示「已安装」只代表 npm 层完成；上面的 provisioning（建 venv + pip 下载依赖）还在后台跑，通常要几分钟。此时请打开 **设置页 →「Python 办公工具」** 观察：等 **基本依赖「齐全（12 个工具可用）」、桥接进程「运行中（已注册 12 个工具）」两行全绿**（进度可在「任务」卡逐行看到），再重启 DSH。**中途重启会打断 pip**：中断的 provisioning 不落成功戳，下次启动会把半成品 venv 清掉、从干净基线**整个重来**（不是续传；pip 缓存命中能快一些，但已完成的下载解压白费）。万一真打断了，也不损坏任何东西——等它下一次自己跑完即可。

## 在哪里设置

**设置页 →「Python 办公工具」**（首层页面，排在所有内置设置页之后）。所有操作都在这里：装 Python、选安装位置、装/卸数据分析扩展包、DeepSeek OCR 开关、看任务进度。

插件详情页（左栏 **Plugins → 本插件**）保留一行状态摘要并指向上面的设置页 —— 完整设置不在那里，免得用户往下滚。

## 数据分析扩展包（可选）

设置页 **Settings → Python 办公工具** 一键安装 `pandas / python-dateutil / tzdata`（同一个 venv，不影响系统 Python；装上即用）。

**关于 numpy**：它不在这颗按钮的安装清单里 —— markitdown 无条件 `import magika`，而 `magika → onnxruntime` 硬依赖 numpy，所以 numpy 随基本安装本来就在。**「卸载扩展包」只卸上面三项、保留 numpy**：缺 numpy 时 onnxruntime 不是抛异常而是**访问冲突崩进程**（0xC0000005），连 `import markitdown` 都会段错误。卸载后插件会真跑一次**插件自己的转换路径**（桥接的 magika 占位 + 惰性构造 MarkItDown）做健康检查。

> **已知平台问题（上游，不影响插件工具）**：在部分 Python 3.14 / Windows 机器上，`magika → onnxruntime` 的**原生扩展初始化**会直接访问冲突（0xC0000005），表现为裸 `import onnxruntime` / `import magika` / `import markitdown` 崩进程（Python 异常都来不及抛）。插件从不需要 onnxruntime —— 桥接在 import markitdown 之前装了 magika 占位，所以 12 个工具与文档转换全部正常。**1.2.6 起**，provisioning 还会把同一个占位以 `magika_stub` 模块 + `magika-stub.pth` 的形式挂进 venv 的 site-packages：你自己的脚本写 `import magika_stub` 再 `import markitdown` 就不会再撞上它（只影响 magika 的文件类型猜测，markitdown 退回扩展名判断，与桥接运行时一致）。这仍然是**绕开**而不是修好 onnxruntime 本身（插件不会替你去改第三方包）。

## 如何卸载

**直接点插件详情页右上角的红色「卸载」按钮即可** —— 无需先点别的按钮。宿主移除插件时会**自动**清掉独立 venv（办公包与扩展包随之全清）和桥接代码目录（含设置、日志），不会留下指向已删环境的残留。

- 唯一保留的是 **Python 解释器本体**（按纪律不动 —— 它不属于插件资产，移除请走 Windows 设置 → 应用）和 npm 缓存目录里的**安装包**（重装时秒下）。
- 判定依据是真实的 profile 清单：宿主移除顺序是「先摘 `dsh.profile.bundles` → 卸载运行时 → 再 `pnpm remove`」，本插件在卸载后**等 pnpm 落盘再复核 `dependencies`**，确认真的没 profile 依赖它才删环境 —— 所以**停用插件不会误删环境**（停用只动 bundles，依赖还在）。
- 若进程在复核前退出（卸完立刻关 DSH），下次重新安装时启动清扫会按解包时间补做，两条路互为保险。

- **Python 解释器本体不会被卸载。** 想移除本体，请使用系统包管理程序（Windows「设置 → 应用」或安装时的卸载器）。
- 若卸载后不再重装，残留仅两个插件自管目录（`<DSH_HOME>/py-venv-office-tools`、`<DSH_HOME>/py-bridge-office-tools`），纯磁盘占用，可手动删除。
- 版本升级重装同样走干净基线（依赖重装一次，缓存命中约 1~2 分钟）。

## URL 与隐私

- pip 只用**真实 PyPI**（`--index-url https://pypi.org/simple` 命令行钉死，不走任何代理索引）；
- OXR 默认 `https://free-oxr.somark.cn/api/v1`（`DSH_OXR_BASE_URL` 可覆盖）。**走云端 structural 路时文件会上传到 SoMark 免费服务**（≤10MB/≤20 页）——敏感文档用 `prefer="fast"` 或自部署端点；
- DeepSeek OCR（可选、默认关闭）只走真实 `https://api.deepseek.com`，不走任何代理；开启即计费（1.5 元/千页），关闭零花费；
- 不启用 anydoc `ocr="hosted"`。

## 配置（cordis.patch.yml 行配置）

| 字段 | 默认 | 说明 |
|---|---|---|
| `pythonPath` | 空=自动探测 | 显式指定则不建 venv，依赖装入该解释器 |
| `bridgeDir` / `venvDir` | `<DSH_HOME>/py-bridge-office-tools` / `<DSH_HOME>/py-venv-office-tools` | 插件自管数据目录 |
| `cwd` | 空 | **永远不要填 bridgeDir**（Windows cwd 锁目录） |
| `entryModule` | `bridge_entry` | 桥接入口 |
| `installerCacheDir` | 空=问 npm 的缓存根拼 `dsh-python`（与 OnlyOffice 的 `dsh-office` 同级） | Python 安装包缓存目录 |
| `autoProvision` | `true` | 关闭后不自举 |
| `failOnStartupError` | `false` | 桥接失败不影响 DSH 启动 |

环境变量 `DSH_PYTHON` 与 `config.pythonPath` 等效。

## 与 DSH-Desktop 桥接插件的关系

与桌面端自带的 `@local/dsh-desktop-python-bridge` 注册**同名 12 工具**，不可共存；迁移请先停用/移除旧桥接。

已知限制：面向 Web GUI（`webServer` 注入，headless profile 不加载）；桥接进程内首次加载 numpy/pandas C 扩展在部分 Windows 机器上极慢（上游已知现象，转换链路不受影响）。

## 许可

MIT（与上游 [White-Egret/DSH-Desktop](https://github.com/White-Egret/DSH-Desktop) 一致，详见 [LICENSE](./LICENSE)）。
