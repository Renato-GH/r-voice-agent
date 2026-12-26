#!/bin/bash
# RVA 端到端验证包装:备份 ~/.rva 用户状态 → expect 套件 → 还原。
# 用法:仓库根执行 ./scripts/e2e.sh(需先 pnpm build;约 3-4 分钟,含真实 LLM 调用)。
# config.json 一并备份并以 EXIT trap 还原——expect 中途异常退出(如 Tcl 错误)
# 也不能把测试写入的 agentProvider/mode 残留成用户真实配置。
set -u
REPO="$(cd "$(dirname "$0")/.." && pwd)"
E2E_TAG=e2e
# 锁 + ~/.rva 备份 + EXIT 还原(三个 e2e 共用,见 e2e-common.sh)。
source "$REPO/scripts/e2e-common.sh"
e2e_lock_and_backup

# e2e 套件断言的是 Cascading 路径(理解层路由/固定话术/降级提示等);
# 用户配置可能是 voiceBackend=realtime,不切回则整条断言链落错后端
# (2026-08-31 实发 8 项连锁 FAIL)。realtime 的验证走组件 mock + 人工验证。
# agentProvider 同理钉死 pi:测试 1 断言"/agent claude 已切换",起跑已是
# claude 会走"当前已是"早退分支(2026-09-01 实发 2 项 FAIL,用户白天
# 实测留下的 claude 配置)。称呼(userLabel/agentLabel)删掉回默认「你」/「RVA」:
# 断言按默认称呼匹配屏幕行(2026-10-25 用户称呼改 Renato 后「第二句输入回显」恒 FAIL)。
# 强制失败(配置缺失/损坏)必须中止(EXIT trap 先还原用户状态):否则测试
# 起跑配置不确定,断言全落错后端。
if ! node -e "
const fs=require('fs');
const p=process.env.HOME+'/.rva/config.json';
const c=JSON.parse(fs.readFileSync(p,'utf8'));
let changed=false;
if (c.voiceBackend !== 'cascading') { c.voiceBackend='cascading'; changed=true; }
if (c.agentProvider !== 'pi') { c.agentProvider='pi'; changed=true; }
for (const k of ['userLabel','agentLabel']) if (k in c) { delete c[k]; changed=true; }
if (changed) {
  fs.writeFileSync(p,JSON.stringify(c,null,2)+'\n');
  console.log('e2e: 已临时钉死 voiceBackend=cascading / agentProvider=pi / 默认称呼(结束时还原用户配置)');
}
"; then
  echo "e2e: 强制测试配置失败(~/.rva/config.json 缺失或损坏),中止" >&2
  exit 1
fi

# --version 同源断言(package.json 单一来源,与标题栏 readVersion 共用):
# 输出必须形如 "rva <package.json version>",不一致说明版本关联被破坏。
VOUT="$(node "$REPO/bin/rva.js" --version)"
PKG_V="$(node -e "console.log(require('$REPO/package.json').version)")"
if [ -z "$VOUT" ]; then
  echo "e2e: --version 无输出——dist 未构建?先 pnpm build,中止" >&2
  exit 1
fi
if [ "$VOUT" != "rva $PKG_V" ]; then
  echo "e2e: --version 输出与 package.json 不一致('$VOUT' vs 'rva $PKG_V'),中止" >&2
  exit 1
fi
echo "PASS --version 同源 package.json($VOUT)"

expect "$REPO/scripts/e2e.exp" "$REPO" 2>&1 | tee /tmp/rva-e2e-last.log
E=${PIPESTATUS[0]}

# 断言(还原前):cwd 会话线文件存在
SESSFILE=$(e2e_session_path)
if [ -n "$SESSFILE" ] && [ -f "$SESSFILE" ]; then echo "cwd-sessfile-exists=true"; else echo "cwd-sessfile-exists=false"; fi

exit $E
