# R-Voice Agent

[English](README.md) | 简体中文

R-Voice Agent（命令名 `rva`）是一个在终端里用语音指挥编码 Agent 的工具。你说话或打字提要求，后台 Agent（Pi 或 Claude Code）在你的项目目录里干活，每一步都显示在屏幕上，做完用语音简短汇报。

它适合习惯用终端、自己有 API key 的开发者。界面支持英文和简体中文，助手默认说界面所用的语言。你可以要求它换语言，但任务汇报和少数固定用语仍用界面语言。

英文提示词只在文本模式下用 `cascading` 后端简单测试过，语音以及 `realtime`、`live` 后端的英文还没有测试。如果助手用英文时表现不对，欢迎提 issue。

![终端里的 RVA：Pi 加了一个函数并跑完测试](docs/images/screenshot.zh-CN.png)

## 功能

- **三种语音后端**，在 `rva setup` 里选：

  | 后端 | 工作方式 | 服务商 |
  |---|---|---|
  | `cascading`（默认） | 本地语音检测 → 语音识别 → 语言模型 → 语音合成 | StepFun |
  | `realtime` | `gpt-realtime-2.1-mini` 语音直接对语音 | OpenAI |
  | `live` | `gpt-live-1.2` 全双工对话 | OpenAI |

- **两种编码 Agent**：Claude Code（默认）和 Pi，运行中用 `/agent` 切换。
- **后台任务**：Agent 干活时可以继续聊天、问进度，也可以口头或按 `Esc` 取消。同一时间只跑一个任务。
- **过程可见**：工具调用、文件 diff 和 Agent 输出都显示在终端里。
- **可以打断**：开口说话就能停掉正在播的语音。回声消除由后台的无界面 Chrome 完成。
- **记得对话**：每个项目目录有自己的对话历史，重启后还在，太长时自动压缩成摘要。
- **文本模式**：`rva --text` 不启动音频。

## 系统要求

- 主要在 Apple 芯片的 Mac 上开发。代码里也有 Linux 的路径，但那里的音频没有验证过。Intel Mac 没有对应的 ONNX Runtime 二进制文件，语音检测会降级为较简单的 `energy` 模式。
- Node.js 22.19 或更高
- [pnpm](https://pnpm.io/installation) 10 或 11
- Google Chrome、Chromium 或 Microsoft Edge，用于回声消除
- 可选：SoX（`brew install sox`），回声消除关闭或不可用时使用

不需要 Xcode，也不需要 Apple 开发者账号。

## 从源码构建和运行

不提供打包好的安装包。

```bash
git clone https://github.com/Renato-GH/r-voice-agent.git
cd r-voice-agent
pnpm install
pnpm build
node bin/rva.js setup     # 填 API key，选语音后端和 Agent
node bin/rva.js doctor    # 检查环境和 key
```

Agent 在你启动 `rva` 时所在的目录里工作，设个别名会方便些：

```bash
alias rva="node /path/to/r-voice-agent/bin/rva.js"
cd ~/my-project
rva
```

## API key

所有服务都用你自己的 key 调用，**费用由服务商直接向你收取**。在 `rva setup` → API Key 里填写，或设置环境变量。环境变量优先。

| 变量 | 什么时候需要 |
|---|---|
| `STEPFUN_RVA_KEY` | 必填：`cascading` 语音、所有后端的历史压缩，以及 Pi 的默认模型 |
| `RVA_OPENAI_API_KEY` | `realtime` 和 `live`。特意不读 `OPENAI_API_KEY` |
| `ANTHROPIC_API_KEY`，或 `ANTHROPIC_AUTH_TOKEN` + `ANTHROPIC_BASE_URL` | 用 Claude Code 当 Agent。设置菜单里没有 `ANTHROPIC_API_KEY`，要写在 shell 或 `~/.rva/keys.env` 里 |

- StepFun 请求发往 `api.stepfun.ai/step_plan/v1`，使用的是 [Step Plan](https://platform.stepfun.ai/docs/en/step-plan/overview.md) 订阅。
- `live` [按会话时长计费](https://developers.openai.com/api/docs/pricing)，不说话也算。默认空闲 10 分钟和累计 60 分钟时各提醒一次，但不会自动断开。

## 使用

```
rva                        按保存的设置启动
rva --text                 只用文字，不启动音频
rva --agent <pi|claude>    指定这次用哪个 Agent
rva --no-aec               用 SoX 代替 Chrome（请戴耳机）
rva --vad <silero|energy>  选择语音检测方式（cascading）
rva setup                  设置
rva doctor                 检查环境和 key
```

| 命令 | 作用 |
|---|---|
| `/voice` | 开关语音 |
| `/agent <pi\|claude>` | 切换 Agent |
| `/model` | 查看或切换 Pi 模型 |
| `/effort` | 查看或设置推理强度 |
| `/status` | 查看后端、模型、会话文件和日志路径 |
| `/clear` | 清空当前目录的对话并取消正在跑的任务，不可撤销 |
| `/help`、`/quit` | 帮助、退出 |

`Esc` 停止播报并取消任务。连按两次 `Ctrl+C` 退出。`Ctrl+O` 展开或折叠 Agent 输出。

界面和助手的语言跟随系统。想固定某一种，可以在 `rva setup` 的「语言」里选，或把环境变量 `RVA_LANG` 设为 `en` 或 `zh`。

设置保存在 `~/.rva/config.json`。想用自己的 StepFun 克隆音色，把 ID 写进去，再到 `rva setup` 里选：

```json
"customVoices": ["your-voice-id"]
```

还有两个可选设置，只能在这个文件里改：

- `"aboutUser"`：关于你的一两句话，比如住在哪里，会写进助手的提示词。
- `"stepfunKeyFile"`：另一个 `.env` 文件的路径。别处没有设置 StepFun key 时，rva 只从里面读 `STEPFUN_RVA_KEY` 这一个变量。

环境太吵或太安静时，可以用环境变量 `RVA_VAD_POS_THRESHOLD`、`RVA_VAD_NEG_THRESHOLD`、`RVA_VAD_MIN_SPEECH_FRAMES`、`RVA_VAD_REDEMPTION_FRAMES` 调整 `cascading`。默认值见 `rva --help`。

## 数据去向

R-Voice Agent 没有自己的服务器。你的电脑用你的 key 直接连接服务商。

| 接收方 | 发送的内容 |
|---|---|
| StepFun | 用 `cascading` 时：你的录音、打的字、对话历史和要播报的回复。所有后端：压缩历史时的对话内容。用 `cascading` 和 `live` 时：Agent 的结果，用来缩成口语摘要 |
| OpenAI | 用 `realtime` 和 `live` 时：麦克风音频、打的字、当前目录之前的对话历史和任务结果 |
| Agent 所用模型的服务商 | 任务内容，以及 Agent 读到的项目文件和命令输出 |

以下内容以明文存在本机：

- `~/.rva/keys.env`：API key（只有你的用户账号能读）
- `~/.rva/sessions/`：对话历史
- `~/.rva/logs/`：日志，包含你说的话的开头部分
- `~/.rva/pi/`：Pi 的设置和会话。首次使用时，会从已有的 `~/.pi/agent` 复制模型设置
- `~/.claude/projects/`：Claude Code 自己的会话记录

本应用不保存录音。两个 Agent SDK 是第三方软件，数据处理方式以它们自己的说明为准。

## AI 生成内容

你是在和 AI 对话。语音和文字由 AI 模型生成，可能出错，使用前请自行核对。

如果你在欧盟部署或基于它开发：[AI Act 第 2 条第 12 款](https://ai-act-service-desk.ec.europa.eu/en/ai-act/article-2)给开源软件的豁免不包括第 50 条，其中要求告知用户正在和 AI 互动，并标记合成内容。

## 已知限制

- **Agent 会不经确认就改文件。** Claude Code 用 auto 权限模式运行：由它自带的安全检查判断每个操作，不会来问你。任务里点名的命令算你的要求，所以它可以提交、推送，甚至强制推送。用第三方端点时，每次检查都会多发一次请求。Pi 以你的用户权限执行命令，不会逐条询问。请在有版本控制的项目里使用。
- 语音识别出错时，可能变成错误的指令。
- `--no-aec` 没有回声消除。不戴耳机时，应用会听到自己的声音并打断自己。
- 在 macOS 27 上，系统可能约 30 秒后停掉后台的 Chrome。到「系统设置 → 通用 → 登录项与扩展」里允许 Google Chrome 在后台运行，再把 `/voice` 关掉重开。
- 每个项目目录同时只能运行一个 `rva`。
- 出现 “Not logged in” 或 “No API key found” 说明缺 key，运行 `rva doctor` 查看。它只检查有没有设置，不检查 key 是否有效。

## 开发

```bash
pnpm typecheck
pnpm build && node scripts/verify-components.mjs
```

组件测试使用模拟对象，不需要 API key。`scripts/e2e.sh`、`scripts/e2e-rt.sh`、`scripts/e2e-live.sh` 会调用真实服务并产生费用，还需要 `expect`；它们会临时修改 `~/.rva`，结束后还原。

代码分三层：语音（`src/voice`）、Agent（`src/agent`）、终端界面（`src/ui`），在 `src/cli.ts` 里组装。界面文案在 `src/i18n`，代码注释是中文。

## 维护说明

这是个人项目，按现状提供。不保证回复 issue，也不保证持续更新。

## 许可证

[MIT](LICENSE)。第三方组件见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。Claude Agent SDK 是专有软件，有自己的条款。
