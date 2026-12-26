/**
 * 会话线单实例锁(同一 cwd 第二个实例拒绝启动)。
 *
 * 为什么要:时间线每条消息追加写、压缩时 write-then-rename 全量重写
 * (session-timeline.ts)。同一 cwd 两个实例共用一个 JSONL:一边压缩会冲掉
 * 另一边期间写的条目,一边 /clear 会清空文件,重启后加载的是两条会话交错
 * 的历史——不会写坏 JSON,但会丢记忆、串记忆(违反「单一权威会话日志」)。
 *
 * 做法:`<会话文件>.lock` 写入 pid,`wx` 原子创建。已存在则看 pid 是否存活:
 * 活着 = 另一个实例在跑,拒绝;死了 = 上次异常退出的残留,接管。
 * 放弃了什么:不校验 pid 对应的是不是 RVA(PID 复用在单机上极少见,误判时
 * 报错信息给出锁文件路径,手动删除即可),不做跨机器/网络盘的锁。
 */

import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type SessionLockResult =
  | { ok: true; release: () => void }
  | { ok: false; pid: number; lockPath: string };

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM = 进程存在但不属于我们(仍算活着);ESRCH = 不存在。
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function acquireSessionLock(sessionPath: string): SessionLockResult {
  const lockPath = `${sessionPath}.lock`;
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lockPath, String(process.pid), { flag: "wx" });
      return { ok: true, release: () => releaseLock(lockPath) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    let holder = NaN;
    try {
      holder = Number(readFileSync(lockPath, "utf8").trim());
    } catch {
      // 读失败(刚被对方删掉):下一轮重试创建。
    }
    if (Number.isInteger(holder) && holder > 0 && holder !== process.pid && pidAlive(holder)) {
      return { ok: false, pid: holder, lockPath };
    }
    // 残留锁(持有者已退出或内容损坏):删除后重试一次。
    try {
      unlinkSync(lockPath);
    } catch {
      // 并发删除:忽略,重试创建见分晓。
    }
  }
  // 两轮都没抢到(与另一个启动中的实例并发):按「已有实例」处理,宁可拒绝。
  return { ok: false, pid: NaN, lockPath };
}

/** 只删自己持有的锁(防误删接管者的锁);幂等。 */
function releaseLock(lockPath: string): void {
  try {
    if (readFileSync(lockPath, "utf8").trim() !== String(process.pid)) return;
    unlinkSync(lockPath);
  } catch {
    // 已不存在:忽略。
  }
}
