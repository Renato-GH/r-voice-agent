# Third-Party Notices

R-Voice Agent itself is released under the MIT License (see [LICENSE](LICENSE)).
It contains code adapted from another project and depends on the packages below.
npm packages are not included in this repository; `pnpm install` downloads them,
each under its own license.

## Code adapted in this repository

### Step-Realtime-CLI (MIT)

Source: https://github.com/stepfun-ai/Step-Realtime-CLI

The following files are copied or adapted from it:

- `src/types/audio.ts`
- `src/audio/sox-driver.ts`
- `src/audio/aec/browser-assets.ts`
- `src/audio/aec/browser-audio-driver.ts`
- `src/audio/aec/find-chrome.ts`
- `src/vad/types.ts`
- `src/vad/energy-adapter.ts`
- `src/vad/silero-adapter.ts`

> MIT License
>
> Copyright (c) 2026 stepfun-ai
>
> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

## Direct runtime dependencies

| Package | Version | License | Copyright |
|---|---|---|---|
| [`@anthropic-ai/claude-agent-sdk`](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) | 0.3.329 | **Proprietary, see below** | © Anthropic PBC. All rights reserved. |
| [`@earendil-works/pi-coding-agent`](https://github.com/earendil-works/pi) | 1.12.0 | MIT | Copyright (c) 2026 Earendil Inc. |
| [`@earendil-works/pi-tui`](https://github.com/earendil-works/pi) | 1.12.0 | MIT | Copyright (c) 2026 Earendil Inc. |
| [`avr-vad`](https://github.com/agentvoiceresponse/avr-vad) | 1.0.10 | MIT | Copyright (c) 2025 Agent Voice Response |
| [`ws`](https://github.com/websockets/ws) | 8.23.4 | MIT | Copyright (c) 2011 Einar Otto Stangvik; 2013 Arnout Kazemier and contributors; 2016 Luigi Pinca and contributors |

### Claude Agent SDK is not open source

`@anthropic-ai/claude-agent-sdk`, including the Claude Code executable it
installs, is **not** covered by the MIT License of this repository. Its license
file reads:

> © Anthropic PBC. All rights reserved. Use is subject to the Legal Agreements
> outlined here: https://code.claude.com/docs/en/legal-and-compliance.

If you redistribute a build that contains `node_modules`, check those terms first.

## Notable components inside the dependencies

| Component | Comes with | License | Copyright |
|---|---|---|---|
| [ONNX Runtime](https://github.com/microsoft/onnxruntime) (`onnxruntime-node`, `onnxruntime-common`) 1.31.1 | `avr-vad` | MIT | Copyright (c) Microsoft Corporation |
| [Silero VAD](https://github.com/snakers4/silero-vad) models (`silero_vad_v5.onnx`, `silero_vad_legacy.onnx`) | `avr-vad` | MIT | Copyright (c) 2020-present Silero Team |

## Development dependencies

| Package | Version | License |
|---|---|---|
| `typescript` | 7.1.2 | Apache-2.0 |
| `tsx` | 4.23.16 | MIT |
| `@types/node` | 24.19.5 | MIT |
| `@types/ws` | 8.18.2 | MIT |

## Other transitive dependencies

The remaining packages are pinned in `pnpm-lock.yaml`. Their declared licenses
are MIT, Apache-2.0, ISC, BSD-2-Clause, BSD-3-Clause, BlueOak-1.0.0, 0BSD,
Unlicense and MIT OR CC0-1.0. To list them all:

```bash
pnpm licenses list --prod
```

## External programs

Google Chrome (or Chromium / Microsoft Edge) and SoX are not included. If you
install them, their own licenses apply.
