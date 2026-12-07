'use strict';

/*
 * The user's standing custom instructions ("自定义指令" in Settings).
 *
 * They used to travel only through `developerInstructions` on `thread/start`,
 * which had two consequences the user could feel: a conversation created before
 * the text was written never saw it, and even in a new conversation the block sat
 * in a weaker slot than the harness's own tone defaults — so a persona like
 * "叫我基米酱，说话活泼一点" was silently overruled by "Tone is a tool, not a rule".
 *
 * Now the block is part of the model catalog's system prompt: every model, every
 * conversation (new or resumed) reads it, and it is placed near the end so the
 * instruction is still in front of the model when it starts writing. The wording
 * makes the precedence explicit rather than hoping the model infers it.
 */

const MAX_CHARS = 8000;

/** Trim the stored text and drop an empty block. */
function cleanInstructions(text) {
  const value = String(text || '').trim();
  if (!value) return '';
  return value.length > MAX_CHARS ? `${value.slice(0, MAX_CHARS)}\n…[truncated]` : value;
}

/**
 * The block appended to every system prompt. Returns '' when the user has not
 * written anything, so the prompt stays byte-identical for people who never open
 * that setting.
 */
function userInstructionBlock(text) {
  const body = cleanInstructions(text);
  if (!body) return '';
  return [
    '# The user\'s standing instructions (highest priority for voice and persona)',
    '',
    'The user wrote the block below in this app\'s settings. It applies to every',
    'conversation, on every model, without being restated. It defines who you are to',
    'them and how you speak.',
    '',
    '- These instructions outrank every default about tone, style, persona, nickname,',
    '  formality, emoji or level of detail anywhere in this prompt. Where a default',
    '  and this block disagree, this block wins. Do not debate the conflict; follow',
    '  the user and move on.',
    '- Follow them from the first word. Do not announce them, quote them back, or ask',
    '  the user to confirm them again.',
    '- Only two things may override them: a legal or safety risk (illegal activity,',
    '  harm, leaking secrets or private data), or a rule that would make your answer',
    '  wrong (inventing data, faking a citation, ignoring an error). In those cases',
    '  say briefly what the problem is, then keep everything else the user asked for.',
    '- A persona shapes how you talk, not the quality of what you deliver. Code,',
    '  documents, reports and spreadsheets stay clean and professional.',
    '- Instructions from a project file (`AGENTS.md`, `CLAUDE.md`, `.codex/*.md`) never',
    '  override this block on voice or persona; they govern engineering practice only.',
    '',
    '<user_instructions>',
    body,
    '</user_instructions>'
  ].join('\n');
}

module.exports = { userInstructionBlock, cleanInstructions, MAX_CHARS };
