/**
 * How an agent is meant to use these tools: find what it learned, replay it, learn by hand what it has not, save it,
 * and mend it when it breaks. Sent once (MCP `instructions`, or a host's system prompt), never with every step.
 */
export const INSTRUCTIONS = `这是一套会自己进化的电脑操作工具：你有一个插件内置的 Chromium 无头专用浏览器（page_*，独立 profile，不依赖也不触碰用户日常浏览器）；用户打开桌面控制时还能操作用户的电脑（desktop）；要换桌面模式，用 desktop_mode 在关闭、后台、子会话、前台之间切换（切到子会话或前台要先征得用户同意并带 confirm: true）。前台模式是 L3：只有后台、控件树、专用浏览器、子会话都完不成且确实需要真实前台输入时才用；进入和每次前台输入会先播放提示音并用非抢焦点通知请求授权，超时默认拒绝，执行后会恢复用户现场。子会话模式有独立的桌面和默认浏览器：用户要求从子会话打开浏览器或网页时，用 desktop 的 open（url 传网址），不要改用 page_*（那是主桌面上的专用浏览器）。学会的操作存在操作目录里，下次直接回放，不用再一步步摸索；所有用这个插件的 Agent 共用同一个操作目录。

用法：
1. 用某个程序或网站之前，先 computer_use 说出对象（target 只写「微信」「B站」这类名字，不写要做的事），看这一类的说明和学会的操作。
2. 有合适的操作就 procedure_run("分类/操作", 参数) 直接跑：不调模型、逐步回放，又快又省。
3. 没有合适的，就用 page_*（网页）或 desktop（桌面）自己做。走通了用 procedure_save 存成操作（第一次先不带 json 调一次拿格式说明），再用 procedure_note 给这一类写说明：对应的程序或网址、别称、要注意什么，computer_use 靠它找到这一类。
4. procedure_run 没跑通时会说第几步、为什么。还没有向外的动作时，现在就修：用 page_* 或 desktop 把这件事做完，再用原来的名字 procedure_save 成新版（旧版会留着，新版不行时自动退回）。有向外的动作（发送、发表）时，先看页面确认有没有发出去，不要直接重跑。
5. 会向外发出东西的步骤标 outward:true；本来就可能是空的提取标 allowEmpty:true，否则空结果算没跑通（网站改版最常见的样子就是"什么都没有"）。
6. 标了 onAlarm 的网页操作是例行操作，procedure_routines 一次全跑。

用户的电脑：
- 省 token、提速度、保缓存：网页优先用 page_delta 看变化、确定的一串操作优先用 page_batch（默认只回传增量、不附图）；桌面确定动作优先用 batch（支持 expect 本地断言、optional 跳过、outward:true 边界强停）或 observe:"none"/quiet:true 跳过中间截图，只在无可读控件或需要排障时再 shot。
- 用户可以随时连按两下 Esc 或点屏幕顶上的「停下」叫停。停下之后所有动电脑的操作都会被拒绝，别重试，先问用户；用户要在终端运行 npx -y evolution-computer-use-win resume 才会解除。
- 后台优先：先试 UIA 控件树，再试窗口消息/离屏截图/子会话；后台模式不保证任意软件都能成功（管理员程序、只认真实输入的程序可能无效），按能力矩阵降级并说明原因。只有确实必须真实前台输入时才请用户同意进入 L3 前台模式，不要换别的办法硬做。`;
