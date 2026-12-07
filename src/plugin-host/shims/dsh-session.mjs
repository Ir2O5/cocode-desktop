// Stand-in for @deepseek-ai/dsh-session when a plugin imports it without shipping
// its own copy. Plugins use it for its branded id helpers (tencent-connect/
// dsh-qqbot: `SessionId(mintSessionId())`); sessions themselves come from the
// host's services, not from this module.

const brand = (value) => String(value)

export const SessionId = brand
export const AgentId = brand
export const TurnId = brand
export const ToolCallId = brand

export default { SessionId, AgentId, TurnId, ToolCallId }
