/**
 * 助手用的短文字:播报语、时间线事件、发给模型的系统事件和工具结果。
 *
 * 和界面用同一个 LANG:界面是英文,助手就默认说英文。给人看的文字在 en.ts / zh.ts;
 * 几段长提示词留在各自的模块里,同样按 LANG 选中英文版本。
 */
import { LANG } from "./index.js";

const zh = {
  // ── 播报给用户的固定话术 ──
  taskStarted: "好的,已开始,随时可以问我进度。",
  taskFailed: "任务出错了,屏幕上有详细信息。",
  taskDone: "后台任务已完成。",
  taskCancelled: "已取消当前任务。",
  noTaskRunning: "现在没有正在运行的任务。",
  taskStillRunning: "上一个任务还在跑。想先停掉它,说“取消任务”或按 Esc。",
  understandingFailedBusy: "理解层出错,而且后台有任务在跑;等任务完成,或说“取消任务”先停掉。",
  liveIdle: "会话空闲中,持续计费中,每小时约三美元。不用时请退出,或按 Esc 后改用键盘。",
  liveLong: (minutes: number) => `这个语音会话已经超过 ${minutes} 分钟了,一直在计费。不需要语音时记得退出。`,

  // ── 截断标记 ──
  truncatedForModel: "…(已截断,完整内容在本地屏幕)",
  truncatedOnScreen: "…(已截断,完整内容在屏幕)",
  truncatedForSpeech: "…（内容过长，已截断）",
  truncatedSeed: "…(过长已截断)",

  // ── 时间线事件(落盘 + 喂模型) ──
  summaryPrefix: "[此前对话摘要]",
  eventTaskFailed: "(后台任务失败)",
  eventTaskDone: "(后台任务完成)",
  eventTaskDoneNoText: "(后台任务完成,无文本回复)",
  eventTaskCancelled: (label: string) => `(后台任务已取消,没有结果:${label})`,
  eventDelegated: (label: string) => `(已将任务转交编码助手:${label})`,
  eventInterrupted: "(播报被打断)",
  eventNotAddressed: "(未回应:判断不是对助手说的)",
  eventUnderstandingFailed: "(理解层出错,输入直送编码助手)",
  transcriptUser: "用户",

  // ── 发给模型的系统事件 / 指令 ──
  systemTaskDone: (result: string) =>
    `[系统事件] 后台任务已完成。任务结果(可能截断):${result}\n请用简短口语向用户汇报结果要点。`,
  systemTaskDoneNoText: "[系统事件] 后台任务已完成(无文本回复)。简短告知用户即可。",
  liveEmptyDelegation: "刚才的委派没有取到任务内容(用户语音转写不完整)。请向用户说明,并确认要执行的任务。",
  liveTaskBusy: "用户提出了新任务,但上一个任务还在运行,新任务未启动。请向用户说明一次只能执行一个任务,可建议先等完成或明确取消。",
  liveTypedTaskBusy: "用户刚通过键盘提交了新任务,但上一个任务还在运行,未启动。请向用户说明。",
  liveTyped: (text: string) => `用户通过键盘输入:「${text}」`,
  liveStop: "用户已叫停。立即停止当前发言,保持安静,等待用户下一步指示。",
  speakVerbatim: (text: string) => `逐字播报以下内容，不要改写、不要增减任何字：「${text}」`,

  // ── realtime 工具结果 ──
  toolTaskMissing: "参数缺失:task 为空。请向用户确认任务内容。",
  toolTaskStarted: "任务已启动,正在后台执行。请用一句话向用户确认。",
  toolTaskBusy: "已有任务在运行,新任务未启动。请向用户说明。",
  toolCancelled: "任务已取消。请向用户确认。",
  toolNothingToCancel: "当前没有正在运行的任务。请向用户说明。",
  toolStatus: (lines: string) =>
    `后台任务运行中(本轮实时数据,唯一权威):\n${lines}规则:回答运行时长只用上面的值;用户明确要求取消→调 cancel_task;不要默认取消任务。`,
  toolNoTask: "当前没有后台任务在运行。",
  toolSilent: "已保持安静。",
  toolUnknown: (name: string) => `未知工具:${name}`,
  shadowToolCall: (name: string, args: string) => `(调用工具 ${name}: ${args})`,
  shadowToolResult: (output: string) => `[工具结果] ${output}`,

  // ── 任务状态 ──
  statusLines: (s: { label: string; elapsed: string; lastAction: string; filesChanged: number }) =>
    `- 任务:${s.label}\n` +
    `- 已运行:${s.elapsed}\n` +
    `- 最近动作:${s.lastAction}\n` +
    `- 文件改动数:${s.filesChanged}\n`,
  elapsedSec: (sec: number) => `${sec} 秒`,
  elapsedMin: (min: number) => `${min} 分钟`,
  elapsedMinSec: (min: number, sec: number) => `${min} 分 ${sec} 秒`,
};

const en: typeof zh = {
  taskStarted: "OK, I’ve started. Ask me how it’s going anytime.",
  taskFailed: "The task ran into an error. The details are on your screen.",
  taskDone: "The background task is done.",
  taskCancelled: "I’ve canceled the current task.",
  noTaskRunning: "There’s no task running right now.",
  taskStillRunning: "The last task is still running. To stop it first, say “cancel the task” or press Escape.",
  understandingFailedBusy:
    "I couldn’t process that, and a task is still running. Wait for it to finish, or say “cancel the task” to stop it.",
  liveIdle:
    "This session is idle but still being billed, at about three dollars an hour. Quit if you’re done, or press Escape and use the keyboard.",
  liveLong: (minutes) =>
    `This voice session has been running for more than ${minutes} minutes and is still being billed. Remember to quit when you no longer need voice.`,

  truncatedForModel: "… (truncated; the full text is on the local screen)",
  truncatedOnScreen: "… (truncated; the full text is on the screen)",
  truncatedForSpeech: "… That’s too long to read out in full.",
  truncatedSeed: "… (truncated)",

  summaryPrefix: "[Summary of the earlier conversation]",
  eventTaskFailed: "(Background task failed)",
  eventTaskDone: "(Background task finished)",
  eventTaskDoneNoText: "(Background task finished with no text reply)",
  eventTaskCancelled: (label) => `(Background task canceled, no result: ${label})`,
  eventDelegated: (label) => `(Task handed to the coding agent: ${label})`,
  eventInterrupted: "(Speech interrupted)",
  eventNotAddressed: "(No reply: this did not seem to be addressed to the assistant)",
  eventUnderstandingFailed: "(The language model failed; the input went straight to the coding agent)",
  transcriptUser: "User",

  systemTaskDone: (result) =>
    `[System event] The background task is done. Result (may be truncated): ${result}\nTell the user the key points in a short, spoken style.`,
  systemTaskDoneNoText: "[System event] The background task is done (no text reply). Just tell the user briefly.",
  liveEmptyDelegation:
    "The last delegation arrived without a task (the user’s speech was not fully transcribed). Tell the user, and confirm which task to run.",
  liveTaskBusy:
    "The user asked for a new task, but the previous one is still running, so the new one was not started. Explain that only one task can run at a time, and suggest waiting for it to finish or explicitly canceling it.",
  liveTypedTaskBusy:
    "The user just submitted a new task from the keyboard, but the previous one is still running, so it was not started. Tell the user.",
  liveTyped: (text) => `The user typed: “${text}”`,
  liveStop: "The user told you to stop. Stop speaking immediately, stay quiet, and wait for the user’s next instruction.",
  speakVerbatim: (text) =>
    `Read the following aloud word for word. Do not rephrase, add or leave out anything: “${text}”`,

  toolTaskMissing: "Missing argument: task is empty. Confirm the task with the user.",
  toolTaskStarted: "The task has started and is running in the background. Confirm this to the user in one sentence.",
  toolTaskBusy: "A task is already running, so the new one was not started. Tell the user.",
  toolCancelled: "The task was canceled. Confirm this to the user.",
  toolNothingToCancel: "No task is running. Tell the user.",
  toolStatus: (lines) =>
    `A background task is running (live data for this turn, the only source of truth):\n${lines}Rules: use only the elapsed time above; if the user explicitly asks to cancel, call cancel_task; never cancel a task by default.`,
  toolNoTask: "No background task is running.",
  toolSilent: "Stayed quiet.",
  toolUnknown: (name) => `Unknown tool: ${name}`,
  shadowToolCall: (name, args) => `(Called tool ${name}: ${args})`,
  shadowToolResult: (output) => `[Tool result] ${output}`,

  statusLines: (s) =>
    `- Task: ${s.label}\n` +
    `- Elapsed: ${s.elapsed}\n` +
    `- Last action: ${s.lastAction}\n` +
    `- Files changed: ${s.filesChanged}\n`,
  elapsedSec: (sec) => `${sec} s`,
  elapsedMin: (min) => `${min} min`,
  elapsedMinSec: (min, sec) => `${min} min ${sec} s`,
};

/** 当前语言的助手文字。 */
export const A = LANG === "zh" ? zh : en;
