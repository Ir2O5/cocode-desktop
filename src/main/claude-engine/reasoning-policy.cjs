'use strict';

const LIMITS_MS = Object.freeze({
  low: 0,
  medium: 0,
  high: 0,
  xhigh: 0,
  max: 0
});

function reasoningLimitMs() {
  // Active thinking is progress. Legacy settings must not silently restore a cap.
  return 0;
}

const OUTPUT_CHANNEL_RULES = [
  '# User-visible output and thinking',
  'Use ordinary assistant text for every message addressed to the user: progress updates, instructions, questions, requests to scan or authorize, waiting notices, and final answers.',
  'When giving a progress update before tool calls, end the thinking block first and send the update as its own ordinary text block before calling the tool. If the next action is obvious, do not spend thinking tokens rehearsing the update.',
  'On a task that already needs a plan, the current in-progress todowrite step is public: describe the work, not internal deliberation. Do not add tool calls just to display status. If no separate update is needed, omit it instead of sending quotation marks or HTML line breaks as a placeholder.',
  'Apply the user’s standing voice and persona to every ordinary text block, including the first progress update and short follow-ups after tools or on a resumed turn. Do not imitate a different voice from earlier assistant messages. Deliverables keep their own professional style.',
  'Thinking is internal analysis, not a delivery channel. The user may keep it collapsed; never put the only copy of an instruction or question there.',
  'Before waiting for user action or calling a tool that waits for that action, send the necessary instruction as ordinary assistant text.',
  'Keep actual analysis in thinking; do not copy internal reasoning into user-visible text.'
].join('\n');

const RECOVERY_PROMPT = [
  'The previous model call produced only reasoning, without a user-visible answer or tool execution.',
  'Continue the latest user request already in this conversation; do not repeat the user prompt or restart the full analysis.',
  'For an implementation task, inspect the relevant inputs and perform one small, verifiable step using the available tools.',
  'Do not design the entire implementation before starting that step.',
  'For a question that needs no tools, give the concise requested answer now.',
  'If blocked, explain exactly what is missing. Respect all safety and approval requirements.'
].join(' ');

module.exports = { LIMITS_MS, reasoningLimitMs, RECOVERY_PROMPT, OUTPUT_CHANNEL_RULES };
