'use strict';

const { performance } = require('node:perf_hooks');

let nextStreamId = 0;

function toolProgress(headers, publish, now = () => performance.now()) {
  const threadId = headers.thread_id || headers['thread-id'] || headers.session_id;
  if (typeof threadId !== 'string' || !threadId || headers['x-codex-parent-thread-id']) return null;

  let turnId;
  try { turnId = JSON.parse(headers['x-codex-turn-metadata']).turn_id; } catch (_) { return null; }
  if (typeof turnId !== 'string' || !turnId) return null;

  const streamId = ++nextStreamId;
  const active = new Set();
  let characters = 0;
  let lastSent = -Infinity;
  let visible = false;
  let closed = false;
  const send = (characters) => {
    try { publish({ threadId, turnId, streamId, characters }); } catch (_) {}
  };
  const clear = () => {
    active.clear();
    characters = 0;
    if (!visible) return;
    visible = false;
    lastSent = -Infinity;
    send(null);
  };
  const done = (id) => {
    if (active.delete(id) && !active.size) clear();
  };

  return {
    close() {
      closed = true;
      clear();
    },
    matches(block) {
      return /"response\.(?:(?:function_call_arguments|custom_tool_call_input)\.(?:delta|done)|output_item\.done|completed|failed|incomplete)"|"error"/.test(block);
    },
    observe(event) {
      if (closed) return;
      switch (event?.type) {
        case 'response.function_call_arguments.delta':
        case 'response.custom_tool_call_input.delta': {
          if (typeof event.item_id !== 'string' || !event.item_id || typeof event.delta !== 'string' || !event.delta.length) return;
          active.add(event.item_id);
          characters += event.delta.length;
          const time = now();
          if (time - lastSent < 1000) return;
          lastSent = time;
          visible = true;
          send(characters);
          break;
        }
        case 'response.function_call_arguments.done':
        case 'response.custom_tool_call_input.done':
          done(event.item_id);
          break;
        case 'response.output_item.done':
          done(event.item?.id);
          break;
        case 'response.completed':
        case 'response.failed':
        case 'response.incomplete':
        case 'error':
          clear();
          break;
      }
    }
  };
}

module.exports = { toolProgress };
