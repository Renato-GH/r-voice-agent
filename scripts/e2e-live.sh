#!/bin/bash
# RVA Live 后端(gpt-live-1.2)端到端验证(真实 OpenAI WS,时长计费!)。
# 与 e2e.sh / e2e-rt.sh 独立但共享 ~/.rva 活体与 /tmp/rva-e2e.lock 互斥。
# 成本控制:Live 按 $0.05/分钟挂钟计费——单场景
# 会话硬性短小(目标 <60s,全程目标 <10min 用量);文本往返(--text 起步,
# 不开麦克风),委派全链路(文本→TaskRunner→commentary→播报转写投影)。
# 用法:仓库根执行 ./scripts/e2e-live.sh(需先 pnpm build + 环境变量
# RVA_OPENAI_API_KEY;后台 Agent 用 Pi,需要 STEPFUN_RVA_KEY,同 e2e.sh)。
set -u
REPO="$(cd "$(dirname "$0")/.." && pwd)"
if [ -z "${RVA_OPENAI_API_KEY:-}" ]; then
  echo "e2e-live: 缺少环境变量 RVA_OPENAI_API_KEY,live 套件无法运行" >&2
  exit 1
fi
E2E_TAG=e2e-live
# 锁 + ~/.rva 备份 + EXIT 还原(三个 e2e 共用,见 e2e-common.sh)。
source "$REPO/scripts/e2e-common.sh"
e2e_lock_and_backup

# 断言依赖确定的起始值:live 后端 + 文本起步(exp 内 spawn --text;麦克风
# 不参与脚本化回合,全双工体感需人工验证)。
# 强制失败(配置缺失/损坏)必须中止:否则按默认 cascading 起跑,断言全落错后端。
if ! node -e "
const fs=require('fs');
const p=process.env.HOME+'/.rva/config.json';
const c=JSON.parse(fs.readFileSync(p,'utf8'));
c.voiceBackend='live';
c.mode='text';
c.aec=true;
c.liveModel='gpt-live-1.2';
c.liveVoice='marin';
c.agentProvider='pi';
c.reasoning='low';
c.llmReasoning='low';
c.userLabel='你';
c.agentLabel='RVA';
fs.writeFileSync(p,JSON.stringify(c,null,2)+'\n');
console.log('e2e-live: 已临时切换 voiceBackend=live / mode=text(结束时还原用户配置)');
"; then
  echo "e2e-live: 强制测试配置失败(~/.rva/config.json 缺失或损坏),中止" >&2
  exit 1
fi

# 隐私隔离:移开本目录会话线(真实历史不发进 OpenAI,见 e2e-common.sh)。
e2e_isolate_session

expect "$REPO/scripts/e2e-live.exp" "$REPO" 2>&1 | tee /tmp/rva-e2e-live-last.log
exit "${PIPESTATUS[0]}"
