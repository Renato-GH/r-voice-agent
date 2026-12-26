#!/bin/bash
# RVA Realtime 后端端到端验证(真实 OpenAI WS + gpt-realtime-2.1-mini,费用可控:
# 套件约 3 轮文本往返)。与 e2e.sh 独立:自带 ~/.rva 备份/还原 + 强制
# voiceBackend=realtime / mode=voice / aec=true(e2e.sh 起跑强制 cascading,
# 两者不能共用;顺序无所谓,各自结束时还原用户配置)。
# 用法:仓库根执行 ./scripts/e2e-rt.sh(需先 pnpm build + 环境变量 RVA_OPENAI_API_KEY)。
# 与 e2e.sh 同跑会互相覆盖对方的临时配置(共享活体 ~/.rva),用文件锁互斥。
set -u
REPO="$(cd "$(dirname "$0")/.." && pwd)"
if [ -z "${RVA_OPENAI_API_KEY:-}" ]; then
  echo "e2e-rt: 缺少环境变量 RVA_OPENAI_API_KEY,realtime 套件无法运行" >&2
  exit 1
fi
E2E_TAG=e2e-rt
# 锁 + ~/.rva 备份 + EXIT 还原(三个 e2e 共用,见 e2e-common.sh)。
source "$REPO/scripts/e2e-common.sh"
e2e_lock_and_backup

# 断言依赖确定的起始值:语音模式启动(--no-aec 触发无 AEC 警告)、mini 模型名、
# semantic VAD(对环境声最不敏感,文本轮期间不会插计划外轮次)、RVA: 标签。
# 强制失败(配置缺失/损坏)必须中止:否则应用按默认 cascading 启动,断言全落错后端。
if ! node -e "
const fs=require('fs');
const p=process.env.HOME+'/.rva/config.json';
const c=JSON.parse(fs.readFileSync(p,'utf8'));
c.voiceBackend='realtime';
c.mode='voice';
c.aec=true;
c.realtimeModel='gpt-realtime-2.1-mini';
c.realtimeVad='semantic';
c.agentProvider='pi';
c.reasoning='low';
c.llmReasoning='low';
c.userLabel='你';
c.agentLabel='RVA';
fs.writeFileSync(p,JSON.stringify(c,null,2)+'\n');
console.log('e2e-rt: 已临时切换 voiceBackend=realtime / mode=voice(结束时还原用户配置)');
"; then
  echo "e2e-rt: 强制测试配置失败(~/.rva/config.json 缺失或损坏),中止" >&2
  exit 1
fi

# 隐私隔离:移开本目录会话线(真实历史不发进 OpenAI,见 e2e-common.sh)。
e2e_isolate_session

expect "$REPO/scripts/e2e-rt.exp" "$REPO" 2>&1 | tee /tmp/rva-e2e-rt-last.log
exit "${PIPESTATUS[0]}"
