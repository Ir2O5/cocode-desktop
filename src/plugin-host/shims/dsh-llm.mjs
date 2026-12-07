// Stand-in for @deepseek-ai/dsh-llm when a plugin imports it without shipping
// its own copy. CoCode does not run DSH's model stack, so the pieces a pet's
// idle chatter needs (message factories and the block assembler) are all this
// has to provide: a plugin that injects `llm` finds no such service and stays
// quiet instead of failing to link.
//
// BlockAssembler follows the shape dsh-pet uses: push() every stream chunk,
// then read blocks() (text blocks) and finish.

export const ReasoningEffortId = (id) => String(id)

export const createUserMessage = (message = {}) => ({
  role: 'user',
  content: message.content ?? [],
  source: message.source ?? { kind: 'user' }
})

export const createAssistantMessage = (message = {}) => ({
  role: 'assistant',
  content: message.content ?? [],
  source: message.source ?? { kind: 'assistant' }
})

export class BlockAssembler {
  constructor() {
    this._text = ''
    this._blocks = []
    this.finish = undefined
    this.finishReason = undefined
  }

  push(chunk) {
    if (!chunk) return
    if (typeof chunk === 'string') {
      this._append(chunk)
      return
    }
    // DSH stream chunks: { type: 'text-delta' | 'text' | 'assistant/chunk', ... }
    const type = String(chunk.type || '')
    if (type === 'text-delta' || type === 'text' || type === 'assistant/chunk' || type === 'content_block_delta') {
      this._append(chunk.text ?? chunk.delta ?? chunk.content ?? '')
    } else if (type === 'finish' || type === 'done' || type === 'message_stop') {
      this.finish = chunk.reason ?? chunk.finishReason ?? 'completed'
      this.finishReason = this.finish
    } else if (typeof chunk.text === 'string') {
      this._append(chunk.text)
    }
  }

  _append(text) {
    if (!text) return
    this._text += String(text)
    const last = this._blocks[this._blocks.length - 1]
    if (last && last.type === 'text') last.text = this._text
    else this._blocks.push({ type: 'text', text: this._text })
  }

  blocks() {
    return this._blocks.map((b) => ({ ...b }))
  }

  text() {
    return this._text
  }
}

export default { BlockAssembler, ReasoningEffortId, createUserMessage, createAssistantMessage }
