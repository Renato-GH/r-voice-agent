#!/usr/bin/env node
// rva CLI 生产入口。
// 只 import dist/cli.js —— 模块末尾的 main() 调用会执行启动逻辑。
// (不在 bin 里再调一次 main(),否则帮助信息等会重复输出。)
import("./../dist/cli.js").catch((err) => {
  console.error(err);
  process.exit(1);
});
