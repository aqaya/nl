# 方寸牌谱 · 德州扑克范围分析与 AI 训练

一套以大盲（BB）为单位的无限注德州扑克训练工具：编辑起手范围、计算权益和 EV、与五位对手练习，并从自己的历史决策复盘。仓库有两个独立入口：**电脑版**是单文件 HTML 配合可选的本机服务；**微信版**是原生小程序，使用独立的微信账号和云开发数据库。两端不会同步桌面登录、数据库或牌局。项目不提供真实下注、充值或资金结算。

想了解项目为什么分成两套运行时、模型请求走哪条路径，或断网后如何保证牌局不重复结算，请先读[技术架构与实现原理](技术架构.md)。要查表和集合如何关联，见[数据实体关系图](数据实体关系.md)；要从某个按钮追到云函数或本机计算，见[小程序交互时序图谱](小程序交互时序.md)。

| 我想做什么 | 从哪里开始 | 必须配置什么 |
|---|---|---|
| 试用电脑版矩阵、工具或离线牌桌 | 用浏览器打开 [`poker-range-analyzer.html`](poker-range-analyzer.html) | 不需 Node、账号、数据库或模型 Key |
| 用本机 ChatGPT 套餐打牌 | [启动电脑版本机服务](#启动电脑版本机服务)，在浏览器打开服务地址 | Node、Electron/DevKit、本机用户授权 |
| 持久保存电脑版战绩、顺序轮次或模型评测 | [配置本机 MySQL](#配置本机-mysql) | 本机 MySQL 和专用数据库账号；静态页面本身不能写库 |
| 比较多个模型的对战成绩 | 电脑版「模型评测」；详见[评测归档](评测归档.md) | 配好各席位所用套餐或 API；MySQL 只用于归档，不提供模型 |
| 试用或发布微信版 | 在微信开发者工具中导入 [`wechat/`](wechat/) | 离线练习无需云环境；账号、跨设备续局、云端模型等需要自己的 AppID 和云开发环境 |

## 功能与数据边界

- **范围与工具**：八种桌型、13×13 矩阵（169 种起手牌）、独立组合分解表、公共牌阻挡、位置预设；电脑版还支持自然语言输入。开池建议是开/不开的二值表；通用范围仍支持 `TT+`、`AKs:50` 等频率表达。17 项工具为：起手牌排名、底池赔率、outs、位置、推弃、下注尺度、扑克知识、范围胜率、双手牌胜率精算、范围构建、决策 EV、牌面分析、范围对比、权益分布、SPR、多街 EV、情景回放。精算工具可在同一个选牌器中连续选双方底牌和公共牌，点「完成」后计算。PC 工具箱另有「开池范围总览」：可在一屏对照 6 人桌或 9 人桌各位置的开池矩阵、组合数和占比，切换 100、150、200 BB 有效筹码。100 BB 复用内置表，深筹码为教学参考；大盲没有首入池加注机会。
- **范围构建（两端）**：在工具箱选桌型、筹码、街次、位置和场景。本地出题和范围编辑无需联网；可另选模型出题，或作答完成后请求模型点评。翻前首开固定为 2.5 BB，各深度使用「范围分析」中对应桌型和位置的标准开池表。点选具体手牌，在弹窗选择预置策略、填写继续游戏的组合数并确认。再加注额可修改，不影响已提交的手牌。小程序点对应预置策略旁的「批量分配」，在矩阵点选或全选有效格，再点「确认分配」，每手按全部到达组合应用该策略。桌面端可单选右侧预设后按住鼠标拖过矩阵，松开即应用到经过的有效格，每手使用全部到达组合。面对下注时其余组合自动弃牌。格内「5/12」表示到达 12 组、继续 5 组。无需跟注且可直接过牌到底时，填写的是下注组合数，剩余组合过牌。修改公共牌后需按新阻挡重新作答。模型点评不是求解器答案。
- **进阶计算室（两端，离线）**：在工具箱打开后可调整示例输入并重新计算。锦标赛工具包括 ICM 奖励份额、ICM 跟注风险溢价及盲注侵蚀；翻后工具包括多街等比打光、半诈唬所需弃牌率、河牌价值与诈唬配比、跟注所需隐含收益；牌桌工具包括短码全下能否重新加注、边池拆分、河牌发两次的概率与波动。结果仅适用于各工具标明的假设，不读牌局记录、不调用模型。
- **六人对战**：可选筹码深度、随机/指定/顺序位置，支持跨街行动、全下、边池和未跟注退款。普通弃牌可以旁观；提前结算只使用当时已发的牌。微信牌桌另有「弃牌并开始下一局」，不必等到自己行动，整池优先判给最后下注或加注且仍在局的对手。点 × 确认后按当前牌力结算并停留；设置里的按牌力结算会接着开下一手。进入微信牌桌时，无进行中的手牌须点「开始」；有则继续原手，距上次主动行动（尚未行动时从发牌算）超过 5 分钟则提前结算并开新手。留在桌上正常结算会自动发下一手，也可选择「停在本手」。结算后可进入本手回放查看行动与点评。
- **八阶段 AI 课程（两端）**：题库预置 48 道题（每阶段 6 道），题面与 AI 参考解析一起入库。点选阶段即自动开始第一题，浏览课程目录本身不抽题。按阶段优先抽未做过的题，同一轮抽完才循环。多人底池题保留三名在局玩家；完整牌局题按你的选择，从翻前到河牌连续做四个决定。答题中可点「换一题」，留在当前阶段，新题从第一步开始。提交最后一个选择后自动展开每一步的建议、理由、各选项对比和两个相似例子，无需再点查看。抽题、换题、作答、查看解析均不调用实时模型，不需要玩家的模型授权或额度。PC 仍需本机服务，微信仍需云环境与登录。
- **后台补题（运营者）**：阶段内剩余未见题不超过 2 道时记录需求；后台每次只用一次模型请求生成 `{question, answerKey}`。单步题校验一项答案；完整牌局题校验翻前、翻牌、转牌及河牌两个分支的五项答案，逐项核对推荐下标及每个选项的对比说明，再去重入库。缺失或无效就拒收，不在玩家作答时补调。默认每天全库最多尝试 4 次、单阶段 2 次；关闭补题不影响已有题。
- **自定义 AI 练习桌（两端）**：不需要历史牌局。先选 6 人或 9 人桌、底池类型、双方位置、起始街和筹码深度。AI 出题后，「单题决策」答一次就看点评；「连续陪练」和指定的 AI 对手打到弃牌或摊牌，再看复盘。其他座位可参与前序行动，答题点是双方单挑。题目与点评不写入正式战绩，模型建议不等于求解器标准答案。PC 从已授权的本机服务进入，无需 MySQL；微信需登录并开通云端模型额度，打开配置页本身不请求模型。
- **翻前开池盲练（两端，离线）**：从「专项练习」进入，PC 还可从「开池范围总览」进入。选择 6/9 人桌、100/150/200 BB，根据位置和起手牌判断是否开池。每轮十题，答后按同一份教学表反馈，结束后按位置准确率回顾，也可只重练本轮错题。成绩仅保留在当前练习中，不计入牌桌战绩，不需登录或模型。
- **复盘与训练**：按日/周/月/年汇总战绩，从指标的命中数和机会分母定位具体回放步，收藏决策到错题本或按历史场景盲练。单挑河牌跟注 EV 使用行动前价格、可争夺的底池和输入的对手范围，不拿实际对手暗牌代替范围。
- **电脑版专有**：本机套餐授权、分对手模型参数、顺序轮次筹码账本、多模型同牌换位评测及 MySQL 归档。每手换位置不等于重新抽一副牌：评测固定同一基础牌的底牌和公共牌，轮换参赛者；正式成绩以完整换位轮为准。
- **微信版专有**：显式微信登录、昵称、每日签到、账号隔离的历史与云端权威牌桌。云端洗牌、推进对手、校验行动并结算，手机只收到本人底牌和公开状态；断网暂停，重连读云桌。离线练习独立在内存中运行，不补传。升级保留旧云端已归档牌局，不删除或上传旧本机数据。练习币不可交易或兑现，不是模型 API 额度。小程序不包含模型评测，不代理个人 ChatGPT 套餐。

## 启动电脑版本机服务

以下命令均在**仓库根目录**执行，示例按 macOS/Linux shell 编写。桌面全功能安装需要 Git、npm、**Node.js 22.12.0 或以上**（固定版本 DevKit 的要求）、可运行 Electron 的桌面及可用的系统安全存储。首次安装需要联网下载依赖和 Electron；仅打开静态 HTML 无需这些步骤。

```sh
bash setup-chatgpt.sh       # 安装锁定依赖、初始化子模块、构建运行时并安装 Electron
node battle-server.mjs      # 启动本机服务；保持这个终端运行
```

浏览器打开终端打印的地址，默认 `http://127.0.0.1:8787`。进入「AI 对战」，按页面提示完成本机授权；不连接套餐仍可使用本地策略。根项目没有 `npm start`。按 `Ctrl+C` 停止服务；要换端口可用 `PORT=8788 node battle-server.mjs`。

- 套餐登录凭据由 Electron 系统安全存储保护；不要复制凭据、对外转发该端口，或把它当作多人 Web 后端。本机服务会校验 Host/Origin。
- 安装脚本用 `npm ci` 重建依赖，但**不安装 MySQL 服务、不创建数据库**。已经安装旧运行时、只需启用对战推理强度和 token 参数时，可运行 `node setup-arena-parameters.mjs` 后重启，不用重新登录。
- [`chatgpt-devkit/LICENSE`](chatgpt-devkit/LICENSE) 对 DevKit 的授权限于非商业用途；其商业使用需另获书面授权。不要把 DevKit 的许可证理解为整个仓库或第三方模型服务的授权。

## 配置本机 MySQL

只需静态分析或离线练习可跳过本节。要在电脑版查询已保存的牌局、历史顺序轮次和数据库评测记录，先启动本机 MySQL，再从以下**两种方式中选一种**。

**方式 A：为本项目新建库和账号。** 先安装根项目依赖（桌面安装脚本已包含），再运行 `bash setup-mysql.sh`。脚本要求交互确认，用管理员权限新建专用数据库和应用账号，验证建表、读写所需权限，然后生成仅本机用户可读写的 `.env`。TCP 配置需要可读的服务端 RSA **公钥**；使用 Unix socket 则输入有效的绝对路径。脚本不会覆盖已有 `.env`，也不会接管同名库或账号；**不要先复制 `.env.example` 再运行向导**。

**方式 B：使用已经准备好的专用库。** 在 `.env` 尚不存在时手动复制 [`.env.example`](.env.example) 为 `.env`，设置文件权限为仅本人可读写，填入下表参数。应用账号只需目标库上的 `CREATE, SELECT, INSERT, DELETE`，不要使用 MySQL 管理员账号运行牌桌。

| 环境变量 | 用途 |
|---|---|
| `BATTLE_MYSQL_DATABASE` | 专用库名；留空则关闭 MySQL 存储。 |
| `BATTLE_MYSQL_USER`、`BATTLE_MYSQL_PASSWORD` | 专用应用账号和密码。 |
| `BATTLE_MYSQL_HOST`、`BATTLE_MYSQL_PORT` | 本机 TCP 连接，通常为 `127.0.0.1:3306`；不支持远程数据库主机。 |
| `BATTLE_MYSQL_SERVER_PUBLIC_KEY` | 本机 TCP 认证所需的可信服务器 RSA 公钥路径（按连接方式使用）。 |
| `BATTLE_MYSQL_SOCKET` | 使用本机 Unix socket 时填写绝对路径，代替 TCP。 |
| `PORT` | 本机牌桌 HTTP 端口，默认 `8787`；不是数据库端口。 |
| `MINIMAX_API_KEY` | 可选的本机 MiniMax 评测服务端密钥，与小程序云函数的配置分开。 |
| `MINIMAX_DEEPSEEK_FLASH_MODEL` | 可选，覆盖桌面评测 MiniMax 座位的 DeepSeek Flash 模型 ID；默认 `DeepSeek-Flash`。仅适用于已获授权的 MiniMax 账号及其 Anthropic 兼容接口。[配置说明](评测归档.md) |

**启动并验收：** `.env` 不会自动加载。执行 `node --env-file=.env battle-server.mjs`，或先在启动 shell 导出变量。首次数据库操作会建表。打一手并结算，然后从历史列表打开回放；要验证评测归档，须先看到「已启用 MySQL 归档」，再开始**新**场次。

| 数据 | 表及用途 |
|---|---|
| 个人训练 | `battle_history_hands` 保存结算快照；`battle_history_feedback` 保存对应请求的反馈；`battle_history_notebook` 保存收藏的决策。 |
| 顺序对战 | `battle_arena_round_events` 追加开轮、结算、补码和结束事件。净盈亏 = 余额 − 起始筹码 − 累计补码；历史页只读。[对战轮次与 SQL 示例](对战轮次.md) |
| 模型评测 | `battle_benchmark_records` 按 `(run_id, kind, seq)` 保存开始、单手、暂停、结束记录。默认同一副牌最多并行两个轮换，同一手内按顺序行动。[归档格式、查询与恢复](评测归档.md) |

评测会发起真实模型请求，临时失败的自动重试也可能计费。先用少量基础牌验证配置；限流时可暂停后调低并行数。**重试数据库写入不是重跑模型**：尚未确认的归档暂存在当前浏览器，不要先清理浏览器数据。启用归档前的旧场次不会事后补出逐手明细。

## 微信小程序：离线体验与云开发部署

1. **导入工程。** 在微信开发者工具中选择仓库的 `wechat/`，不要选择根目录或 `wechat/miniprogram/`。[`project.config.json`](wechat/project.config.json) 指定客户端与云函数根目录。使用较新的稳定基础库，保留 ES6 转换和增强编译。只试离线功能时将 [`cloudEnv`](wechat/miniprogram/env.js) 设为空，在牌桌选择「离线练习」。
2. **绑定自己的环境。** 上线前将 `project.config.json` 的 `appid`、`miniprogram/env.js` 的 `cloudEnv` 改为运营者自己的配置，不要假设检出值为空或适合发布。环境 ID 是路由配置，不是密钥。不要将 AppSecret、模型 Key、桌面 `.env` 或套餐凭据打入客户端。
3. **准备数据库。** 在同一云环境创建下表集合（基础功能 11 个，专项练习另加 3 个，激励视频另加 1 个）。全部禁止客户端直接读写（自定义安全规则：`{"read":false,"write":false}`），由云函数以服务端身份读写。保留默认 `_id` 索引，按表补建组合索引。

   | 集合 | 用途与额外索引/保留规则 |
   |---|---|
   | `poker_users` | 每个微信用户的账号资料、昵称、注册与登录记录。 |
   | `poker_sessions` | 登录会话；可对 `expiresAt` 设置 TTL，服务端也校验过期时间。 |
   | `poker_wallet` | 练习币余额和签到日。按北京时间每日一次，同日重试不会重复增加 20 枚。 |
   | `poker_rewarded` | 激励视频可选。每个账号的限时观看意图、当日额度与近期回执，默认 `_id` 索引。不能用发币数推算现金收益。 |
   | `poker_live` | 权威桌使用独立的私有文档槽；完整牌堆、各席底牌和版本留在服务端。点评队列在同集合的命令回执上，须建组合索引 `(coachQueue ASC, coachDue ASC)`。保留旧槽，不导入，不设清版本的 TTL。 |
   | `poker_hands` | 结算摘要、机会与快照引用；组合索引 `(owner ASC, orderKey DESC)` 和 `(owner ASC, handKey ASC)`。 |
   | `poker_chunks` | 分块存储完整快照；通过块标识读取并校验摘要。 |
   | `poker_feedback` | 与已采用的决策或教练请求关联的反馈；组合索引 `(owner ASC, handId ASC, orderKey ASC)`。 |
   | `poker_notebook` | 本人收藏的玩家行动；组合索引 `(owner ASC, orderKey DESC)`。 |
   | `poker_prefs` | 本人五个位置的范围预设；旧 `ai` 偏好不再读取。 |
   | `poker_ai_ops` | 已发起模型请求的状态与去重记录；可按 `expiresAt` 过期，不要提前清理重试期内记录。 |
   | `poker_exercises` | 专项练习的私有牌局、作答状态及请求回执；按 `expiresAt` 清理过期数据。 |
   | `poker_course_bank` / `poker_course_refill` | 持久化补充题与用户抽题去重记录 / 全环境补题预算与冷却状态。不设 TTL，不对客户端开放。补题复用已有的 `pokerCoach` 定时器；配置见[部署与验收](wechat/部署与验收.txt)。 |
   | `poker_ai_quota` | 每账号每日 AI 调用计数；可按 `expiresAt` 过期。 |

4. **部署函数。** 先在仓库根目录运行 `node wechat/build-table.mjs --check`，如不一致，运行 `node wechat/build-table.mjs` 后重新检查。部署包须包含 `table.js` 与 `lib/` 共享规则。在 `wechat/cloudfunctions/poker/` 上选择目标环境，执行「上传并部署：云端安装依赖」。函数名为 `poker`，兼容 Node.js 16.13（无原生 `fetch` 时使用内置 HTTPS），云数据库须支持事务，模型请求最多等待 50 秒，函数执行超时须设为至少 60 秒。另按 `wechat/cloudfunctions/poker/config.json` 上传并部署每分钟触发的 `pokerCoach`；在控制台核对触发器与客户端 `cloudEnv` 指向同一环境。上传函数不等于触发器已生效。不要开放未鉴权 HTTP 入口。客户端显式 `wx.login`，函数从 `getWXContext().OPENID` 取得真实身份；后续业务请求还要校验会话。云函数不访问桌面 MySQL。先部署新版函数再分发配套客户端，旧 `live-get/live-put/save` 会被拒绝。

   **异步点评验收。** `table-act` 提交本人行动时，需模型点评的步骤随牌局更新在同一事务写入私有 `poker_live` 命令回执：`coach`、`coachQueue: 'pending'`、`coachDue`（数值毫秒时间戳）。牌局不等点评；定时器未触发也能继续、结算。对手没有教练点评，只有实际采用的模型决策依据（`rationale`）在结算复盘显示，规则说明另标来源。本人点评晚到时，点回放详情已有的「刷新牌局与点评」。**本地测试不连接线上，不能证明触发器生效**；可信来源校验、实机验收及无点评排查见下方清单。

5. **由运营者统一配置云端模型（可选）。** 在 `wechat/cloudfunctions/poker/ai-config.json` 指定唯一模型，例如 `{"provider":"minimax","model":"DeepSeek-Flash"}`；修改后重新部署 `poker`。`provider` 支持 `minimax`、`openai`、`bailian`，`model` 须为对应固定接口兼容且账号获准使用的模型 ID。仅在**云函数环境变量**设置对应的 `MINIMAX_API_KEY`、`OPENAI_API_KEY` 或 `BAILIAN_API_KEY`，以及 `POKER_AI_DAILY_LIMIT`（每用户每天 1–10000 次；不设置不开放模型）。这三项配置对所有在线账号生效，旧 `ai` 偏好（包括 `enabled`）不参与判断。配置不全或无效时，账号桌使用服务器规则策略，不向其他厂商回退；离线练习不请求模型。费用由运营者承担，对手行动和教练点评分别计数，已发出的失败/超时调用也占额度。请另设供应商账单告警；每用户限额不是全站预算。
6. **按需启用微信流量主激励视频。** 默认关闭。在该 AppID 的微信公众平台核实类目资格、开通流量主并创建「激励视频」广告位；完善结算收款资料。先建私有 `poker_rewarded` 集合，再将真实广告位 ID 填入 `poker` 云函数环境变量 `POKER_REWARDED_AD_UNIT_ID`；删除该变量并让配置生效即可关闭。已登录用户可在「我的 → 签到与奖励」自愿观看，完整观看每次得 **10 训练币、北京时间每日最多 3 次**，不要求点击、不支持提现。运营者收入查看流量主报表和结算单，不保证每次完播都产生收入。[微信流量主接入说明](wechat/部署与验收.txt)
7. **体验版验收后再发布。** 用账号 A 登录、签到、保存预设、打牌、断网后恢复，再到历史页核对没有重复结算；用账号 B 确认看不到 A 的牌局、进度、收藏和范围预设。在真机检查触摸矩阵、原生选择器、后台倒计时、重启续局和额度耗尽回退。上线前另行核对类目、隐私告知、用户数据删除渠道及厂商授权。[完整双账号与真机验收清单](wechat/部署与验收.txt)

## 目录与文件索引

索引以本仓库受 Git 管理的文件为范围。同名原生页面四件套按页面合并列出；第三方子模块由其独立文档维护，不把依赖树和生成的 `node_modules/` 当作项目源码。

### 根目录：电脑版、服务与配置

| 文件 / 目录 | 作用 |
|---|---|
| `README.MD` | 本文：选择入口、部署、文件索引与验证。 |
| `poker-range-analyzer.html` | 电脑版页面、样式、范围表、工具、对战与评测引擎及交互的主入口；也是部分微信算法的数据来源。没有独立前端打包步骤。 |
| `package.json` / `package-lock.json` | 根项目的测试命令、可选 `mysql2` 依赖 / npm 锁定依赖版本。不是小程序云函数的依赖清单。 |
| `.env.example` / `.gitignore` / `.gitmodules` | 本机服务的配置模板 / 排除私密配置、依赖及个人开发者工具设置 / 声明 DevKit 子模块。真实 `.env` 不属于源码。 |
| `setup-chatgpt.sh` | 安装本机运行时、构建 DevKit、调用对战参数生成器并准备 Electron。 |
| `setup-arena-parameters.mjs` | 从已构建的 DevKit 生成独立 `arena-index.js` 副本，使对手/教练请求可传推理强度和输出预算。 |
| `setup-mysql.sh` | 交互式创建并验证本机专用库、账号、最小权限和 `.env`。 |
| `chatgpt-devkit/` | Git 子模块，不是主项目的一份拷贝。`packages/local/` 提供本机授权/模型运行时，`packages/react/` 是上游组件；上游示例、构建与许可见[子模块 README](chatgpt-devkit/README.md) 和 [LICENSE](chatgpt-devkit/LICENSE)。 |
| `battle-server.mjs` | 启动入口及本机 HTTP 路由；提供网页、套餐状态/推理、历史和评测服务，检查同源、请求格式并处理错误。 |
| `battle-chatgpt.mjs` | Electron 进程入口；初始化安全存储和授权客户端，将本机 HTTP 服务绑定到回环地址。 |
| `battle-port.mjs` | 启动前检查端口，只释放能确认为当前用户、同项目的旧牌桌，不终止无关服务。 |
| `battle-history-api.mjs` | 验证历史操作的路由和输入，将保存、查询、训练等请求映射到存储层。 |
| `battle-history.mjs` | MySQL 连接、建表、结算快照与反馈、统计查询、收藏训练，以及轮次/评测存取。 |
| `battle-stats.mjs` | 与界面无关的统计口径：按手提取指标机会、场景、时区周期和聚合结果。 |
| `battle-arena-round.mjs` | 顺序轮次的事件表定义、事件格式与校验，供本机历史服务归档。 |
| `battle-benchmark-archive.mjs` | 评测归档表定义和记录校验；区分整场、已结算手牌与暂停时的未结算快照。 |
| `battle-benchmark-minimax.mjs` | 不同 MiniMax 模型的默认预算及可用 `thinking` / `effort` 选项校验。 |
| [`对战轮次.md`](对战轮次.md) / [`评测归档.md`](评测归档.md) | 顺序轮位、补码、筹码与对手参数说明 / 评测并行、重试、归档结构、复盘和 SQL 示例。 |
| `wechat/` | 微信开发者工具工程根；目录和文件见下文。 |

### `wechat/`：工程配置、品牌与数据生成

| 相对 `wechat/` 的路径 | 作用 |
|---|---|
| `project.config.json` / `部署与验收.txt` | 开发者工具项目设置、AppID、两端源码根 / 部署与验收操作手册。 |
| `brand/fangcun-paipu.svg` / `brand/fangcun-paipu.png` | 「方寸牌谱」的矢量品牌图和位图资源；不属于云函数。 |
| `build-cards.mjs` | 从桌面源码提取牌堆、牌力评估和边池算法，生成 `miniprogram/lib/cards.js`。 |
| `build-range.mjs` | 提取范围解析、场景表和牌面组合算法，生成 `lib/range.js`、`lib/range-charts.js` 和 `lib/range-board.js`（均在 `miniprogram/` 下）。 |
| `build-table.mjs` | 将客户端规则源 `cards.js`、`arena.js`、`arena-policy.js` 复制到独立云函数包的 `lib/`；`--check` 只核对。 |
| `build-tools.mjs` | 生成主包的工具目录 `miniprogram/lib/tool-catalog.js` 和分包的 `miniprogram/tools/reference.js`；浏览目录不加载计算代码。 |
| `build-tools-estimates.mjs` | 用固定种子的模拟补足桌面排名表缺失的 17 种起手牌，重算并写入 `miniprogram/tools/estimates.js`；估值不是实测胜率。 |

### `wechat/miniprogram/`：客户端

| 路径 | 作用 |
|---|---|
| `app.js` / `app.json` / `app.wxss` | 启动云环境；前台和恢复联网时核验会话、检查云端结算归档 / 注册范围分析、AI 对战、专项练习、「我的」等主入口及分包页面 / 全局样式。 |
| `env.js` / `sitemap.json` | 客户端云环境路由配置 / 微信页面搜索索引规则。 |
| `lib/rewarded.js` | 激励视频实例、主动播放与取消、账号绑定的完播领取和断线后的原编号确认。 |
| `lib/service.js` | `wx.cloud` 请求、显式登录/退出、会话校验与换号保护；拒绝旧的进度读写和结算上传。 |
| `lib/live.js` / `lib/table.js` | 前者读取云桌并识别须提示保留的旧本机数据；后者只根据公开状态计算展示尺度，不发牌或执行在线行动。 |
| `lib/arena.js` / `lib/arena-policy.js` | 六人桌的发牌、轮位、合法下注、快照与结算 / 只根据行动者可见信息做决定的本地策略。 |
| `lib/cards.js` | 共享牌堆、洗牌、牌型强弱和边池计算的生成文件。 |
| `lib/range.js` / `lib/range-charts.js` / `lib/range-board.js` | 起手牌语法与组合数 / 八桌型内置建议表 / 公共牌阻挡及成牌、听牌计算。 |
| `lib/range-workspace.js` | 编辑工作区状态、矩阵与独立分解表之间的同步、预设投影和组合数处理。 |
| `lib/tool-catalog.js` | 从桌面工具箱同步 17 项工具的 ID、名称与分组顺序：入门与翻前、赔率与胜率、下注与决策、范围与复盘。 |
| `tools/reference.js` / `tools/estimates.js` | 工具参考数据与纯函数 / 缺失排名的模拟估值。优先修改上游或生成器，不手改生成结果。 |
| `tools/models.js` / `tools/simulation.js` | 15 项工具的输入、结果和计算分派 / 合法组合、随机输入、加权权益模拟与分布统计。 |
| `review/format.js` / `review/river.js` / `review/review.wxss` | 复盘共用格式化 / 河牌跟注价格、对加权范围的权益与 EV / 复盘分包共享样式。 |

**原生页面文件怎么读：** 下列每个页面基名都对应四个实际文件：`.js` 是页面状态、事件和请求；`.json` 是该页原生配置；`.wxml` 是布局、列表、条件和事件绑定；`.wxss` 是该页样式。例如 `pages/data/account.wxml` 是账号页布局，不是云端认证代码。

| 页面基名（相对 `wechat/miniprogram/`） | 四件套对应的功能 |
|---|---|
| `pages/analysis/index` | 默认打开「翻前范围表」，首屏已载入 6 人桌 UTG 开池范围。点位置按钮、更换桌型或行动场景都会立即应用建议，无需确认。6 人和 9 人桌的位置从 UTG 排起，单挑从 BTN/SB 排起；切桌保留原位置，新桌没有该位置才选首位。建议为空则清空矩阵；缺少条目则提示并保留当前矩阵。仍可手工画选、载入或保存快捷预设。微信页不提供快速添加或自然语言顾问。独立分解表仅在矩阵首次非空时自动同步，之后支持批量勾选、设组合数及云端前 70% 推荐；「牌面分析」处理公共牌与阻挡。 |
| `pages/toolbox/index` | 底部第二个 Tab「工具箱」。直接进入 17 项常规工具或进阶计算室，返回时回到目录。PC 也可从顶部「工具箱」直接进入。 |
| `pages/arena/index` | 移动六人牌桌、下注区、倒计时、加时、模型决策和续局；同目录 `bot.svg`、`player.svg` 分别是机器人和玩家头像。 |
| `pages/data/index` | 「我的」：账号、近期战绩、复盘和训练入口。 |
| `pages/data/stats` | 数据统计：选择周期和区间，查看累计盈亏、各周期战绩及指标机会。 |
| `pages/data/faq` | 常见问题。 |
| `pages/data/account` | 显式微信登录、昵称、练习币、每日签到及退出。 |
| `pages/settings/index` | 「牌局记录」：说明旧本机数据原地保留、不上传；可重试已结算云桌的归档。 |
| `tools/pages/index/index` | 工具分包的统一页面：按工具切换表单、运行/取消模拟并展示结果。 |
| `review/pages/replay/index` | 历史列表、分街逐步回放、策略依据、决策收藏与河牌跟注 EV。 |
| `review/pages/opportunities/index` | 分页展示某指标的每次机会，跳转到对应牌局和回放步。 |
| `review/pages/training/index` | 错题本重做、按场景抽题、提交答案后对照原动作和点评。 |

### `wechat/cloudfunctions/poker/`：服务端

| 文件 | 作用 |
|---|---|
| `package.json` / `package-lock.json` | `poker` 函数入口及微信 SDK 的生产依赖。显式固定 `sax` 1.x，避免 `xml2js` 安装需要 Node 22 的 2.x；可在函数目录执行 `npm ci --omit=dev` 后连同依赖上传。 |
| `index.js` / `router.js` | 初始化云 SDK，从微信上下文取 OPENID、清理错误响应 / 校验会话并分派账号、范围预设、续局、AI 和历史请求。旧 `ai-config`、`ai-settings` 路由已取消，分析和推荐仍使用 `ai` 路由。 |
| `account.js` | 用户注册/登录、会话签发与撤销、昵称、签到和钱包事务。 |
| `rewarded.js` | 签发和取消观看意图，按北京时间限次，事务写入钱包与回执。 |
| `prefs.js` | 按账号读写范围预设。 |
| `table.js` / `lib/{cards,arena,arena-policy}.js` | 云端洗牌、合法行动、对手决策、超时与结算；权威桌仅返回本人投影。`lib` 来自共享规则构建。 |
| `live.js` | 旧 `live-get/live-put/save` 的停用响应，不读取旧槽。 |
| `history-validation.js` / `history.js` | 校验牌局、动作编号、区间和快照大小 / 分块保存、校验并重组回放，按本人查询历史、反馈、机会和收藏。 |
| `stats.js` | 云函数可加载的 CommonJS 统计逻辑；测试与桌面 `battle-stats.mjs` 核对一致性。 |
| `ai-config.json` | 指定部署使用的唯一厂商和模型 ID，不含密钥或配额。 |
| `ai.js` | 适配固定厂商地址和协议、管理额度事务和请求去重，保存可公开展示的决策反馈。 |

### 根目录测试文件

| 测试文件 | 主要覆盖内容 |
|---|---|
| `battle-server.test.mjs` / `battle-port.test.mjs` | 本机服务请求、认证边界与错误处理 / 占用端口的旧牌桌识别和无关进程保护。 |
| `battle-arena-runtime.test.mjs` | 生成的 DevKit 实际请求是否按需携带推理强度、token 预算。 |
| `battle-history.test.mjs` / `battle-stats.test.mjs` | 历史接口、存储与可选临时 MySQL 集成 / 统计分母、提前结算、场景与周期汇总。 |
| `battle-browser.test.mjs` / `battle-stats-browser.test.mjs` | 浏览器中真实页面的操作、桌面/窄屏对战和复盘 / 指标面板、机会跳转及相关页面行为。 |
| `battle-benchmark-engine.test.mjs` / `battle-benchmark-transport.test.mjs` | 固定发牌、轮换、下注与计分 / 模型调用、错误重试、暂停恢复和归档传输。 |
| `battle-wechat-ad-server.test.mjs` / `battle-wechat-ad-page.test.mjs` | 广告意图、每日额度和钱包并发入账 / 自愿播放、取消、账号切换与断线确认。 |
| `battle-wechat-account.test.mjs` / `battle-wechat-ai.test.mjs` | 账号会话、签到、进度事务 / 厂商选择、输入输出校验、超时、配额及幂等调用。 |
| `battle-wechat-table.test.mjs` | 云端指令校验、洗牌与视角、回合时限、重复与并发命令、模型/规则反馈及结算归档重试。 |
| `battle-wechat-arena.test.mjs` / `battle-wechat-resume.test.mjs` | 共享规则与页面计时、在线指令与离线练习 / 续局和账号隔离。 |
| `battle-wechat-history.test.mjs` / `battle-wechat-review.test.mjs` | 云端历史分块、隔离、统计与训练接口 / 数据页、逐步复盘、盲练与河牌 EV。 |
| `battle-wechat-range.test.mjs` / `battle-wechat-tools.test.mjs` / `battle-showdown-wechat.test.mjs` | 原生范围编辑、阻挡与桌面表对照 / 工具目录、随机输入与模拟 / 连续点牌和精确枚举。 |
| `battle-wechat-integration.test.mjs` | 客户端服务与路由、设置、账号切换、结算重试、页面注册和事件绑定的契约。 |

## 验证与排错

```sh
npm test                                # 根目录全部 battle-*.test.mjs（包括小程序）
node --test battle-wechat-*.test.mjs    # 仅小程序相关测试
node wechat/build-cards.mjs --check     # 检查生成文件是否与桌面来源一致；不改文件
node wechat/build-table.mjs --check     # 核对云函数包中的三份规则与小程序源文件
node wechat/build-range.mjs --check
node wechat/build-tools.mjs --check
node wechat/build-range-builder.mjs --check # 核对两端与云函数共用的场景、权重及作答逻辑
node wechat/build-lab.mjs --check       # 核对 PC 内嵌的十项进阶计算与微信分包一致
```

- **补齐可选测试**：`BATTLE_HISTORY_TEST_MYSQL=1` 启用隔离的数据库集成测试，需要本机 `mysqld` 和 `mysql2`，会创建临时实例，不要指向个人战绩库。`CHROME_BIN` 指向 Chrome 可执行文件；`CHROME_DEBUG_PORT` 指向**已经运行的本机专用测试 Chrome** 的调试端口。启动它时使用独立临时用户目录和仅回环可访问的调试端口，不要复用已登录的日常浏览器。专项练习的界面回归还需可加载的 `playwright-core`，或将 `PLAYWRIGHT_CORE` 指向其本机安装目录。运行时参数测试需先生成 `arena-index.js`。看测试输出里的 `skipped`，跳过不等于通过。
- **桌面端口占用**：若提示无法确认旧服务，换 `PORT`，不要直接结束所有 Node/Electron 进程。提示找不到 Electron 或运行时则先执行桌面安装步骤。
- **有 `.env` 但历史不可用**：核对启动命令是否带 `--env-file=.env`、数据库名是否为空、连接用 TCP 还是 socket、专用账号权限是否正确。直接双击 HTML 不会启用本机归档。
- **小程序没有模型或无法同步**：依次检查工程 AppID、`cloudEnv`、函数名和目标环境、集合/索引、登录状态。固定课程只需核对题库与配套云函数，不需要模型；仅实时 AI 功能或后台补题还需核对已部署的 `ai-config.json`、对应厂商的云函数 Key、`POKER_AI_DAILY_LIMIT` 和该账号当天的剩余额度。不要开放数据库权限排错或清理旧缓存；账号桌断线先重连读桌，已结算但历史中未出现时，到「我的 → 牌局记录」重试。
- **区分验证层级**：Node 测试、桌面 Chrome 回归、微信开发者工具和真实账号/真机是不同层级。自动化测试不证明已经部署云函数、接通付费模型或通过微信审核。
