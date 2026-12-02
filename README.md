# dsh-wechat-kb · 微信知识库问答

**一个 DSH 插件，把「微信桥接」和「本地知识库」放进同一个设置页。** 在 DSH 里收发微信消息；把 Word / Excel / PDF / 图片 / 音频导入本地知识库，提问时带检索证据回答。

| 项目 | 状态 |
| --- | --- |
| 源码版本 | 1.1.5 |
| 许可 | MIT |
| 宿主 | DSH（cordis bundle，条目 id `dsh-wechat-kb`） |
| 来源 | 由两个上游插件合并，功能实现基本沿用 |

![知识库概览](docs/images/knowledge-library-overview.png)

## 能做什么

- **微信 ↔ DSH**：读本机微信数据库收消息，UI 自动化把回复真发回去；可把每个聊天绑到独立会话，设主人、入站白名单与屏蔽名单。
- **本地知识库**：导入 Word / Excel / PDF / 图片 / 音频；PDF 自动抽图并 OCR、音频转写、关键词检索、复习提示词；资料与检索索引全部存本地 JSON 文件，不要数据库、向量模型或额外 Key。**图片 OCR 属于可选外部服务**：默认优先走 MinerU 官方 API（会把图片临时上传到 mineru.net），可在设置页关闭后只用本机 / 内网 OCR。
- **一个设置页**：上半「微信」、下半「知识复习」；左侧栏「微信知识库问答」一键打开这一页，知识库覆盖视图的入口在页面右上角。
- **回答有据可查**：微信来问时先检索本地证据再作答；「严格 / 参考」两种回答策略可在设置里切换，严格策略只陈述资料支持的结论、不输出文件名与引用。

## 安装

```bash
# v1.1.5 从独立发布分支安装（不改变 main）
dsh plugin install git+https://github.com/YeYirp/dsh-wechat-kb.git#release/1.1.5

# 或在仓库根目录重新打包后安装
npm pack
dsh plugin install ./dsh-wechat-kb-1.1.5.tgz
```

未发布到 npm registry。插件市场用「自定义目录」加入：在「目录 / Catalogs」添加本仓库根目录的 `plugins.json`（或 clone 到本地后的文件路径），刷新后在「发现」里搜「微信知识库问答」。v1.1.5 的市场清单指向 `release/1.1.5`，安装包为 `tarballs/dsh-wechat-kb-1.1.5.tgz`。Git 分支和标签发布不等同于 GitHub Release 资产上传；请以实际资产列表为准。历史 v1.1.4 安装包保留供回滚。

## 1.1.5 更新

- **MinerU 调度更可靠**：共享有界并发队列，429/暂时性网络错误/5xx 在总截止时间内退避重试，遵守 Retry-After；认证、类型或文件参数错误不反复请求。某个文件回退 OCR 不会关闭后续文件的 MinerU 路线；不修改用户开关，不保证服务方永不限流或封禁。
- **明确导入边界**：Word/Excel/PPT 仍由本地解析器读取文字、表格和内嵌图片；PDF 优先提取文字，内嵌图或必要渲染页进入 MinerU/OCR；不是把所有原件上传到 MinerU。URL 大小/格式不支持和耗尽总预算仍可按原设置回退 OCR。
- **群聊和私聊回归**：修复私聊读取未初始化原始提问的问题；保留白名单、绑定、只认当前问题和 UIA 失败时不乱点桌面的保护。
- **统一跨语言检索入口**：工具与微信使用同一问题/需求分离、检索翻译和目标语言选择流程，验证数字、单位、型号、否定条件；翻译不可用原文回退，不要求给每种问法硬编码词表。
- **检索准确性优先**：保留 GitHub v1.1.4 的索引4/cache5、章节定位、标题命中、壳内容标识；覆盖率阈值采用0.6并同步宿主，因为0.5在拒答回归中产生误命中。参数表保留完整多行表头、材料及目标行；相邻厚度明确标记参考。
- **分发瘦身**：安装包排除旧独立前端副本、测试、日志、Python缓存和补丁备份；这些测试仍保留在源码仓库。运行时仍只有一个合并设置页与原路由，资料格式及用户设置不变。
- **限制**：翻译正确也可能因词法措辞差异漏召回；不承诺任意语言百分百命中。关闭OCR或未配置模型/凭据时多语言按本地可用能力降级。测试资料与用户知识库隔离。

## 检索缓存

导入资料后，插件会在批量导入结束时生成 `knowledge.json.search-cache.json`，只保存检索需要的 token、长度和词频统计，不保存正文、图片或摘要全文。插件加载后会在 1 秒后后台预热当前设置指定的知识库；点击「启动桥接」时也会优先把有效缓存读进当前 Node 进程内存。之后提问直接用内存里的记录和统计打分，不再每次重读 `.index.jsonl`、不再每次重建词频统计。

- 微信侧检索、图片目录和缓存预热都读取设置页的 `localStorePath`，不会只认默认路径。
- 内存缓存有效时，提问走快速路径：只检查索引/清单/journal 状态，不加文件锁、不读 manifest、不读 journal。
- 单条新增资料会增量更新内存缓存，缓存文件延迟约 1 秒合并写入；批量导入时 `deferSearchCache` 会同时抑制每个文件的延迟写入，只在最后统一生成。
- 替换正文会增量更新对应记录；只改摘要或分类不会重写整份缓存，因为缓存有效性看检索内容版本号，不看索引文件 mtime。
- 缓存内容版本号来自 manifest 的 `retrievalRevision` 和 `documentCount`；新增、替换正文、索引重建会让版本号前进，摘要/分类更新不会。
- 浏览器多选文件时只在全部上传结束后调用一次 `/api/project-knowledge-review/knowledge/finalize`，不会每传一个文件就重建整份缓存。
- 点击「启动桥接」时，如果缓存文件有效就同步加载；如果缺失或过期，桥接先启动，缓存后台重建，查询仍有懒加载兜底。
- 全新知识库点击「启动桥接」不会凭空创建空 `knowledge.json`、空索引或空缓存。
- 缓存文件缺失、损坏或内容版本号过期时自动回退到原索引，不会导致提问失败。
- 删除缓存文件不会丢资料。
- 证据条数、摘要截取和图片逻辑不变；命中阈值的改动见上面「1.1.4 更新」。

## MinerU 官方 OCR

知识库里的图片识别**默认优先**调用 MinerU 官方 Agent API（免 Token、按 IP 限频）；MinerU 网络失败、返回失败、Markdown 为空、文件超过大小限制或格式不受支持时，自动回退到插件原有的 OpenAI 兼容 / Anthropic OCR。微信聊天入站看图仍使用原来的视觉模型描述流程，不受这里影响。

- MinerU Base URL 默认 `https://mineru.net/api`，官方轻量接口文件上限 10MB；插件默认 `mineruMaxBytes = 10485760`，本地图片超过就不调用 MinerU。URL 图片的体积由 MinerU 侧判定，被拒绝后同样回退原有 OCR。
- 支持常见图片类型：`.jpg/.jpeg/.png/.webp/.gif/.bmp/.jp2`。PDF / Office 内嵌图在传给 MinerU 前会先压缩为 JPEG，并按真实字节统一命名为 `.jpg` 上传，避免后缀与内容不符导致 MinerU 判错文件类型。
- 「图片 URL 识别」工具只处理图片链接；PDF / Office / 网页链接不会走这条路径，请改用本地文件导入。
- MinerU 一次识别的总耗时受「MinerU 超时（毫秒）」约束（提交、上传、轮询、下载共用同一个截止时间），默认 120 秒；超时即回退原有 OCR。
- 服务端返回的上传地址与结果下载地址同样会做私网校验，`mineruBaseUrl` 指向自建服务时也不会把请求引到本机或内网。
- MinerU 成功时返回 Markdown 文本并写入本地知识库；MinerU 失败且原有 OCR 开启时，走旧 OCR；原有 OCR 也关闭时返回识别失败，不会伪造文字。
- 这会把知识库图片临时上传到 MinerU 官方 API（默认开启）。若不想外传，可在设置页关闭「优先使用 MinerU 官方 OCR」，只保留本机 / 内网原有 OCR。

## 首次使用

1. 打开设置页「微信知识库问答」→「微信」段，绑定聊天与会话；令牌可留空（当前宿主不校验）。
2. 点「装依赖」准备 Python 桥接运行环境：优先下载上游预装运行环境（60 秒无进展放弃），失败回退 venv + pip，pip 默认源失败自动切清华镜像。
3. 检查「总开关」与「试运行」：默认关总开关 + 开试运行，不会真发消息；确认后再开。
4. 到「知识复习」段设置知识库路径（默认 `$DSH_HOME/project-knowledge-review/knowledge.json`）、MinerU / OCR 凭据引用名与模型，然后导入文件提问。
5. **入站白名单默认为空 = 一条都不转入 DSH**。要放行请填 wxid / 群 id；昵称和群名只是便利匹配，可被伪造，不要当安全边界。

## 已知限制

- 「主人 / 外人只能聊天」在当前版本不区分主人：微信来的一律按知识库回答，且不能调用知识库检索以外的工具。
- 入站默认拒绝只管「转入 DSH」这一步；Python 桥接仍按自身配置记录群聊日记、保存入站图片。
- HTTP 接口不鉴权：宿主只应监听本机回环地址，不要把端口暴露到局域网或公网。
- MinerU 免 Token，但按 IP 限流；一次导入大量图片可能被限流并回退原有 OCR，建议先拿十几张试通再批量跑。
- 源码自测命令：`npm test`。在 DSH 宿主内运行更接近真实运行状态。

## 合并做了哪些改动

**接线与界面**（沿用上游功能实现）：

1. 包名与条目 id 统一为 `dsh-wechat-kb`（设置命名空间、profile 条目 id、前端 bundle id 一致）。
2. `lib/host.js` 合并原微信 `apply`（改名 `applyWechat`）与原知识库 `apply`；知识库代码整体移入 `lib/knowledge/`。
3. 微信侧对本地库的交叉引用改指包内 `lib/knowledge/local-store.js`。
4. 前端只保留一个 `window.__ModuleLoader__.load`（id `dsh-wechat-kb`），设置页合成一页，界面与清单里的「通到微信」统一改为「微信知识库问答」。
5. 左侧栏入口改为「微信知识库问答」，点了直接打开设置并落在这一页；原「知识库」按钮移到该页右上角，点它打开知识库覆盖视图。

**行为调整**（本仓库，不是上游行为）：

6. 知识库数据默认落在 `$DSH_HOME/project-knowledge-review/knowledge.json`（不再是用户主目录下的 `~/.dsh`）。
7. OCR 默认开启：本机网关 `http://127.0.0.1:8326/v1` + `deepseek-official/deepseek-flash`；凭据引用名 `DSH_KNOWLEDGE_OCR_API_KEY`（在 DSH 凭据里配置，不是直接读系统环境变量），三项均可在设置里改。
8. 图片 OCR 过滤放宽：只跳过又小又矮的装饰图；OCR 拒识话术不再写入正文。
9. PDF 抽图 OCR 改为 4 路并发 + 同图去重；对「只返回推理过程」的空输出重试一次（网络超时 / HTTP 错误不重试）。
10. 「装依赖」优先下载上游预装运行环境，失败回退 venv + pip 并自动切清华镜像。
11. 默认屏蔽「文件传输助手」等 7 个会话（仅对新配置生效，老配置不会自动追加）。
12. 入站白名单为空时一条都不转入 DSH；显式绑定过的聊天与主人视同已同意。桥接补装 `zstandard`，微信的压缩文本消息不再被读成半截。
13. 图片 OCR 增加 MinerU 官方通道并默认开启，失败自动回退原有 OCR；服务端返回的上传 / 下载地址与入参 URL 一样做私网校验，上传补齐 `content-type`。

## 仓库

<https://github.com/YeYirp/dsh-wechat-kb>

## 来源与致谢

| 来源插件 | 版本 | 作者 / 仓库 | 本包保留的内容 |
| --- | --- | --- | --- |
| `dsh-wechat-bridge` | 1.4.0 | thawline / [dsh-wechat-bridge](https://github.com/thawline/dsh-wechat-bridge) | 微信本地库收消息、UI 自动化发消息、`/dsh-wechat-bridge/*` 路由、`wechat_send` / `wechat_status` 工具、Python 桥接与运行环境管理、「微信」设置段 |
| `dsh-project-knowledge-review` | 0.5.0 | HeWhenJay / [dsh-project-knowledge-review](https://github.com/HeWhenJay/dsh-project-knowledge-review) | 本地知识库：导入、图片 OCR、音频转写、检索、复习提示词；`project_knowledge_*` 七个工具；`/api/project-knowledge-review/*` 路由；「知识复习」设置段 |

两边 README 原文在 `docs/wechat-bridge-README.md` 和 `docs/project-knowledge-review-README.md`，更新日志在 `docs/wechat-bridge-CHANGELOG.md`，截图在 `docs/images/`。上游文档是功能细节最准确的说明书，本 README 只讲合并后哪里不一样。

## MIT

本包及其包含的两个上游组件均按 MIT 许可证发布，完整条款见仓库 `LICENSE`。MIT 允许使用、复制、修改、合并、发布、分发、再许可和销售，条件是保留版权与许可声明；软件按「原样」提供，不作任何担保。
- 合并包不对上游功能主张著作权
