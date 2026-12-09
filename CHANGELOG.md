# 变更记录

本项目自开源基线 0.1.0 起按版本记录变更。

## 0.8.4 · 2026-12-09（自动更新：装完自己起来）

**修复**

- **点更新、装完了、什么都没有**：`/S` 静默安装结束不会启动应用。electron-builder 的
  NSIS 模板里关闭这一行为的条件是 `${ifNot} ${Silent} ${orIf} ${isForceRun}`——只有带
  `--force-run` 才会 `doStartApp`。现在调用安装器时带上 `--force-run`，装完自动拉起新版本。
- **移除看护进程**：0.8.2 加的「等应用退出再装」PowerShell 看护脚本是个死结——
  安装器的 `customCheckAppRunning` 会执行 `taskkill /F /T /IM "OpinionLens.exe"`，
  `/T` 连整棵子进程树一起杀，而看护进程正是 App 的孙子进程，所以安装器一起手就把它杀了，
  日志永远停在 "starting silent install"。安装器本来就会自己处理「应用在跑」，不需要看护。

**行为说明**

- 更新流程现在是：下载 → 点更新 → 应用退出 → **约 50-60 秒无窗口**（解压 128 MB 安装包）
  → 自动打开新版本。那段空白是正常的，不是卡住。

**验证**（真机，0.8.3 安装包重复安装）：

| 步骤 | 结果 |
|---|---|
| 应用运行中直接 `/S` 安装 | 退出码 0，耗时 50 秒；安装器杀掉旧进程 |
| 装完是否自动起来（不带 `--force-run`） | **否** ← 这就是「没反应」 |
| 装完是否自动起来（带 `--force-run`） | **是**，53 秒后拉起 4 个进程 |
| 数据目录 | 保留（3019 个文件未动） |
| 快捷方式 | 仍指向真实安装路径 |
| sidecar | 启动后 6 秒就绪，窗口正常创建 |


## 0.8.3 · 2026-12-08（安装包 169 MB → 137 MB · 摘掉用不上的大依赖）

**改进**

- 安装包从 **169.9 MB 降到 136.9 MB**（安装后 653 MB → 490 MB）。做法不是换压缩算法，
  而是把运行时里「装进来却基本用不上」的库摘掉：
  `cv2` 71.6 + `numpy` 34 + `pandas` 24.5 + `matplotlib` 18.4 + `jieba` 7.5 + `fontTools`
  合计约 160 MB staging。为此先改了 MediaCrawler 的 import 结构（见下），再在打包时整包删掉。
- 顺带记录一个结论：**NSIS 的 `compression` 档位对产物几乎无效**——实测 normal / maximum / store
  三种设置打出来分别是 178,143,032 / 178,143,033 / 178,143,028 字节，差 5 个字节。
  体积只能靠内容减。

**行为变化（已知、可接受）**

- **抖音登录不再自动拖动滑块**：滑块识别依赖 cv2/numpy，安装包不再带。现在检测到滑块会
  跳过自动破解，请在打开的浏览器窗口里手动完成验证。原来的逻辑在缺 cv2 时更糟——
  重试 20 次后 `sys.exit()` 会把登录进程杀掉。
- **贴吧二维码少了「能被 cv2 解码」这层强校验**：退回几何+纹理判断（缺解码器时才会发生；
  本地开发装了 cv2 的环境行为不变）。
- 词云（wordcloud / jieba / matplotlib）不再随包分发。engine 本来就用占位模块替换
  `tools.words`，所以功能上和之前一致。

**内部**

- MediaCrawler 快照仓库改为 `29bf2b4`：`tools/slider_util.py`、`tools/easing.py`、
  `tools/words.py`、`media_platform/bilibili/core.py`、`media_platform/douyin/login.py`
  五个文件把大依赖从模块级 import 改成按需加载（详见快照仓库的 `SOURCE_NOTE.md`）。
- 打包脚本新增「依赖缺席断言」：剪掉的包如果在运行时又出现，构建直接失败，避免体积悄悄涨回去。


## 0.8.2 · 2026-12-08（自动更新静默安装修复 · 设置页信息架构 · 顶栏细节）

**修复**

- **「点了更新、程序关了、版本没变」**：静默安装的看护进程原来用 `spawn(..., { detached: true, stdio: 'ignore' })` 启动。
  Windows 上 `detached` 等价于 `DETACHED_PROCESS`，`powershell.exe` 拿不到控制台会**以退出码 0 直接结束、脚本一行都不执行**
  （表现为 `install.log` 从未生成）。改为由一个前导 PowerShell 用 `Start-Process` 二次拉起看护脚本：
  实测能真正执行、且活过主进程退出。
  > 注意：**0.7.7 / 0.8.1 里没有这个修复**，从更早版本升上来的用户需要手动装一次 0.8.2，之后的版本才会走应用内自动更新。

- 顶栏状态条的文字与加粗段基线错开（「本地服务」和「在线」不在一条线上）：加粗段原本用等宽数字字体，
  中文混排时基线偏移，改为继承正文字体并统一 `line-height`。

**改进**

- 顶栏「版本」改为可点击按钮：鼠标悬浮（或键盘聚焦）静默检查一次是否有新版本（5 分钟内复用结果），
  有更新时显示「新版本 vX」并变黄；点击直达「设置 → 软件更新」。
- 设置页拆分为 7 个 tab：模型 API / 通知推送 / 定时采集 / 账号池 / **数据与启动** / **软件更新** / **关于**。
  数据目录、开机常驻、目录与诊断归「数据与启动」；更新相关归「软件更新」；「关于」只留版本信息、开源协议、密钥隐私与支持说明。
- 设置页信息层级：卡片标题深色、正文 `--ink-2`、说明文字 `--ink-3`，长段落不再一片近黑；
  「事件订阅」不再在中文标签下印 `run.finished` 这类内部事件码（改成悬浮提示）。


## 0.8.1 · 2026-12-08（构建修复：MediaCrawler 改用私有快照仓库）

**新增**
- 构建修复：MediaCrawler 改用私有快照仓库（上游已删库）

**详情**
- 上游 `NanmiCoder/MediaCrawler` 于 2026-12 归档并删除全部历史代码，原固定 commit `b059657` 在公网已不存在，
  0.8.0 的 Release 流水线因此失败。
- 源码改由私有快照仓库 `SolitudeZY/MediaCrawler-source` 提供（非 fork，single commit `4510b60`，
  内容等于上游 `b059657` 的源码树，另加 `SOURCE_NOTE.md` 记录来源与许可）。
- CI 用只读部署密钥（`secrets.MC_DEPLOY_KEY`）拉取；`setup_mediacrawler.ps1` 新增
  `-SshKeyPath` / `-ArchiveUrl` / `-FromLocal` / `-SkipSync`，并支持
  `MC_ARCHIVE_URL` / `MC_REPO_URL` / `MC_REF` / `MC_SSH_KEY_PATH` 环境变量覆盖，无需改代码换源。
- 应用功能与 0.8.0 一致，无行为变更。


## 0.8.0 · 2026-12-07（采集量可选 · 本地情感分析 · 通知即报告 · 分享链接 · Word 导出 · 定时采集与托盘常驻）

三件事：**采集量能选、情感分析不再必须花钱、通知直接给报告结论**。

### 采集量提为一等选项（不再藏在高级参数里）

- 「采集任务 → 新建」表单新增独立的**采集量**区块（采集平台之后、账号策略之前），四档：
  快速 15 条/20 评论、标准 60 条/20 评论、深度 200 条/30 评论、自定义（1–1000 条，可关评论）。
  「快速」与旧默认值完全一致，老用户行为不变，提交字段仍是 `max_notes / comments / max_comments`。
- 选完实时给出**上限预估**：`平台数 × 关键词数 × 条数` → 内容上限，再乘评论上限 → 评论上限；
  并按当前并发给「约 X–Y 分钟」的保守估算（标注估算）。条数 ≥100 或估算超 2 小时时提示风控与磁盘占用。
- 高级参数区同步瘦身：只剩「速度与风控 / 翻页与二级评论 / 平台筛选」，「恢复默认」不再把采集量一起改回 15。

### 情感分析：内置本地词典，零成本离线

- 新增 `app/sidecar/sentiment_local.py`（算法）+ `sentiment_lexicon.py`（词表：正面 370 / 负面 445 /
  短语 219 / 否定词 41 / 程度副词 41 / 模板噪声 30），纯标准库实现，**不再出现「没配模型 → 全部 neutral → 风险恒为低」**。
- 算法：最长匹配取词 → 修饰语回看（否定 ×(-0.8)、程度副词乘倍率）→ 转折句按「后半句为准」加权 →
  感叹号微调 → `tanh` 饱和。`reason` 记录命中词与权重，报告可复核。
- 引擎可在「设置 → 模型 API → 情感分析」切换：自动（默认）/ 本地词典 / 模型分析；选模型但未配置时回退本地并记 warning。
- 行业词自备：`<data-dir>/sentiment_words.txt`，每行 `词 权重`，按 mtime 热加载。
- 新增「清空打标缓存」（`POST /api/reports/sentiment-cache/clear`）：缓存按文本哈希命中、不随引擎失效，
  换引擎后需清一次才会重新打标。

### 通知内容 = 报告摘要（而不是「已生成」状态播报）

- 报告事件（`report.finished` / `report.degraded`）现在带 `digest`：窗口、声量（内容/评论拆分）、
  负面占比、风险等级、负面内容数、最热负面内容、情感引擎来源。
- 通知**标题直接写结论**（`舆情报告 · 中风险 · 负面 12.4%`），锁屏上就能判断要不要点开；
  正文按 窗口 → 声量 → 占比/风险 → 重点 → 情感来源 → 入口 排列。
- 隐私模式语义不变：`minimal`（默认）只给聚合数字，`standard`/`detailed` 才追加报告标题与一条内容标题；
  `report.failed` 仍走「报告号 + 原因」。

> 兼容性：sidecar REST 只新增接口与字段，未改动既有字段语义；旧的 `max_notes` 默认值、旧报告与旧缓存均可正常读取。

### 报告分享链接 + Word 导出 + 定时采集

**分享链接（只读）**

- 新增 `POST /api/reports/{id}/share` 与公开页 `GET /s/{token}`：把某版报告变成一条可发给别人的链接，
  对方浏览器打开只能看 HTML，不能采集、不能改任何东西。默认 7 天有效，可随时撤销（立即失效）。
- 分享的是**当时版本的快照**，后续修订不影响已发出的链接；页面带 `no-store` 与 `no-referrer`。
- 没配「对外地址」时链接只能本机打开，弹窗会照实提示；配了 Tailscale 之类的地址后即可对外。

**Word 导出（带样式配置）**

- 新增 `POST /api/reports/{id}/docx`：用上次生成时落盘的数据包 + `narrative_v{n}.json` 渲染八章 .docx，
  落盘 `<data-dir>/reports/<id>/v{n}.docx`，导出后自动用系统默认程序打开。
- 新增 `GET/PUT /api/reports/docx-style` 与「Word 样式」弹窗：字体（中/西）、五处字号、行距、页边距、
  标题/正文颜色、首行缩进、表格边框、页脚页码与页脚文字。
  **默认宋体正文 + 黑体标题 + 近黑**，不用 Word 主题蓝——一打开就像人排的报告。
- 实现是零依赖手写 OOXML（`docx_writer.py` 组装、`report_docx.py` 映射章节），**没有引入 python-docx**，
  打包链路与运行时体积零变化。
- 容错：数据包缺字段、没有 AI 叙述、事件列表为空、甚至类型全坏，都能生成可打开的文档（最差是标题+窗口两行）。

**定时采集 + 后台常驻**

- 新增 `app/sidecar/scheduler.py`（进程内调度，20 秒一拍）与 `/api/schedules` CRUD：
  时间（HH:MM）+ 星期 + 关键词 + 平台 + 采集量 + 「跑完自动出报告」，到点自动采集并生成报告。
- 策略：串行（同时只跑一个）、不抢用户（手动采集在跑就跳过）、**错过不补**（过期 >6 小时顺延并标 `missed`）。
- Electron 新增 `--tray`：只起 sidecar + 右下角托盘，不创建主窗口、不加载前端；托盘菜单含
  「打开舆见 / 在浏览器打开报告目录 / 开机自动启动 / 退出」，关窗不停服务，退出走原有清理链路。
- 「设置 → 关于 → 启动与常驻」新增开机自启开关（`setLoginItemSettings({args:['--tray']})`，静默进托盘）。
- `--tray` 与 `--screenshot` 同时出现时让位给截图，selftest / 安装包验收的既有入口行为不变。

## 0.7.7 · 2026-12-02（更新下载：断点续传 + 空闲超时 + 复用已下载）

**修复「下载完成又跳回 0%、速度突然变慢」**
根因：0.7.5 的 `net` 下载器给整次下载设了 **60 秒总超时**。169 MB 在 2–3 MB/s 的链路上要 60–90 秒，
一到 60s 就被判失败 → 回退到旧的 https 实现 → **从 0 重新下载**（进度归零），而 https 那条路本身更慢。

改法：
- **空闲超时**替代总超时：只有连续 45 秒收不到数据才判失败，另设 30 分钟总上限兜住彻底卡死；
- **断点续传**：写入 `<安装包>.part`，重试/回退时用 `Range: bytes=N-` 续传，进度从 N 起算；
  `net` 失败回退 https 时**继续用同一份 .part**，不再从头下；
- **复用已下载**：目标文件存在且 ≥10 MB 且 `MZ` 头合法时直接复用，不再重下（上次可能卡在安装而不是下载）；
- 下载完成后先校验 `.part` 再 rename 成正式文件，避免把半截文件当安装包；
- 失败时保留 `.part`，下次点更新自动续传。

实测（本机，169.87 MB）：
- 首次下载 81.9s 完成，进度 1%→100%，无中途重置；
- 造 20 MB 断点后重试：日志「从 20.0 MB 处续传」，进度从 12% 开始，59.1s 完成，最终大小 178,123,983 字节；
- 再次调用：0.0s 返回 `reused:true`。

## 0.7.6 · 2026-12-02（关于页显示安装位置 · 更新链路验证版）

- 设置 → 关于 → 「版本与运行状态」新增 **安装位置** 一行与「打开安装目录」按钮
  （打包版显示实际安装目录，例如 `E:\舆见\OpinionLens`；开发模式不显示）
- 本版用于验证 0.7.5 修好的一键更新链路：0.7.5 里静默安装已带 `/D=<安装目录>`
  且改为「应用退出后由看护进程安装」，从 0.7.5 点「立即更新并重启」应能真正升级到本版
- 安装日志位置：`%TEMP%\OpinionLens-update\install.log`

## 0.7.5 · 2026-12-02（修复一键更新装不上）

**修复：点「立即更新并重启」后应用自己关掉、但版本没变**
两个真实原因，都修了：

1. **静默安装没带安装目录**：NSIS 静默安装不带 `/D=<目录>` 时会装到默认路径
   `%LOCALAPPDATA%\Programs\OpinionLens`；自定义安装位置（如 `E:\舆见\OpinionLens`）的旧版本原地不动，
   于是「更新成功、重启还是旧版」。现在按当前可执行文件所在目录传 `/D`。
2. **应用没退出就开装**：NSIS 在静默模式下发现应用仍在运行会**直接中止且无提示**。
   现在改为「看护进程」：先把安装脚本（UTF-8 BOM 的 `.ps1`，避免 PowerShell 5.1 按 ANSI 解析中文路径乱码）
   写入更新临时目录并 detached 启动 → 应用退出 → 看护进程等 PID 消失后再执行 `/S /D=<目录>`
   → 安装器退出码写进 `%TEMP%\OpinionLens-update\install.log` → 3 秒后若应用没被安装器拉起则主动拉起。

**其他**
- 开发模式（未打包）显式拒绝静默安装，避免把 electron 目录当安装目录
- 静默安装改 `windowsHide: true`，不再闪窗口

## 0.7.4 · 2026-12-01（报告标题由 AI 生成 · 去掉示例品牌）

**报告标题**
- 标题不再固定为「示例科技舆情监测报告」，改为优先级：
  **用户显式标题 > AI 根据关键词与内容生成的标题 > `<关键词>舆情监测报告` > 「舆情监测报告」**
- AI 标题要求：6–40 字、不含日期、不含「周报」、**不许直接抄关键词**（抄了会被判为不合法并丢弃回落）；
  形如「劳务派遣与外包用工舆情监测报告」
- 标题在渲染前确定，并同步写进数据包、stats 与任务记录；修订报告不重命名

**去示例品牌**
- `build_report_package` / `compute_stats` 的 `brand` / `title` 默认值清空：空时 brand 取**第一个关键词**、
  title 取「<brand>舆情监测报告」
- 品牌词表改为按真实品牌动态生成（原名 / 去公司后缀 / 去行业后缀）；「示例」系列只在品牌为空或示例数据时兜底
- CLI 的 `--brand` / `--title` 默认值同步

**实测**
- 真实库（关键词「德科外企」，窗口 2025-12-29~2026-12-01，313 条）：无 AI 时标题 = **德科外企舆情监测报告**，
  品牌 = 德科外企，数据包里「示例科技」出现 **0** 次
- 注入假 AI 标题（劳务派遣与外包用工舆情监测报告）后：package / stats / 任务标题三处同步，
  HTML 的 `<title>` 与 `<h1>` 都是该标题

## 0.7.3 · 2026-12-01（更新卡片可读性 · 下载提速 · 设置页顶部 tab）

**更新体验**
- 更新说明改为**渲染 Markdown**（标题/列表/粗体/代码/链接），不再是 `## **` 原文；渲染前整体转义，
  链接仅允许 https（`rel="noopener"`）
- 说明区**滚动位置不再被重置**：下载进度重渲染改为节流（≥500ms 或百分比变化 ≥1%），
  并保存/恢复 `data-keep-scroll` 元素的 `scrollTop`
- 下载改用 **Electron `net`**（Chromium 网络栈：HTTP/2 / 连接复用 / 系统代理），失败回退原 https 实现；
  结束校验实际字节数 == `Content-Length`，重定向目标仍走域名白名单
  （同机同资源 Range 16MB 复测：net 6.0 MB/s，https 4.1 MB/s 且出现过 6 秒零字节停滞/ECONNRESET——
  用户看到的「1 MB/s 挪动」主要来自停滞与重试）

**界面**
- **设置页改为顶部 tab**：与「报告中心 / 采集任务」一致的 `.section-tabs`，四项（模型 API / 通知推送 /
  账号池 / 关于）横向排列，面板吃满整宽；键盘左右键切换，窄屏可横向滚动；移除旧的左侧竖排样式

**开发**
- e2e 直接启动 `electron.exe` 并隐藏窗口（不再闪 cmd 黑框）；`--dev` 不再自动打开 DevTools（需 `--devtools`）

## 0.7.2 · 2026-12-01（下拉框重做 · 报告美化 · 时间窗口放开）

**界面**
- **下拉框全部换成自绘组件**：原生 `<select>` 是系统控件——无边框、选中项系统深蓝，展开列表由 Windows 绘制
  （CSS 改不动）。新组件保留原生 select 作为数据源（`value` / `change` 全兼容），外面套主题化的
  combobox + listbox 浮层：宽度对齐、下方不足自动上翻、限高滚动、↑↓/Home/End/Enter/Esc 键盘操作、
  `MutationObserver` 自动增强动态出现的下拉。
- 原生 `input[type=time|date]` 与 select 关闭态统一到 `.input` 的描边/圆角/高度；日历图标与日期字段聚焦色跟随主题。
- **DevTools 不再自动弹**：`--dev` 不再顺带打开 F12，需要时显式 `--devtools`；
  E2E/截图模式（`--e2e-hidden`）强制不打开。
- E2E 改为直接启动 `electron.exe` 并隐藏窗口，不再每次闪一个 cmd 黑框；
  `--e2e-hidden` 改为「透明度 0 + 离屏 + 不抢焦点」，截图可靠且不打断全屏应用。

**报告**
- **时间窗口不设上限**：删除 `MAX_WINDOW_DAYS=366`，只校验起止顺序；多年/全量窗口可用。
  趋势图仍按 90 天聚合（可读性），窗口更长时报告里注明「数据窗口 N 天，趋势图仅展示最近 90 天」。
- **「周报」统一改为「报告」**：默认标题、tab、按钮、空态、封面、AI 叙述提示词、章节标题
  （本周→本期、下周→下一步）；历史报告标题保持原样。
- **图表1 重做**：平台柱改为 7 色可区分、圆角、半透明；合计折线改深色 2.5px + monotone 平滑 +
  渐变填充 + 白描边小圆点，图例用「方块 = 平台 / 线 = 合计」区分；Y 轴 0 起 + grace、网格淡化、
  X 轴最多 12 个刻度、tooltip 分色；顺带修掉 footer 把合计重复计入的 bug。
- **中性样本兜底**：当窗口内没有负面（或正面）内容时，按互动量从**中性**内容里取 Top 3 填入「重点」表，
  行内标「中性样本」并说明「本期无明显负面/正面内容，以下为互动量最高的中性样本，供人工复核」；
  兜底样本不参与负面占比与风险等级判定。

**开发与发布**
- 新增 tag 触发的发布流水线（`.github/workflows/release.yml`）：版本一致性校验（tag vs package.json /
  lock / version.py）→ 构建 staging + NSIS → 自动发布 Release；首次真实运行已验证通过。
- `build_installer.ps1` 增 `-CI`（输出 `build-summary.json` 与 `##BUILD_SUMMARY##`）。
- 安装包完整性校验：`app:runUpdateInstaller` 只接受 ≥10 MB 且 `MZ` 头的文件。

## 0.7.1 · 2026-12-01（并行采集修复 · 报告关键词可自定义 · 一键更新）

**修复**
- **平台并行时「table xxx already exists」导致整轮采集失败**：每个 engine 子进程都会调用上游
  `database.db.init_db()`，它内部是一次 `Base.metadata.create_all`（先反射再建表，且一次建所有平台的表）。
  并行时多个进程同时反射到「表不存在」，一个建表成功、其余撞 `already exists`，事务中断后还可能漏建表。
  串行时代进程先后执行，从不触发。
  修复：新增 `app/engine/db_init.py`，以数据库文件为界加**跨进程文件锁**（`<db>.init.lock`，进程崩溃由内核
  释放）+ **幂等重试**（重新反射、跳过已存在表、补齐剩余表）；建表成功后一次性把 sqlite 调到
  `journal_mode=WAL` + `synchronous=NORMAL`，减少并发写时的 `database is locked`。
  新增 `tests/python/test_db_init.py`（14 项，仅标准库，含 4 进程真实并发建表）。
- **报告「没有匹配数据」**：窗口内 22 条内容被关键词整串匹配全部滤掉——正文写的是「外企德科」，关键词是
  「德科外企」。文本相关度改为**语序容忍**（3 字及以上：全部字符出现 + 至少一个相邻双字片段出现），
  2 字词不做乱序匹配，同字散落（德国/科技/外贸/企业）不算命中。
  无数据文案也改为摊开过滤计数：「发布时间不在窗口内 31 条 · 关键词不相关 22 条」，并按占比给建议。
- **`--no-sidecar` 调试模式不再空转重试**：以前引导页每 3 秒重试、显示「已尝试 20 次」，调试模式下 sidecar
  永远不会起来。现在标题改为「界面调试模式（已跳过本地服务）」，重试行显示「不自动重试」，定时器清零，
  「重新连接」换成「复制启动命令」。
- **安装包完整性校验**：`app:runUpdateInstaller` 只运行「≥10 MB 且首两字节为 MZ」的文件，
  避免 0 字节/损坏的安装包触发 Windows「此应用无法在你的电脑上运行」。

**报告关键词**
- 关键词支持**自定义输入**（回车添加、可删除 chip、去重、≤32 字、最多 10 个），不再只能从已采集词里选。
- 新增**匹配强度**：自动（推荐）/ 严格 / 宽松。`auto` 在严格命中 0 条时自动按相邻双字片段放宽，
  并在报告 warnings 里写明「已自动放宽为片段匹配（德科/外企），命中 N 条」；
  `quality.keyword_match` 记录 `{mode_used, relaxed, fragments, strict_hits, loose_hits}`。
  实测同一份数据：严格 6 条 / 宽松 17 条。

**模型 API**
- 「模型名称」支持**拉取服务端列表**并点选：`POST /api/llm/providers/models`（`/v1/models` 路径归一、
  去重、500 条上限、Anthropic 头、`{data}/{models}/纯数组` 三种返回体兼容）。浮层带搜索、↑↓/Enter、
  限高滚动（640 个模型也不撑破弹窗），失败提示「该服务不提供模型列表，请手动填写」。
- 新增**测试连接**：`POST /api/llm/providers/probe` 用当前表单值（未保存也可）做一次 ≤16 token 探测，
  错误码 `INVALID_KEY / MISSING_KEY / MISSING_BASE_URL / NO_MODELS_ENDPOINT / NETWORK` 给中文说明。
- 报告中心「未连接模型 API」提示新增**「前往配置」**，直接跳到设置并打开新增 provider 弹窗。

**一键更新**
- 新增**自动检查更新**：启动 10 秒后静默检查（每天一次），只在「设置 → 关于」提示，不弹窗打扰；
  支持「跳过此版本」与开关（状态存 `userData/update-state.json`）。
- 「立即更新并重启」：下载 → **静默安装**（`Setup.exe /S`，先停 sidecar）→ 应用退出 → 安装器拉起新版本；
  不需要再点安装向导的下一步。
- 新增 `OPINIONLENS_UPDATE_DRY_RUN=1`（只拼参数不安装）与 `--e2e-hidden`（测试窗口永不显示）。

**CI 与工程**
- 新增 `.github/workflows/release.yml`：push tag `v*` → Windows 构建（setup-uv / npm ci / 固定 commit 的
  MediaCrawler / staging + prune / NSIS）→ **版本一致性校验**（tag vs package.json / lock / version.py）→
  自动发布 Release（正文取 CHANGELOG 对应小节 + 大小 / SHA256 / 升级说明）。
- `build_installer.ps1` 增 `-CI`（写 `build-summary.json` 并打印 `##BUILD_SUMMARY##`）。
- e2e：新增断言「调试模式不自动重试」；`run_e2e.ps1` 默认 `--e2e-hidden`，测试不再抢用户屏幕。

## 0.7.0 · 2026-11-15（平台并行采集 · 采集高级参数 · 冷启动提速）

**采集更快**
- **平台并行**：采集任务默认同时跑 3 个平台（原先逐个串行）。各平台是不同站点、不同账号，并行不增加单账号风控风险；
  同一账号仍互斥。可在「高级参数」里调为 1–7；设为 1 时与旧版行为、日志格式完全一致。
- **冷启动提速**：引擎在导入上游前跳过两个本应用用不到的重模块（词云 matplotlib/wordcloud、MongoDB 驱动），
  扫码登录 / 采集的引擎启动约快 1.7 秒（契约探测 2.6–2.8s → 0.8–1.0s）。

**采集可调**
- 新建任务表单新增折叠的「高级参数」区：稳妥 / 均衡（默认）/ 快速三档预设，或逐项调整——
  每关键词条数、抓评论与上限、二级评论、起始页、请求间隔、单平台并发、同时采集平台数、
  小红书排序、抖音发布时间、微博搜索类型。参数规格只在 `app/engine/crawl_options.py` 定义一次，前后端同源校验。
- 不改动高级参数时，请求与采集行为和 0.6.0 一致。

**修复**
- 邮件通知：保存 SMTP 通道时就校验用户名（必须是完整邮箱且与发件人一致、不能含中文），
  不再要等到发送才报 `535` / `553` / `ascii codec` 错误；用户名留空时按发件人地址登录。
- 平台只有一个账号且未登录时，不再显示「已自动切换账号：默认账号 → 默认账号」，改为提示没有其它可用账号。

**工程**
- 测试、测试替身与诊断脚本从 `app/` 移到 `tests/`，产品目录只留运行时代码。
- 测试数据与演示数据统一使用虚构名称。

**行为变更**
- 采集任务默认 3 个平台并行；并行时任务日志每行带 `[平台]` 前缀。依赖旧串行顺序的调用方传 `options.platform_parallel=1`。

## 0.6.0 · 2026-11-15（工程化重构：模块拆分 · 增量轮询 · 类型全绿 · 安装包瘦身）

本轮没有堆新功能，而是把 0.5.0 之后快速长出来的代码重新整形——目标只有一个：**让它能被长期维护**。
重构后功能行为保持不变（离线自测 207 项、账号池 256 项、导出 233 项、报告 124 项、通知 248 项、
模型 API 85 项、引擎 212 项、RunManager 38 项全绿，Electron 端到端 9 项断言全绿）。

**引擎层：从 monkeypatch 大杂烩到可探测的适配器**
- `patches.py` 2617 → **703 行门面**，实现拆到 `app/engine/adapters/`（base/session/browser/content/qr/manual/network/login + 7 个平台适配器）
- 新增**上游契约探测**：74 项符号 / 10 组，启动时真实 import + getattr 链校验；缺失即
  `ENGINE_INCOMPATIBLE`（明确报缺失项 + 重装指引），进程退出码 2——不再出现「补丁打空枪、界面显示采集完成 0 条」
- `except: pass` 从 23 处归零：必需补丁失败抛 `EnginePatchError`，可选补丁发 `warning` 事件并计数
- 引入 `PatchSession`（每运行一个会话）：修掉 `instrument_login_class` 重复包装导致事件翻倍、
  `_WARNED_ONCE` 不随重置清理两处缺陷；登录类契约按 `LOGIN_CLASSES` 自动生成并补齐 ks/wb
- 探测结果缓存：冷启动 2910ms → **0.47ms**

**Sidecar：拆开上帝模块**
- `engine_runner.py` 3187 → **21 行门面**，拆为 `runner/{config,process,guard,login,run,service}.py`
- `RunManager` 改为 `CrawlBackend` 构造注入，不再自己 spawn 进程；新增 `FakeBackend` + 38 条单测（含换号/重试/续采/停止/事件契约）
- `report_data.py` 1555 → **235 行门面**，拆出 `report_dataset / report_package / report_sentiment / report_common`；
  数据包用 TypedDict + `REPORT_PACKAGE_INVALID` 校验
- `exporter.py` 改声明式列规格（`export_specs.py`，14 张表）+ `EXPORT_SCHEMA_MISMATCH` 导出前自检；
  新旧导出器对同一 fixture 的工作簿 **sha256 完全一致**

**前端：不再整块重绘**
- 采集动态 `/feed?since_seq=` 增量（item `seq` + `next_seq`，counts 恒全量）、日志 `/logs?after_line=` 增量（环形缓冲）
- 运行详情改原地补丁：新帖顶部追加、日志底部追加，贴顶/贴底才自动滚动，翻历史不被打断（实测 scrollTop 补偿正确）
- 抽出 `renderer/ui-kit.js`（9 个工具函数，删掉 11 份重复实现）；`preview.js`（112 KB mock）退出主包，正式运行零加载；
  9 个 `setInterval` 统一走 `FS.timers`，切页/终态/destroy 全清

**类型与测试护栏**
- `mypy` 从 **303 → 0 errors / 64 files**（`mypy.ini` + `typing_utils.py`），顺带修 7 个真实缺陷：
  `report_sentiment.py` 的 `Sequence` 未导入、`platform_douyin.py` 坏签名、`api_pool.py` 传 `{}` 时潜在 500 等
- 新增 `app/scripts/e2e/`（CDP，零依赖）：9 项断言覆盖就绪状态、IPC、设置页渲染、数据目录校验、增量参数校验、
  preview 懒加载、ui-kit、timer 泄漏、未捕获 JS 错误；`run_e2e.ps1` 保证 finally 杀干净进程
- CI 新增 e2e job（no-sidecar），offline 列表补 `test_run_manager.py`

**安装包瘦身**
- staging 632.78 → **369.7 MB**，安装包 236.9 → **169.8 MB**（−28%），许可证文件 95 个零改动
- 主要手段：Playwright 自带 node.exe 与 runtime/node 去重（88 MB）、各包 tests / 构建残留 C 源码 / cv2 ffmpeg 后端 /
  jieba 未用模型 / pip+virtualenv+tcl 等；`__pycache__` 刻意保留（25s 首启超时约束）


## 0.5.0 · 2026-11-14（默认账号改用 v2 独立目录 · 移除「迁移旧目录」）

**产品口径：不再有「旧版目录」这个概念出现在界面上**
- 新装/新平台的默认账号改为 **v2 独立目录**（`acc_default_<platform>`，目录
  `browser_data/<platform>/<account_id>/user_data_dir`）：同一平台可并存多个账号、Cookie 互不覆盖，
  开箱即是多账号结构，不需要任何「迁移」动作。
- 移除「迁移旧目录」整套 UI：设置 → 账号池的「旧版登录目录迁移」卡片、账号卡片上的按钮与「· 旧版目录」角标、
  前端的 `adopt` 调用与提示文案一并删除（后端 `POST /accounts/pool/{id}/adopt` 保留，仅作旧数据修理端点，不再有入口）。
- legacy 布局只作为**旧数据兼容**：检测到旧版共用目录非空时仍按 legacy 建行、原样沿用旧 Cookie（老用户不被迫重扫）；
  「从未登录过」的空 legacy 行在启动时原地升级为 v2（不丢任何数据）。

**调度口径随之变化（行为变更）**
- v2 账号未登录 / 冷却中**不会**被调度，平台直接 `failed` 并给出可解释原因（如「无可用账号：账号需要重新登录」）；
  `legacy_fallback`（无视登录态/冷却的旧行为）只对 legacy 账号生效。首次采集前请先在「平台账号」扫码登录。

**测试**
- 账号池用例改写：新增「新装默认账号=v2」「空 legacy 自动升级」「有登录态的 legacy 不动」三组断言；
  adopt 用例改为显式构造 legacy 数据（继续覆盖旧数据修理路径）；老安装升级用 `ServiceCtx(legacy_install=True)` 复现。
- sidecar 自测适配新口径：`read_fake_engine_args` 兼容账号级参数文件名；采集/续采用例在启动前用「测试连接」
  建立登录态并清冷却（不再依赖 legacy 兜底）；`resume` 并发断言区分「真并发 409」与「首次已完成 200」两种情况。
- `selftest.ps1` 全绿（sidecar 200 项、账号池 256 项、更新逻辑 7 项、engine/exporter/Electron 截图）。


## 0.4.0 · 2026-11-13（软件更新 · 数据目录可迁移 · 界面过渡动效）

**软件更新（设置 → 关于 → 软件更新）**
- 「检查更新」对比 GitHub Release 的 tag 与本地 `package.json` 版本（`hasUpdate`），显示当前/最新版本、发布日期、
  发布说明（截断 4000 字）；两个出口：**打开发布页**（系统浏览器）与**下载安装包**（主进程流式下载、进度条、
  校验 PE `MZ` 头后由「运行安装包」启动）。未签名构建同样可用，不依赖 electron-updater / `latest.yml`。
- 新增 `app/desktop/update.js`（纯 Node）：`compareVersions / isNewer / pickInstallerAsset`，语义化比较
  （`1.0.0 > 1.0.0-beta.1`，数值比较）与资产挑选（排除 `.blockmap`/`.zip`/`.yml`，优先 Setup+版本号+x64）。
- GitHub 匿名 API 限流/不可用时自动退化：解析 `releases/latest` 的 302 Location 拿 tag（`source:'redirect'`），
  此时只能引导到发布页；UI 明确提示降级来源。
- 下载域名白名单（`github.com` / `objects.githubusercontent.com` / `*githubusercontent.com`），
  安装包只允许运行下载目录 `<tmp>/OpinionLens-update/` 内的文件。

**数据目录可迁移（设置 → 关于 → 数据存储）**
- 数据目录不再死绑 `%APPDATA%\OpinionLens`：可在应用内选新目录，主进程「停 sidecar → 复制（跳过 `electron/`
  Chromium 缓存与兼容标记）→ 写配置 → 自动重启」；**旧目录保留不删**，确认后再手动清理。
- 位置记录固定写 `%APPDATA%\OpinionLens\user-config.json` 的 `dataDir`（不跟随数据目录，换盘后仍能找到），
  「恢复默认目录」直接删该字段并重启。
- 迁移前校验：绝对路径、与当前目录不互为上下级、目标已有 `app.db` 时拒绝（`DATA_TARGET_OCCUPIED`）、
  写探针校验可写（`DATA_TARGET_NOT_WRITABLE`）；失败不写配置、回滚并恢复 sidecar（`DATA_MIGRATE_FAILED`）。

**版本号与发版**
- 新增 `scripts/bump_version.ps1`：一次同步 `package.json` / `package-lock.json` / `app/sidecar/version.py`
  `FALLBACK_VERSION` / README 徽章 / CHANGELOG 小节骨架；本版本即由它升到 0.4.0。
- 新增 `docs/发布与自动更新.md`：版本号单一来源链路、发版顺序（自测→升版→tag→出包→发 Release）、
  检查更新机制与限流降级、数据目录迁移说明。

**界面与动效**
- 页面切换：`#view` 入场动画（`app.js` 的 `playViewEnter()` 覆盖 offline/页面不存在/渲染成功/渲染失败四条分支，
  强制重排以重放）；设置页 tab 面板切换用 `.panel-enter`，数据刷新重渲染不重播，避免进度刷新闪烁。
- 左侧导航/设置 tab/chip/列表行/按钮补过渡（`styles.css` 新增动效层，只动 `opacity`/`transform`/颜色，
  不碰 `height`/`margin`，无 CLS）；全部包在 `@media (prefers-reduced-motion: no-preference)` 内，
  reduce 时直接呈现最终态。

**修复**
- **未登录平台也吃「日采集次数」配额**：`runs` 原本在尝试开始时 +1，未登录直接失败（`login_invalid`）也会白扣一次。
  现在 `finish_attempt()` 对 `running → login_invalid` 的终态做配额回滚（`_refund_quota`，SQL 层夹到 0、幂等不重复退），
  自动重试/续采照常计数、`risk_blocked` 不退；账号卡片配额 tooltip 补口径说明
  （「未登录直接失败的不计入，自动重试/续采各算一次」），契约 §7.4 同步。
- **「迁移旧目录」看不懂**：账号池里该按钮补 hover 提示，说明文案改为先讲「旧目录是什么（0.3 前每平台一个共用
  浏览器目录，只能存一个账号登录态）」再讲「点它做什么（搬到该账号独立目录、空闲时执行、幂等、可重复点）」。

**验证**
- `node --check` 全部通过；`python -m compileall app` 通过；离线自测 `selftest.ps1` 全绿（新增 node 更新逻辑单测 7 项；
  sidecar 自测的「版本号一致性」断言随版本升到 0.4.0）。
- CDP 端到端（真实 Electron + 真实 IPC）：`getInfo` 新字段、`checkUpdate` 真实请求与降级、`migrateDataDir` 三条校验分支、
  设置-关于两张卡渲染、`panel-enter`/`view-enter` 挂载、点击「检查更新」后的 UI 反馈 —— 10/10 通过；
  迁移往返实测：`app\data` → 临时目录（复制 278 MB、sidecar 在线）→ `resetDataDir` 回默认，配置与数据均正确。


## 0.3.0 · 2026-11-13（版本号统一 · 安装链路加固）

**版本号唯一来源（修复界面/报告/包版本三处不一致）**
- 新增 `app/sidecar/version.py`：`FALLBACK_VERSION = "0.3.0"` + `app_version()`，优先读主进程注入的
  `FS_APP_VERSION`（= `app/desktop/package.json` 的 `version`），缺失时回退。
- `app/sidecar/engine_runner.py`：`SIDECAR_VERSION` 由硬编码 `"0.6.0"` 改为引用 `version.APP_VERSION`
  （`/api/system`、`/health` 回报的版本随之统一）。
- `app/sidecar/report_data.py`：`APP_VERSION` 由硬编码 `"0.3.0"` 改为引用同一模块。
- `app/desktop/package.json` / `package-lock.json`：`0.2.2 → 0.3.0`。
- `app/desktop/renderer/app.js`：静态预览兜底 `FS.APP_VERSION` `0.1.0 → 0.3.0`。
- 自测新增断言「sidecar 回退版本 == package.json version」，防止再次漂移。

**安装链路**
- `scripts/setup_mediacrawler.ps1`：`uv sync` 失败（上游默认清华源对部分 wheel 返回 403）时，
  自动按 `-FallbackIndexes`（阿里云 → PyPI 官方）重试，并输出最终使用的索引；
  全部失败时给出可复制的修复命令。脚本头补充「MediaCrawler 目录固定位置」说明。
- `app/sidecar/selftest.py`：`_craft_interrupted_run()` 对 WAL 库建连增加有限次退避重试，
  消除 `taskkill /F` 后 `-wal/-shm` 未释放导致的 `disk I/O error` 假红（生产逻辑不变）。

**文档**
- `README.md`：快速开始补「MediaCrawler 装在哪、为何不能改名/挪位」、三条实测安装坑与处理方式；
  FAQ 同步；文档索引新增安装文档。
- 新增 `docs/安装与启动_从零开始.md`：从依赖检查到「服务在线」的手把手步骤、验证命令、排查清单。
- `docs/常用命令_构建运行自测.md`：补充 `uv sync` 备用索引用法。

## 0.2.2 · 2026-11-13（界面体验与报告口径修复）

**界面**
- **报告中心日期选择器**：开始/结束日期由浏览器原生 `<input type="date">` 改为 **Ant Design 风格日历浮层**
  （新增 `app/desktop/renderer/datepicker.js`，纯原生 JS、零依赖/零外部请求）：点击日期框弹出日历，支持年/月面板切换、
  上月/下月、「今天」「清空」、键盘操作（方向键/Enter/Esc/PageUp/PageDown）与视口自动翻转；选择后派发 input/change，
  现有表单校验（开始不能晚于结束、必填）保持不变；浮层打开时轮询不会重建表单。
- **采集动态时间显示完整日期**：帖子与评论时间从 `MM-DD HH:mm` 改为 **`YYYY-MM-DD HH:mm`**（本地时区，title 含秒），
  跨年数据不再混淆。
- **采集动态原文链接直接打开**：右下角原文链接由「点击复制」改为 **系统默认浏览器打开**（新增主进程
  `app:openExternal` IPC + preload `openExternal`，仅允许 http/https、长度 ≤2048，日志只记 host 不落完整 URL）；
  「复制摘要」等其它复制功能保留。

**报告中心修复**
- **风险等级与「重点负面事件」口径矛盾**：风险等级按全量（内容帖 + 评论）负面占比判定，而第四章只列负面内容帖；
  当无负面内容帖、评论负面占比高时，旧报告会出现「风险等级高但未识别到负面内容、舆情面平稳」的自相矛盾。
  - `app/report_pipeline/compute_stats.py`：`risk` 新增 `comment_negative_ratio / negative_comments / risk_driver`，
    `basis` 同时给出内容/评论占比与条数；`samples` 新增 `negative_comments` 高赞负面评论样例。
  - `app/report_pipeline/narrator.py`：无负面内容帖但风险中/高、负面评论 > 0 时，第四章导语改为「风险主要由评论区
    负面情绪驱动」，状态说明补充评论区口径；`render_html.py` 风险卡副标题显示「重点负面事件 N 起 · 负面评论 M 条」，
    第四章空表显示评论区负面说明；`stats.schema.json` 同步新增字段。
  - `app/sidecar/local_report.py`：新增 `reconcile_narrative()`，对模型 API 返回的叙述做同一口径纠偏（即使模型写出
    「舆情面平稳」，本地渲染前也会被纠正）并接入 `render_local_report`；`report_data.py` 数据包 samples 同样增加负面
    评论样例，供模型生成叙述时参考。
- **修订语义澄清（AI 只能改文字，不能改 HTML 格式）**：报告详情按来源区分修订入口并更新文案：
  - `source=local-ai`：按钮「修订叙述」，弹窗标题「修订 AI 叙述（只改文字）」，明确「只重写文字叙述后本地重渲染，
    HTML 版式/图表/章节不变，版本号 +1」，示例指令只写文字类诉求；
  - `source=local-template`（无 AI 叙述）：**隐藏修订按钮**，详情提示「本地模板报告没有 AI 文字叙述，无法修订；
    如需 AI 叙述，请先在「设置 → 模型 API」配置并测试连接后重新生成报告」（后端兼容重渲染能力保留）。

**验证**
- `node --check` 全部通过；Electron CDP E2E 覆盖：日期选择器（浮层/年月切换/今天/清空/校验联动）、采集动态（完整时间、
  `open-url`、`fsapi.openExternal` 可用、复制摘要保留）、修订入口三种场景（本地模板隐藏+提示、AI 报告「修订叙述」弹窗）。
- 报告口径单测：合成「风险高 + 0 条负面内容帖 + 12 条负面评论」数据，`narrator._build_negative` / `reconcile_narrative` /
  `render_html` 均输出「风险由评论区驱动」文案，无「舆情面平稳」矛盾；开源版离线自测全绿。

## 0.2.1 · 2026-11-13（品牌视觉更新：深海青主题与全新图标）

**视觉**
- 全新「深海青」品牌配色：强调色由赤陶橙改为深青 `#0f766e`，侧栏改为深青墨色 `#08191b`，
  界面底色与中性色同步转为冷调纸感；语义色（正面/负面/警告/信息）重新校准对比度（正文 ≥4.5:1）。
- 全新应用图标与侧边栏 Logo：以「透镜 + 观察波纹」图形替换旧标记（`app-desktop/renderer/assets/`），
  同步生成 NSIS 安装包图标与窗口图标。
- AI 报告 HTML 模板品牌色同步为深海青（页头渐变、章节标记、表头、图表调色板、热词/链接色）。

**工程**
- 新增 `app/scripts/make_app_icons.py`：从设计参数一键重新生成 `app-icon-1024.png` / `app-icon.ico`（可复现）。
- Electron 截图辅助新增 `--demo-tab <model|notify|pool|about>`，便于自动化截取设置页各 tab。
- 重新生成 `docs/preview/` 全部界面截图，移除旧主题历史截图。
## 0.2.0 · 2026-11-12（设置中心：通知 / 多账号号池 / 模型 API）

**新增**
- **设置页**：侧边栏新增第 4 项「设置」，含模型 API、通知推送、账号池、关于 4 个 tab；
- **通知提醒**：采集完成/失败/部分完成、报告完成/失败/降级、账号登录失效、需要人工验证等事件触发通知；
  支持 SMTP 邮件、企业微信机器人、Server酱、Bark、通用 Webhook；outbox 落库、去重、重试退避、
  静默时段（默认 22:00–08:00）、隐私模式（默认最小化）、发送记录与人工重试；
- **多账号号池**：同平台多账号、每账号独立 Chromium profile（一进程一账号）；账号级扫码登录/检测/启停/
  设为默认/软删/旧目录迁移、健康度/冷却/日配额、选号策略（LRU/健康度/轮询/手动）、采集失败自动切号；
  旧单账号数据与旧 API 完全兼容；
- **多 LLM 模型 API**：应用内配置 OpenAI 兼容（含 DeepSeek/Ollama/vLLM/中转站）、DeepSeek、Anthropic；
  多套配置/指定默认/测试连接；API Key 使用 Windows DPAPI 加密，界面与 API 只显示脱敏值；
  AI 报告改为直连用户配置的模型生成叙述（本地统计 + 本地渲染 HTML），未配置/失败自动本地模板降级；
- **工程**：sidecar 新增进程内事件总线；`app.db` 新增账号池/通知/设置/模型 API 表并自动迁移；
  新增离线测试 `test_notify.py`（248）、`test_llm.py`（85）、`test_account_pool.py`（248），
  `selftest.py` 195 项全绿；Windows 数据目录 `%APPDATA%\OpinionLens`；
- **界面截图**：`docs/preview/77~95` 设置页/多账号/任务账号策略等截图。

**移除**
- 原内置 AI 报告服务与遥测（telemetry）相关代码、环境变量、文档与假服务：报告改由用户配置的模型直连；
- 旧 POC 报告工具（`ai_client.py` / `build_report.py` / `validate_report.py` / `selftest.py`）与相关文档；
- `app/desktop/config/telemetry.example.json` 打包配置。

## 0.1.0 · 2026-11-12（开源基线）

首个开源版本（MIT 许可），品牌名 **舆见 OpinionLens**。

**产品能力**
- 七平台扫码登录（小红书 / 抖音 / 快手 / B站 / 微博 / 百度贴吧 / 知乎）：应用内真实二维码、
  测试连接、一键批量检测、登录态本地持久化与清除；
- 安全验证人工接管：短信/滑块/拼图验证时打开可见浏览器窗口，完成后自动继续；
- 关键词采集（内容 + 评论）：多关键词多平台、分平台进度、采集动态内容流、技术日志、停止任务；
- 断点续采：任务中断后按任务/平台续跑，复用任务与时间窗口，内容按 ID 去重；
- Excel 导出：概览 + 分平台内容/评论表，导出条数与界面口径一致；非法字符清洗、防公式注入；
- AI 报告中心：时间窗口数据包统计、AI 叙述 + 本地渲染 HTML、本地模板兜底、自然语言版本修订、
  历史报告管理、声量趋势交互；
- 工程化：Electron + FastAPI sidecar、NSIS 安装包（per-user、内置便携 Python 运行时）、
  离线自测体系、受限环境兼容启动。

**开源化改造（本版本）**
- 全仓去品牌：窗口标题/侧边栏/安装包/数据目录统一为 OpinionLens；包名 `opinionlens-desktop`、
  appId `com.opinionlens.desktop`、可执行名 `OpinionLens`、数据目录 `%APPDATA%\OpinionLens`；
- 协议变更为 MIT（Copyright (c) 2026 OpinionLens Contributors）；
- 仓库整理：移除 POC、交互原型、早期 Skill 方案、样例数据、历史设计文档与旧截图；
- 文档重写：开源 README、贡献与合规说明、第三方许可证声明、构建与常用命令文档；
- 新增 `THIRD_PARTY_NOTICES.md` 与 MediaCrawler 非商业许可免责声明（仓库不随附其源码）。
