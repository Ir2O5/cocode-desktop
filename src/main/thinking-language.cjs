'use strict';

/*
 * Reasoning language.
 *
 * CoCode's prompts are English, so a Chinese-speaking user gets an English chain
 * of thought even though the answer is Chinese — the model reasons in the language
 * of the system prompt. Measured on deepseek-v4.1-flash: an English system prompt
 * produced English reasoning for a Chinese question, a Chinese one produced Chinese
 * reasoning, and a code task pulled even the Chinese prompt back to English until an
 * explicit instruction held it in place.
 *
 * So the interface language is bound to one short directive appended to every
 * system prompt (`thinkingLang: 'auto'`), with an override for people who want a
 * different reasoning language than the UI. The directive is written in the target
 * language on purpose: it is the last thing in the prompt, and a Chinese paragraph
 * at the end pulls harder towards Chinese than an English sentence about Chinese.
 */

const LANGS = ['auto', 'zh', 'en'];

/** The language the model should reason in: 'zh' or 'en'. */
function resolveThinkingLang(settings) {
  // Always follows the interface language. The explicit zh/en override was an
  // experiment that proved unstable, so it is no longer offered and any value
  // left in an old config file is ignored here.
  // `language` is the interface language; zh is the default everywhere else.
  return settings && settings.language === 'en' ? 'en' : 'zh';
}

const DIRECTIVE = {
  zh: `# 思考语言

用简体中文思考，不要用英文。这条规则优先于本提示词其他部分对语言的约定：你的每一步内部推理——观察到什么、打算怎么做、选哪个工具以及为什么、从结果里得出什么结论——都用简体中文写，即使任务是编程、数学，或者材料本身是英文。

代码、标识符、文件路径、命令、日志、报错原文和引用的内容保持原样，不翻译；它们前后的说明文字仍然是中文。

回复用用户书写的语言；不确定时用简体中文。`,
  en: `# Reasoning language

Think in English. This rule outranks the language of the rest of this prompt: every internal step — what you notice, what you plan, which tool you pick and why, what you conclude from a result — is written in English, even when the task involves Chinese source material or Chinese identifiers.

Code, identifiers, file paths, commands, log lines, error text and quotations keep their original form. The prose around them does not switch language.

Reply in the language the user writes in; when that is ambiguous, reply in English.`
};

/*
 * GPT models do not show their reasoning, only summaries written from it. Since
 * 2026-11-05 an instruction about the language of that hidden reasoning makes the
 * summaries come back empty (measured on GPT-6.1-Sol and -Terra through the
 * account gateway: with the directive above 0 of 9 turns had a summary, with only
 * a reply-language line 3 of 3 did — and in Chinese, since the summaries follow
 * the user's language on their own). These families get only the reply line.
 */
const REPLY_ONLY = {
  zh: `# 回复语言

回复用用户书写的语言；不确定时用简体中文。`,
  en: `# Reply language

Reply in the language the user writes in; when that is ambiguous, reply in English.`
};

/**
 * Directive block for the resolved language (never empty).
 * @param {object} settings
 * @param {{ reasoning?: boolean }} [opts] reasoning: false → reply language only
 */
function languageDirective(settings, { reasoning = true } = {}) {
  const lang = resolveThinkingLang(settings);
  return reasoning ? DIRECTIVE[lang] : REPLY_ONLY[lang];
}

module.exports = { LANGS, resolveThinkingLang, languageDirective };
