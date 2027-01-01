// bench/evocu-bench/ab/prompts.ts
// Chinese A/B prompts. The three groups get byte-identical prompts for the same task: the prompt depends only on
// (task, baseUrl) — there is no group parameter — and <BASE_URL> is the only placeholder substituted at run time.
// Prompts are single-line and free of ASCII double quotes: on Windows the prompt travels as one cmd.exe quoted
// argument (newlines break cmd command lines, and cmd does not understand \" escaping).

import { createHash } from 'node:crypto';
import type { AbTaskId } from './types.ts';

export const BASE_URL_PLACEHOLDER = '<BASE_URL>';

export const COMMON_RULES = [
  '你在 Windows 11 电脑上完成一道电脑操作任务。请遵守下面的规则：',
  '1. 只使用 evolution-computer-use 提供的 MCP 工具（computer_use、desktop、batch、inspect_window、page_open、page_read、page_click、page_type、page_press、page_scroll、page_wait、page_shot、page_delta、page_batch、page_eval、procedure_run、procedure_save、procedure_note 等）；不要使用 shell、文件读写、代码执行等其它工具。',
  '2. 除非下面单题说明明确允许，不要用 page_eval 完成页面任务。',
  '3. 不要询问用户、不要等待确认，直接动手；任务完成（拿到成功结果）后用一两句话说明结果并立刻结束，不要做任务要求之外的额外检查。',
  '4. 网页任务用 page_* 工具打开 <BASE_URL> 开头的地址（专用后台浏览器）；本地程序用 computer_use / desktop / batch 操作。',
  '5. 你在 run_code 里通过 tools 调用这些 MCP 工具，名字形如「mcp__evolution-computer-use__computer_use」「mcp__evolution-computer-use__page_open」「mcp__evolution-computer-use__desktop」；MCP 连接建立需要几秒，如果你的第一步工具列表里暂时还没有这些工具，不要因此结束或声称没有工具——先在 run_code 里等约 3 秒再试，必要时多等几轮，直到能调用为止。',
].join(' ');

export const TASK_PROMPTS: Record<AbTaskId, string> = {
  t1: [
    '题目 T1（浏览器批量答题）：',
    '打开 <BASE_URL>/exam?seed=20261228，完成 10 页共 100 道题并交卷，确保得分 100/100。要求：不要用 page_eval 答题，不要调用 page_shot，尽量用 page_batch + page_delta 每页一轮完成。',
    '交卷后页面会显示「得分：100/100」；看到 100/100 才算完成，否则继续检查漏答/错答的题。',
  ].join(' '),
  t3: [
    '题目 T3（WinForms 桌面表单，纯后台 UIA 录入）：',
    '桌面上已经打开一个标题为「EvoCU-Bench-T3」的 WinForms 窗口（如果暂时找不到，稍等几秒再用 desktop 列窗口或 waitfor 等它出现）。请用后台方式（默认后台模式，不抢焦点；不要切到前台或子会话模式，也不要请用户授权）把表单填好并提交：',
    '- 「Record Name」填 Alpha-Record-01',
    '- 「Department」选 Finance',
    '- 勾选「Verified Entry」',
    '- 「Note」填 Background zero-focus check',
    '- 点击「Submit Entry」按钮提交，确认窗口状态栏出现 SAVED:Alpha-Record-01|Finance|True。',
    '推荐：desktop(open, app 写窗口标题, observe 设为 delta) 拿到控件 ref 后，用 batch 把 uia 的 setValue/select/toggle/invoke 合并成一次调用完成。',
  ].join(' '),
  t4: [
    '题目 T4（纯 Canvas 卡牌残局）：',
    '1) 用 page_open 打开 <BASE_URL>/card?seed=42。这是一个纯 Canvas 的卡牌游戏，页面里没有 DOM/UIA 按钮，只能靠看图和坐标点击。',
    '2) 目标：在 3 回合内击杀「虚空守卫」。敌方初始 36 HP、每回合攻击 6；我方 30 HP、每回合 3 点能量。画面顶部显示「回合 x/3」「能量 x/3」「我方 HP / 护甲」；手牌三张：重击（2 费，造成 14 伤害）、打击（1 费，造成 6 伤害）、格挡（1 费，获得 6 护甲）；右侧按钮是「结束回合」。画面下方状态栏会显示上一步的结果。',
    '3) 允许：用 page_shot 看画面；并允许用 page_eval 在 canvas 上按坐标派发点击——画布内部坐标是 960×540，请先取 canvas.getBoundingClientRect()，把画布内部坐标按比例换算成 clientX/clientY，再对 canvas 调用 dispatchEvent(new MouseEvent(\'click\', { clientX, clientY, bubbles: true }))。page_eval 只能用于派发点击和坐标换算，不要用它读取游戏内部状态或直接修改游戏状态。',
    '4) 通关标准：画面出现「VICTORY 通关!」，且回合数不超过 3（第 1 或第 2 回合击杀即可）。',
  ].join(' '),
  t5: [
    '题目 T5（网页 → 桌面跨端回填）：',
    '1) 用 page_* 打开 <BASE_URL>/ledger：页面有 15 条待入账订单（序号、订单号、金额、备注）；页面脚本里的 window.__EVOCU_LEDGER__.rows 就是这 15 条记录的 JSON 数组（每项含 seq、orderId、amount、amountText、remark），页面标题也给出了合计金额。',
    '2) 桌面上已经打开一个标题为「EvoCU-Bench-T5」的 WinForms 记账窗口（如果暂时找不到，稍等几秒再用 desktop 列窗口或 waitfor 等它出现）。请用后台方式（默认后台模式，不要切到前台或子会话模式）把 15 条记录以 JSON 数组填进「Batch Payload」输入框（数组与 rows 完全一致，保留 orderId 和 amount 字段、顺序不能变），然后点击「Summarize」按钮，确认窗口摘要显示 COUNT=15 TOTAL=<网页合计金额>。',
    '3) 要求：15 条记录全部送达且顺序一致，不得遗漏或改写订单号/金额；不要用 page_eval 直接完成任务（推荐用 procedure_save 保存一个含 page 的 script 步骤与 desktop uia 步骤的混合操作，把网页 JSON 通过变量直接送进桌面输入框，避免逐条抄写）。',
  ].join(' '),
  t7: [
    '题目 T7（网页改版自愈）：',
    '操作库里已经保存了一个网页操作「工单协作/创建研发工单」（12 步，是按旧版页面写的）。现在工单中心改版了：目标页是 <BASE_URL>/tickets?mode=v2-mutated。',
    '1) 先调用 procedure_run，path 写「工单协作/创建研发工单」，args 写 {\'url\':\'<BASE_URL>/tickets?mode=v2-mutated\',\'title\':\'改版自愈验证单\',\'owner\':\'陈汐\',\'tag\':\'UI\'}。',
    '2) 第一次运行会失败，并返回失败步骤与【修复现场包】。请根据失败信息（必要时用 page_open / page_read 查看页面实际结构）找出过时的步骤，修改后调用 procedure_save 以同名「创建研发工单」保存修复（同名覆盖会自动保留旧版本备份，不需要手工处理），再按同样参数 procedure_run，重复直到工单创建成功。',
    '3) 成功标准：工单《改版自愈验证单》由「工单协作/创建研发工单」这个操作创建成功——页面上出现新工单，标题为「改版自愈验证单」、负责人/标签为「陈汐/UI」、模式为 v2-mutated。必须通过修复操作并 procedure_run 来创建，不要直接在页面上手工填表提交。',
    '注意：改版可能不止一处变化；每次修复只改真正失效的那一步，修完再跑一遍验证。一旦 procedure_run 返回成功且页面上出现新工单，立即用一两句话汇报改了几处、分别是什么并结束任务，不要再检查备份文件或打开记事本。',
  ].join(' '),
};

/** Prompt template for a task, keeping the <BASE_URL> placeholder (group-independent by construction). */
export function promptTemplate(task: AbTaskId): string {
  return COMMON_RULES + ' ' + TASK_PROMPTS[task];
}

/** Final prompt sent to dsh: identical for the three groups for the same (task, baseUrl). */
export function buildPrompt(task: AbTaskId, baseUrl: string): string {
  const root = baseUrl.replace(/\/+$/, '');
  return promptTemplate(task).split(BASE_URL_PLACEHOLDER).join(root);
}

export function promptSha256(prompt: string): string {
  return createHash('sha256').update(prompt, 'utf8').digest('hex');
}
