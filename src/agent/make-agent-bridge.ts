/**
 * Agent 工厂 — 根据 agentProvider 配置创建对应 Bridge。
 *
 * 切换 Agent 时:dispose 当前 bridge → 持久化新选择到 ~/.rva/config.json
 * → 用工厂创建新 bridge。配置持久化由装配层负责,本文件只做创建。
 */

import type { AgentBridge, AgentBridgeOptions } from "./agent-bridge.js";
import { PiAgentBridge } from "./pi-agent-bridge.js";
import { ClaudeAgentBridge } from "./claude-agent-bridge.js";
import type { RvaAgentProvider } from "../rva-config.js";
import { T } from "../i18n/index.js";

/** Agent provider 类型(即 RvaUserConfig.agentProvider,单一来源防漂移)。 */
export type AgentProvider = RvaAgentProvider;

/**
 * 根据 provider 创建对应 AgentBridge。
 *
 * @param provider - "pi" | "claude"
 * @param opts - cwd / model / reasoning 等
 */
export function makeAgentBridge(
  provider: AgentProvider,
  opts: AgentBridgeOptions = {},
): AgentBridge {
  switch (provider) {
    case "pi":
      return new PiAgentBridge(opts);
    case "claude":
      return new ClaudeAgentBridge(opts);
    default: {
      const exhaustive: never = provider;
      throw new Error(T.agent.unknownProvider(String(exhaustive)));
    }
  }
}
