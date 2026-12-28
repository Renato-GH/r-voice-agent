# 三个 e2e 包装脚本(e2e.sh / e2e-rt.sh / e2e-live.sh)共用的数据安全段:
# 文件锁互斥、~/.rva 用户状态备份 + EXIT 还原、本目录会话线隔离。
# 此前三份逐字复制,2026-09-01 的还原加固被迫手工移植三遍——
# 这是保护真实 ~/.rva 的代码,只留一份,改一处即三套生效。
#
# 用法(调用方已 set -u):先设 REPO 与 E2E_TAG(消息前缀),再
#   source "$REPO/scripts/e2e-common.sh"
#   e2e_lock_and_backup            # 拿锁 + 备份 + 挂 EXIT trap
#   e2e_isolate_session            # (可选)移开本目录会话线
# 不在这里加固定 sleep 或改 expect 等待逻辑(等状态信号,不等时间)。

# 与其余 e2e 共享同一把锁:三者共用活体 ~/.rva,并发会互相污染配置/还原。
LOCK=/tmp/rva-e2e.lock
SESSDIR="$HOME/.rva/sessions"; LEGACY="$HOME/.rva/session.jsonl"; CFG="$HOME/.rva/config.json"
# 断言匹配中文界面,不随跑测试的机器变。
export RVA_LANG=zh
BK=""
rc=0

e2e_lock_and_backup() {
  if ! mkdir "$LOCK" 2>/dev/null; then
    echo "$E2E_TAG: 另一个实例正在运行($LOCK),与其它 e2e 并发会互相污染配置" >&2
    exit 1
  fi
  BK=$(mktemp -d)
  [ -d "$SESSDIR" ] && cp -r "$SESSDIR" "$BK/sessions"
  [ -f "$LEGACY" ] && cp "$LEGACY" "$BK/session.jsonl"
  [ -f "$CFG" ] && cp "$CFG" "$BK/config.json"
  trap e2e_restore EXIT
}

# 还原原则:先验证备份副本完整再替换;任何一步失败都
# 保留 $BK 并大声报错(退出码非零),绝不打印"已还原"。残留的测试 rva 进程
# 可能在 expect 死后继续跑 cleanup → saveUserConfig 把测试配置写成"用户配置",
# 还原前先杀掉本仓库启动的实例(pkill -f 带 $REPO 前缀,不伤用户自己的 rva)。
e2e_restore() {
  pkill -f "$REPO/bin/rva.js" 2>/dev/null && sleep 1
  if [ -d "$BK/sessions" ]; then
    rm -rf "$SESSDIR.recover" && cp -r "$BK/sessions" "$SESSDIR.recover" || { rc=1; }
    if [ $rc -eq 0 ]; then
      rm -rf "$SESSDIR" && mv "$SESSDIR.recover" "$SESSDIR" || { rc=1; }
    fi
  else
    rm -rf "$SESSDIR" || rc=1
  fi
  if [ -f "$BK/session.jsonl" ]; then
    cp "$BK/session.jsonl" "$LEGACY.recover" && mv "$LEGACY.recover" "$LEGACY" || rc=1
  else
    rm -f "$LEGACY" || rc=1
  fi
  if [ -f "$BK/config.json" ]; then
    cp "$BK/config.json" "$CFG.recover" && mv "$CFG.recover" "$CFG" || rc=1
  else
    rm -f "$CFG" || rc=1
  fi
  if [ $rc -ne 0 ]; then
    echo "$E2E_TAG: ⚠️ 还原失败!备份保留在 $BK,请手动恢复(sessions/ + config.json)" >&2
    rmdir "$LOCK" 2>/dev/null
    exit 1
  fi
  rm -rf "$BK"
  rmdir "$LOCK" 2>/dev/null
  echo "用户状态已还原(sessions + config)。"
}

# 本仓库 cwd 的会话线文件路径(与 RVA 同一规则,读 dist)。
e2e_session_path() {
  node --input-type=module -e "const m=await import('file://$REPO/dist/rva-config.js');console.log(m.sessionPathForCwd('$REPO'))"
}

# 隐私隔离:本仓库 cwd 的会话线是用户的真实历史,realtime/live 启动会把它
# 发进 OpenAI WS(影子回放/种子)——测试前移开(备份里已有原件,EXIT 还原)。
e2e_isolate_session() {
  local sessfile
  sessfile=$(e2e_session_path)
  if [ -z "$sessfile" ]; then
    echo "$E2E_TAG: 会话线路径解析失败(dist 未构建?)——隔离缺失会把真实历史发进 OpenAI,中止" >&2
    exit 1
  fi
  if [ -f "$sessfile" ]; then
    mv "$sessfile" "$BK/cwd-session-isolated.jsonl"
    echo "$E2E_TAG: 已隔离本目录会话线($sessfile,测试不读用户真实历史)"
  fi
}
