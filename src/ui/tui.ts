/**
 * 渲染引擎封装 — 初始化 Pi TUI 的 TuiMainScreen。
 *
 * Pi TUI(research 已核实):
 *   - TuiMainScreen extends TuiBase,主缓冲区模式(保留 scrollback,CSI 2026 同步输出)
 *   - new ProcessTerminal() 走 process.stdin/stdout
 *   - tui.start() / tui.stop() / tui.requestRender() / tui.addInputListener()
 *   - 双通道渲染:immediate(输入)/ throttled ~16ms(内容),由 requestRender 内部调度
 *
 * 本文件封装 TUI 生命周期,UI 组件注册到 tui.children。
 */

import {
  TuiMainScreen,
  ProcessTerminal,
  type TUI,
  VStack,
  type StackChild,
} from "@earendil-works/pi-tui";

export interface RvaTuiHandle {
  /** Pi TUI 实例(组件 addChild / 焦点 / 输入监听用)。 */
  readonly tui: TUI;
  /** 根容器,所有 RVA 组件挂这里。 */
  readonly root: VStack;
  /** 请求重绘(数据更新后调,走节流通道避免闪烁)。 */
  requestRender(): void;
  /** 停止 TUI(恢复终端,退出时调)。 */
  stop(): void;
}

/**
 * 启动 RVA 渲染引擎。
 * @param components 初始挂载的组件(顺序自上而下)。
 */
export function startRvaTui(components: StackChild[] = []): RvaTuiHandle {
  const terminal = new ProcessTerminal();
  const tui = new TuiMainScreen(terminal);

  const root = new VStack(components, { gap: 0 });
  tui.addChild(root);

  tui.start();

  return {
    tui,
    root,
    requestRender: () => tui.requestRender(),
    stop: () => {
      try {
        tui.stop();
      } catch {
        // 忽略(重复 stop)。
      }
    },
  };
}
