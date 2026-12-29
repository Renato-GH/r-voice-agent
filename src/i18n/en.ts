/** 英文文案,同时定义文案表的结构(zh.ts 必须与它一致,缺一条就编译不过)。 */
export const en = {
  common: { none: "none", listSep: ", ", sentenceSep: ". " },

  labels: { you: "You", me: "Me", followAgent: "Same as agent" },

  help: `rva — Renato Voice Agent (a voice-driven coding agent)

Usage:
  rva [options]

Commands:
  setup                 Interactive settings (mode, AEC, VAD, agent, voice, reasoning, API keys), saved in ~/.rva/
  doctor                Check the environment and API keys

Options:
  --text, -t           Text mode for this run (no audio, not saved; turn voice on any time with /voice)
  --no-aec             Turn off AEC and use sox (default: AEC through Chrome)
  --vad <type>         Speech detection: silero (default) | energy
  --agent <provider>   Agent: pi | claude (overrides the saved setting)
  --help, -h           Show this help
  --version, -v        Show the version

Speech detection (environment variables):
  RVA_VAD_POS_THRESHOLD   Speech probability needed to start (silero default 0.6)
  RVA_VAD_NEG_THRESHOLD   Probability below which it counts as silence (silero default 0.4)
  RVA_VAD_MIN_SPEECH_FRAMES  Frames of speech before speech_start (silero default 8)
  RVA_VAD_REDEMPTION_FRAMES  Frames of silence before speech_end (silero default 48, about 1.5s)

Interface language:
  RVA_LANG=en|zh         Overrides the setting in rva setup, which follows the system language by default

Examples:
  rva                    Start in the mode chosen in setup (voice = silero VAD + AEC)
  rva --text             Text mode for this run
  rva --agent pi         Use the Pi agent
  rva setup              Settings (saves and exits without starting a conversation)
  rva doctor             Run this first on a new computer to see what is missing
`,

  cli: {
    audioUnavailable: (capture: string, playback: string) =>
      `Audio device unavailable (recording: ${capture}, playback: ${playback}). macOS: brew install sox`,
    vadFallback:
      "[Voice] silero VAD failed to start, so energy VAD is used instead. Turn-taking may be less accurate in noisy rooms. Use --vad energy to choose it explicitly.",
    noAecWarning:
      "[Voice] Warning: AEC is off (direct sox). In realtime mode RVA hears its own speech and may keep interrupting itself. Turn AEC on, or use the cascading backend.",
    taskBadge: (elapsed: string) => `⚙ Task ${elapsed}`,

    agentAlready: (p: string) => `[Agent] Already using ${p}.`,
    agentSwitched: (p: string) => `[Agent] Switched to ${p}.`,
    agentUsage: (current: string) => `[Usage] /agent <pi|claude>. Current: ${current}`,
    agentSwitchFailed: (e: string) => `Could not switch agent: ${e}`,

    llmRoleCascading: "routing + memory summaries",
    llmRoleOther: "result summaries + memory summaries",
    modelNotReported: "(not reported until the first task)",
    status: (s: StatusInfo) =>
      [
        "[Status]",
        `  Voice backend: ${s.backend} · conversation model: ${s.convModel} · voice ${s.voiceOn ? "on" : "off"}`,
        `  LLM layer: ${s.llmModel} (${s.llmRole}) · effort: ${s.llmEffort}`,
        `  Agent: ${s.agent} · model: ${s.agentModel} · effort: ${s.agentEffort}`,
        `  Session: ${s.session}`,
        `  Log: ${s.log}`,
      ].join("\n"),

    effortCurrent: (agent: string, llm: string) =>
      `[Effort] Agent: ${agent} · LLM: ${llm}. /effort <level> sets both · /effort agent|llm <level> sets one`,
    effortUsage: (levels: string, agent: string, llm: string) =>
      `[Usage] /effort <${levels}> | /effort <agent|llm> <level>. Current: Agent ${agent} · LLM ${llm}`,
    effortLiveAgentOnly: (level: string) =>
      `[Effort] Agent → ${level}. The live backend has no LLM effort setting, so that part was ignored`,
    effortLiveUnsupported: "[Effort] The live backend has no LLM effort setting",
    effortSet: (scope: string, level: string, note: string) => `[Effort] ${scope} → ${level}${note}`,
    effortRealtimeNote: (level: string) => ` (realtime reasoning: ${level})`,
    effortStepfunNote: (model: string) => ` (${model} goes up to high, so high is used)`,

    modelFixed: (agent: string) =>
      `[Model] ${agent} takes its model from the endpoint settings (ANTHROPIC_*), so it cannot be changed here. /model works after /agent pi.`,
    modelCurrentMark: " ← current",
    modelList: (agent: string, lines: string) =>
      `[Model] Models available to ${agent}:\n${lines}\n/model <number|provider/id> to switch`,
    modelNone: "[Model] No model available. Check ~/.rva/pi/models.json and its key (rva doctor).",
    modelAmbiguous: (arg: string, matches: string) =>
      `[Model] "${arg}" matches several: ${matches}. Use the full provider/id.`,
    modelUnknown: (arg: string) => `[Model] No model "${arg}". Use /model to see the list.`,
    modelAlready: (m: string) => `[Model] Already using ${m}.`,
    modelSwitched: (m: string) => `[Model] Switched to ${m} (now the default for future runs).`,
    modelError: (e: string) => `[Model] ${e}`,

    sessionCleared: "[Session] Cleared (RVA memory + agent session).",
    sessionResumed: (n: number) => `[Session] Continuing the last conversation (${n} entries). Use /clear to start over`,
    unknownCommand: (text: string) => `[Unknown command] ${text}. Use /help to see the commands`,

    liveIdle:
      "[Voice] The live session is idle but still billed by time (about $3 an hour). Quit if you are not using voice, or switch to cascading/realtime.",
    liveLong: (min: number) =>
      `[Voice] The live session has been running for more than ${min} minutes (billed by time). If you are stepping away, quit or switch to cascading/realtime.`,
    keyMissing: (backend: string) => `RVA_OPENAI_API_KEY is not set (required by the ${backend} backend)`,
    voiceNotice: (m: string) => `[Voice] ${m}`,

    eventDelegated: (label: string) => `(Task handed to the coding agent: ${label})`,
    eventInterrupted: "(Speech interrupted)",
    eventNotAddressed: "(No reply: this did not seem to be addressed to the assistant)",

    understandingError: (e: string) => `Understanding step failed: ${e}`,
    understandingErrorDirect: (e: string) => `Understanding step failed, sent straight to the agent: ${e}`,
    voiceError: (e: string) => `Voice error: ${e}`,
    voiceCrashed: (e: string) => `Voice stopped unexpectedly: ${e}`,
    voiceInitFailed: (e: string) => `Could not start voice: ${e}`,
    voiceStartFailed: (e: string) => `Could not start voice: ${e}`,
    connectFailed: (e: string) => `Could not connect the session: ${e}`,
    audioNotReady: "audio/VAD not initialized (required by createCascadingConversation)",
    audioInitFallback: (e: string) => `Audio failed to start, running in text mode (use /voice to retry): ${e}`,
    audioVadInitFailed: (e: string) => `Audio/VAD failed to start. Voice is unavailable, but you can type: ${e}`,
    conversationCreateFailed: (e: string) => `Could not create the conversation: ${e}`,
    conversationLoopFailed: (e: string) => `Conversation loop failed: ${e}`,
    initAudio: "[Voice] Starting audio…",
    initAudioVad: "[Voice] Starting audio and VAD…",
    voiceOn: "[Voice] On.",
    voiceOffRealtime: "[Voice] Off (the session stays open, replies are text). Use /voice to turn it back on.",
    voiceOffLive:
      "[Voice] Off (the session stays open and text still works, but time is still billed while muted). Use /voice to turn it back on.",
    voiceOffCascading: "[Voice] Off, switched to text mode. Use /voice to turn it back on.",
    cascadingUsageNote: "per-turn calls, no session window",

    lockUnknown: "another instance that is starting",
    lockHeld: (who: string, path: string) =>
      `RVA is already running in this folder (${who}). A folder has one conversation history, so only one instance can run at a time.\n` +
      `If you are sure it is not running, delete ${path} and try again.`,
    configLoadFailed: (e: string) => `Could not load settings: ${e}`,
    openaiKeyNeeded: (backend: string) =>
      `voiceBackend=${backend} needs the environment variable RVA_OPENAI_API_KEY (exactly this name; OPENAI_API_KEY is not used).\n` +
      "Run rva setup → API keys and enter your OpenAI key (saved in ~/.rva/keys.env), or switch back to cascading in setup.",
    crashed: (ev: string, detail: string) => `RVA quit unexpectedly (${ev}): ${detail}`,
    startFailed: (e: string) => `rva could not start: ${e}`,
  },

  slash: {
    title: "[Commands]",
    effort: "Set reasoning effort (no argument: show both layers)",
    agent: "Switch agent",
    model: "Show or switch Pi models (no argument: list them)",
    modelArg: "<number|provider/id>",
    voice: "Turn voice on or off",
    status: "Show backend, models, effort, session file and log path",
    clear: "Erase the conversation (RVA memory + agent session) and cancel the running task. Cannot be undone",
    help: "Show the commands",
    quit: "Quit RVA",
  },

  doctor: {
    nodeOk: (v: string, min: string) => `${v} (needs >= ${min})`,
    nodeOld: (v: string, min: string) => `${v} is too old, needs >= ${min}`,
    chromeMissing: "Google Chrome not found. Echo cancellation needs it",
    installed: "installed",
    soxMissing: (aec: boolean) =>
      `not installed (brew install sox). ${aec ? "Needed for audio when AEC is unavailable" : "Needed for audio when AEC is off"}`,
    keySet: (source: string) => `set (${source})`,
    keyNeeded: "not set (needed by the current settings)",
    keyOptional: "not set (not needed by the current settings)",
    ignoredVars: (names: string) => `Ignored ${names}: only ANTHROPIC_* and *_KEY / *_TOKEN variables are used`,
    piLabel: "Pi model",
    piNoDefault: (path: string) => `no default model in ${path}`,
    piNotListed: (name: string, path: string) => `${name} is not in ${path}`,
    piNoKey: (name: string) => `${name} has no key (check the variable that apiKey refers to in models.json)`,
    checkFailed: (e: string) => `check failed: ${e}`,
    header: (config: string, keys: string) => `rva doctor (settings ${config} · keys ${keys})`,
    current: (backend: string, agent: string) => `Current: ${backend} voice backend · agent ${agent}`,
    failed: (n: number) => `${n} ${n === 1 ? "item needs" : "items need"} attention. Enter keys in rva setup → API keys.`,
    allOk: "Everything is ready.",
  },

  keys: {
    sourceEnv: "environment variable",
    stepfunLabel: "StepFun key",
    stepfun:
      "Required. Used by cascading for speech recognition, speech synthesis and understanding, by every backend for summaries, and by Pi's default model (StepFun)",
    openai: "Needed by the realtime and live backends. Not needed if you only use cascading",
    claudeToken: "Needed when the agent is Claude Code (token for a proxy endpoint such as Z.ai). Not needed for Pi",
    claudeEndpointLabel: "Claude endpoint",
    claudeEndpoint: "Address of a Claude proxy endpoint (such as Z.ai's Anthropic-compatible one). Leave empty to use Anthropic directly",
    fileHeader: `# RVA API keys (written by rva setup, can be edited by hand; format KEY=value, lines starting with # are comments)
# Variables already set in the shell win, this file only fills gaps. ANTHROPIC_* works as a group: ignored if the shell already has Claude credentials.
# Only ANTHROPIC_* and *_KEY / *_TOKEN variables are used. Other names are ignored (rva doctor lists them).
`,
  },

  setup: {
    title: "rva settings (↑↓ to move · Enter/Space to change)",
    hint: "Press Enter on items marked › to open them · when done, press Enter on “Save and exit” · Esc/Ctrl+C discards changes",
    back: "Esc to go back",
    current: " (current)",
    lineSettings: (line: string) => `${line} settings`,

    mode: "Start in",
    modeVoice: "voice",
    modeText: "text",
    modeDesc: "voice: talk (needs a microphone); text: type",
    backend: "Voice backend",
    backendDesc:
      "cascading: StepFun pipeline (default); realtime: OpenAI speech-to-speech; live: gpt-live-1.2 full duplex (both need RVA_OPENAI_API_KEY; live is billed by time)",
    aec: "Echo cancellation (AEC)",
    on: "on",
    off: "off",
    aecDesc: "For all backends. On: echo cancellation through Chrome (recommended). Off: uses sox, may echo",
    llmReasoning: "Conversation effort",
    llmReasoningDesc:
      "cascading: understanding and result summaries; realtime: mapped to its own levels; live: not used. step-3.7-flash only has low|medium|high (higher levels use high); step-5 supports all five. Change it while running with /effort",
    agent: "Agent",
    agentDesc: "claude: Claude Code (default); pi: earendil's coding agent. Used by all backends",
    reasoning: "Agent effort",
    reasoningDesc: "How much the agent (Pi/Claude) thinks about a task, from low (fastest) to max (deepest)",
    language: "Language / 语言",
    languageAuto: "auto",
    languageDesc: "Language of the interface, and the one the assistant speaks by default; auto follows the system. Applies the next time rva starts",

    keysTitle: "API keys",
    keysDesc: "StepFun, OpenAI and Claude keys, saved in ~/.rva/keys.env (shell environment variables win)",
    labelsTitle: "Display names",
    labelsDesc: "Names shown for you and the agent in the conversation",
    userLabel: "Your name",
    userLabelDesc: "Shown for you in the conversation (default You). Edit config.json to use any text",
    agentLabel: "Agent name",
    agentLabelDesc: "Shown for the agent in the conversation (default RVA). Edit config.json to use any text",

    save: "Save and exit",
    saveValue: "save",
    saveDesc: "Apply the changes to ~/.rva/config.json and keys.env",
    discard: "Discard changes and exit",
    discardValue: "exit",
    discardDesc: "Keep the previous settings",

    cascadingDesc: "StepFun pipeline: VAD · voice · StepFun model",
    realtimeDesc: "OpenAI speech-to-speech: turn detection · voice",
    liveDesc: "gpt-live-1.2 full duplex: voice",
    vad: "Speech detection (VAD)",
    vadDesc: "silero: neural network, copes with noise (recommended); energy: simple loudness check",
    ttsVoice: "Voice",
    ttsVoiceDesc: "7 StepFun voices plus your own cloned voices (add or remove voice IDs under customVoices in ~/.rva/config.json)",
    stepfunModel: "StepFun model",
    stepfunModelDesc:
      "Used by cascading for understanding, and by every backend for result and memory summaries (default step-3.7-flash). Applies after a restart",
    turnDetection: "Turn detection",
    turnDetectionDesc:
      "server: splits on silence, speech can be interrupted (default, documented); semantic: splits on meaning, steadier; interrupting is supported but did not always trigger in our tests",
    voice: "Voice",
    realtimeVoiceDesc: "OpenAI realtime voice (default marin)",
    liveVoiceDesc:
      "gpt-live-1.2 voice (default marin): the 10 realtime voices plus 38 live-only ones (including Mandarin, Japanese, Korean, Spanish, German and French). Separate from the realtime voice",

    piModel: "Pi model",
    piModelDesc:
      "Model used when the agent is pi (saved in ~/.rva/pi/settings.json). You can also change it while running with /model. Models for a key you just entered appear after you reopen setup",
    piModelNone: "(none available)",
    piModelNoneDesc: "No model has a key yet. Run rva doctor to see what is missing",
    notSetParen: "(not set)",

    keyDelete: "will be deleted",
    keyPendingSecret: "will be saved (entered)",
    keyPending: (v: string) => `will be saved: ${v}`,
    keyNotSet: "not set",
    keySet: (source: string) => `set · ${source}`,
    keysSummary: (n: number, total: number, edited: boolean) => `${n}/${total} set${edited ? " · edited" : ""}`,
    chars: (n: number) => `(${n} ${n === 1 ? "character" : "characters"})`,
    keyInputHint: "Paste and press Enter · Enter on an empty line deletes the key · Esc cancels",

    discarded: "Changes discarded. Settings are unchanged.",
    saveFailed: (what: string, e: string) => `Could not save ${what}: ${e}`,
    whatKeys: "API keys (~/.rva/keys.env)",
    whatConfig: "settings (~/.rva/config.json)",
    whatPiModel: "Pi model",
    keysSaved: "API keys saved to ~/.rva/keys.env",
    shadowed: (names: string) =>
      `Note: the shell environment wins for ${names} (ANTHROPIC_* is taken from the shell as a group if it already has Claude credentials), so what you entered will not be used.`,
    configSaved: "Settings saved to ~/.rva/config.json",
    piModelSaved: (m: string) => `Pi model set to ${m}`,
    someFailed: (names: string) => `Not saved: ${names}. Everything else was saved. Run rva setup again to retry.`,
    next: "Run rva to start. If you are not sure everything is ready, run rva doctor.",
  },

  config: {
    voices: {
      "vibrant-youth": "Vibrant youth (audiobook)",
      "lively-girl": "Lively girl (audiobook)",
      "soft-spoken-gentleman": "Soft-spoken gentleman (audiobook)",
      "magnetic-voiced-male": "Magnetic male (audiobook)",
      zixinnansheng: "Confident male (companion)",
      "elegantgentle-female": "Elegant female (companion)",
      "livelybreezy-female": "Lively, breezy female (customer service)",
    } as Record<string, string>,
    customVoice: (id: string) => `Custom ${id}`,
    stepfunKeyMissing: (name: string) =>
      `StepFun key not found: the environment variable ${name} is not set.\n` +
      `Run rva setup → API keys and enter ${name} (saved in ~/.rva/keys.env).`,
  },

  ui: {
    aiNotice: "You are talking to an AI. It can make mistakes",
    tipsText: "Enter to send · Esc to interrupt · Ctrl+C twice or Ctrl+D to quit · /help for commands",
    tipsVoice: "Just talk · Esc to interrupt · Ctrl+C twice to quit · /help for commands",
    text: "text",
    voice: "voice",
    backend: "Agent",
    mode: "Mode",
    effort: "Effort",
    idle: "● Ready",
    listening: "🎙 Listening",
    thinking: "⏳ Working",
    speaking: "🔊 Speaking",
    footerText: (state: string) => `Text ${state}`,
    voiceReady: "🎙 On",
    conversation: "Chat",
    note: (n: string) => ` (${n})`,
    fold: (n: number) => `… (${n} more ${n === 1 ? "line" : "lines"}, ctrl+o to expand)`,
    agentStarted: (name: string) => `${name} started`,
    done: "done",
    interrupted: "interrupted",
    error: (m: string) => `Error: ${m}`,
  },

  agent: {
    disposed: (name: string) => `${name} has been disposed`,
    promptActive: "The previous prompt has not finished (consume its events first)",
    unknownProvider: (p: string) => `Unknown agentProvider: ${p}`,
    claudeAuthTitle: "Claude sign-in failed",
    claudeAuthHint:
      "ANTHROPIC_AUTH_TOKEN is invalid or does not work with ANTHROPIC_BASE_URL. Fix it in rva setup → API keys and restart RVA" +
      " (if the shell already has ANTHROPIC_* credentials, those are used as a group, so change them there)",
    claudeAuthCheck: "Claude sign-in failed. Check that ANTHROPIC_AUTH_TOKEN / ANTHROPIC_BASE_URL are loaded correctly",
    claudeBillingTitle: "The Claude endpoint reported a billing error",
    claudeBillingHint: "check the balance or plan of that account",
    claudeDisconnected: "Connection to Claude lost",
    claudeEnded: "Connection to Claude closed",
    claudeFailed: "Claude failed",
    claudeUnchecked: "Claude's safety check did not finish, so some actions did not run. Try again. If it keeps happening, use another endpoint or switch to Pi",
    modelSwitchBusy: "A task is running. Switch models when it is done",
    noSuchModel: (ref: string) => `No such model: ${ref}`,
    modelFormat: (ref: string) => `Models are written as provider/id: ${ref}`,
  },

  voice: {
    contextLimit: "[Context nearly full, rebuilding the session]",
    reasonContext: "context rebuild",
    reasonClear: "/clear",
    reasonSeed: "history reload",
    reasonDropped: "connection dropped",
    timeoutRealtime: "Connection timed out: no session.updated from the server",
    timeoutLive: "Connection timed out: no session.started from the server",
    endedByServer: (reason: string) => `The server ended the voice session (${reason}). Reconnecting.`,
    reconnectFailed: (e: string) => `Could not reconnect the session: ${e}`,
    captureStopped: (reason: string) => `Microphone stopped: ${reason}. Turn /voice off and on to restart it`,
    captureStoppedSession: (reason: string) =>
      `Microphone stopped: ${reason}. The session stays open with text replies. Turn /voice off and on to restart voice`,
    captureError: (e: string) => `audio stream error: ${e}`,
    captureEnded: "the audio stream ended unexpectedly (audio source crashed or disconnected)",
    queueOverflow: "Connection lost and too many messages were waiting, so they were dropped",
    configRejected: (e: string) => `The server rejected the session settings: ${e}`,
    connectionClosed: "Connection closed",
    connectionClosedCode: (code: string, reason: string) => `Connection closed (code=${code} ${reason})`,
    reconnected: (reason: string) => `Reconnected (${reason}). The conversation was restored from local history.`,
    aecDisconnected: (hint: string) => `Lost the AEC browser (Chrome helper quit or its page closed)${hint}`,
    aecHint:
      ". If voice stops about 30 seconds after you turn it on, check that Google Chrome is allowed in System Settings → General → Login Items & Extensions → Allow in the Background",
    oddLength: (n: number) => `upsample24to48: input length ${n} is odd, which breaks byte alignment. Callers must pass an even length.`,
    asrError: (e: string) => `Speech recognition error: ${e}`,
    ttsError: (e: string) => `Speech synthesis error: ${e}`,
    ttsNoAudio: "The TTS stream ended without any audio (no speech.audio.delta event; check the event protocol)",
    llmTimeout: (s: number) => `LLM timed out (no response for ${s}s)`,
    llmNoContent: "The LLM response has no choices[0].message.content",
    noBody: (label: string) => `${label} response has no body`,
    stalled: (s: number) => `no response for ${s}s`,
    stalledLabel: (label: string, s: number) => `${label} timed out: no response for ${s}s`,
  },
};

/** /status 的内容。 */
export interface StatusInfo {
  backend: string;
  convModel: string;
  voiceOn: boolean;
  llmModel: string;
  llmRole: string;
  llmEffort: string;
  agent: string;
  agentModel: string;
  agentEffort: string;
  session: string;
  log: string;
}

export type Messages = typeof en;
