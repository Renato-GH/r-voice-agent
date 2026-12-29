# R-Voice Agent

English | [简体中文](README.zh-CN.md)

R-Voice Agent (`rva`) is a terminal app for talking to a coding agent. You speak or type a request, a background agent (Pi or Claude Code) does the work in your project folder, and you see every step on screen and hear a short spoken summary.

It is for developers who are comfortable with a terminal and bring their own API keys. The interface is in English and Simplified Chinese, and the assistant speaks the interface language by default. You can ask it to switch to another language, but task summaries and a few fixed phrases stay in the interface language.

The English prompts have only had a quick test in text mode with the `cascading` backend. Voice input and output, `realtime` and `live` have not been tested in English yet. If the assistant behaves oddly in English, please open an issue.

![RVA in the terminal: Pi adds a function and runs the tests](docs/images/screenshot.png)

## Features

- **Three voice backends**, chosen in `rva setup`:

  | Backend | How it works | Service |
  |---|---|---|
  | `cascading` (default) | Local voice activity detection → speech recognition → language model → speech synthesis | StepFun |
  | `realtime` | Speech-to-speech with `gpt-realtime-2.1-mini` | OpenAI |
  | `live` | Full-duplex conversation with `gpt-live-1.1` | OpenAI |

- **Two coding agents**: Claude Code (default) and Pi. Switch at runtime with `/agent`.
- **Background tasks**: the conversation continues while the agent works. Ask for progress, or cancel by voice or with `Esc`. One task runs at a time.
- **Visible work**: tool calls, file diffs and agent output are shown in the terminal.
- **Interruptible speech**: start talking to stop the spoken reply. Echo cancellation runs through a headless Chrome.
- **Conversation memory**: each project folder has its own history, which survives restarts and is summarized when it gets long.
- **Text mode**: `rva --text` runs without audio.

## Requirements

- macOS on Apple Silicon is the platform this was developed for. The code also has Linux paths, but audio there has not been verified. On Intel Macs the bundled ONNX Runtime has no binary, so speech detection falls back to the simpler `energy` mode.
- Node.js 22.19 or later
- [pnpm](https://pnpm.io/installation) 10 or 11
- Google Chrome, Chromium or Microsoft Edge, for echo cancellation
- Optional: SoX (`brew install sox`), used when echo cancellation is off or unavailable

Xcode and an Apple developer account are not needed.

## Build and run from source

There are no prebuilt packages.

```bash
git clone https://github.com/Renato-GH/r-voice-agent.git
cd r-voice-agent
pnpm install
pnpm build
node bin/rva.js setup     # enter API keys, choose a voice backend and an agent
node bin/rva.js doctor    # check the environment and keys
```

The agent works in the folder you start `rva` from, so an alias is handy:

```bash
alias rva="node /path/to/r-voice-agent/bin/rva.js"
cd ~/my-project
rva
```

## API keys

All services are called with your own keys, and **they charge you directly**. Enter keys in `rva setup` → API keys, or set them as environment variables. Environment variables take priority.

| Variable | Needed for |
|---|---|
| `STEPFUN_RVA_KEY` | Always required: `cascading` voice, history summaries for all backends, and the default Pi model |
| `RVA_OPENAI_API_KEY` | `realtime` and `live`. `OPENAI_API_KEY` is deliberately not used |
| `ANTHROPIC_API_KEY`, or `ANTHROPIC_AUTH_TOKEN` + `ANTHROPIC_BASE_URL` | Claude Code as the agent. `ANTHROPIC_API_KEY` is not in the setup menu; set it in your shell or in `~/.rva/keys.env` |

- StepFun requests go to `api.stepfun.ai/step_plan/v1`, which uses the [Step Plan](https://platform.stepfun.ai/docs/en/step-plan/overview.md) subscription.
- `live` is [billed by session duration](https://developers.openai.com/api/docs/pricing), including silence. By default the app reminds you after 10 idle minutes and after 60 minutes in total, but it never disconnects by itself.

## Usage

```
rva                        start with your saved settings
rva --text                 text only, no audio
rva --agent <pi|claude>    choose the agent for this run
rva --no-aec               use SoX instead of Chrome (use headphones)
rva --vad <silero|energy>  choose speech detection (cascading)
rva setup                  settings
rva doctor                 check environment and keys
```

| Command | Action |
|---|---|
| `/voice` | Turn voice on or off |
| `/agent <pi\|claude>` | Switch agent |
| `/model` | List or switch Pi models |
| `/effort` | Show or set reasoning effort |
| `/status` | Show backends, models, session file and log path |
| `/clear` | Erase this folder's conversation and cancel the running task. Cannot be undone |
| `/help`, `/quit` | Help, quit |

`Esc` stops speech and cancels the task. `Ctrl+C` twice quits. `Ctrl+O` expands or collapses agent output.

The interface and the assistant follow your system language. To choose one, use `rva setup` → Language, or set `RVA_LANG` to `en` or `zh`.

Settings are stored in `~/.rva/config.json`. To use your own cloned StepFun voices, add their IDs there and pick one in `rva setup`:

```json
"customVoices": ["your-voice-id"]
```

Two more optional settings can only be edited in that file:

- `"aboutUser"`: a sentence or two about you, such as where you live. It is added to the assistant's instructions.
- `"stepfunKeyFile"`: the path of another `.env` file. If the StepFun key is not set elsewhere, rva reads only `STEPFUN_RVA_KEY` from it.

In noisy or quiet rooms, tune `cascading` with the environment variables `RVA_VAD_POS_THRESHOLD`, `RVA_VAD_NEG_THRESHOLD`, `RVA_VAD_MIN_SPEECH_FRAMES` and `RVA_VAD_REDEMPTION_FRAMES`. Defaults are listed in `rva --help`.

## Where your data goes

R-Voice Agent has no server of its own. Your computer connects directly to the providers with your keys.

| Recipient | What is sent |
|---|---|
| StepFun | With `cascading`: your recorded speech, typed text, conversation history and the replies to be spoken. With every backend: conversation history when it is summarized. With `cascading` and `live`: agent results, to shorten them for speech |
| OpenAI | With `realtime` and `live`: microphone audio, typed text, earlier conversation history of the folder, and task results |
| Your agent's model provider | The task, plus any project files and command output the agent reads |

Stored on your computer, in plain text:

- `~/.rva/keys.env`: API keys (readable only by your user account)
- `~/.rva/sessions/`: conversation history
- `~/.rva/logs/`: logs, including the beginning of what you said
- `~/.rva/pi/`: Pi settings and sessions. On first use, the model settings from an existing `~/.pi/agent` are copied here
- `~/.claude/projects/`: Claude Code's own session records

The app does not save audio recordings. The Agent SDKs are third-party software with their own data practices.

## AI-generated content

You are talking to an AI. Speech and text are generated by AI models and can be wrong, so check results before relying on them.

If you deploy or build on this in the EU: the open-source exemption in [Article 2(12) of the AI Act](https://ai-act-service-desk.ec.europa.eu/en/ai-act/article-2) does not cover Article 50, which includes telling people that they are interacting with an AI and marking synthetic content.

## Known limitations

- **The agent can change files without asking.** Claude Code runs in its auto permission mode: its built-in safety check decides on each action, and nobody is asked. A command that your task names is treated as your request, so it can commit, push or force-push. With a third-party endpoint, each check is an extra request to that endpoint. Pi runs commands with your user permissions and does not ask before each one. Use it in projects under version control.
- Speech recognition mistakes can turn into wrong instructions.
- `--no-aec` has no echo cancellation. Without headphones, the app hears and interrupts itself.
- On macOS 27, the system may stop the background Chrome after about 30 seconds. Allow Google Chrome in System Settings → General → Login Items & Extensions, then turn `/voice` off and on.
- Only one `rva` can run per project folder.
- "Not logged in" or "No API key found" means a key is missing. Run `rva doctor`. It checks that keys are set, not that they are valid.

## Development

```bash
pnpm typecheck
pnpm build && node scripts/verify-components.mjs
```

The component tests use mocks and need no API keys. `scripts/e2e.sh`, `scripts/e2e-rt.sh` and `scripts/e2e-live.sh` call the real services, cost money, and need `expect`. They temporarily change `~/.rva` and restore it afterwards.

The code has three layers: voice (`src/voice`), agent (`src/agent`) and terminal UI (`src/ui`), wired together in `src/cli.ts`. Interface text is in `src/i18n`. Code comments are in Chinese.

## Maintenance

This is a personal project, provided as is. I may not reply to issues or keep it updated.

## License

[MIT](LICENSE). Third-party components are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). The Claude Agent SDK is proprietary and has its own terms.
