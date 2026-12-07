'use strict';

const SILENT = /(?:都|大家|你们|任何人)?(?:先)?(?:不用|不要|别|不必)(?:再|出来)?(?:回复|回答|回话|回了|吭声|发言|说话)|(?:保持|请)?(?:安静|静默|沉默)|\b(?:no (?:reply|response)(?: needed)?|do not (?:reply|respond)|stay silent)\b/iu;
const REMAINING = /(?:其他|其它|其余|剩下|剩余|还没(?:有)?(?:回|发言|说)|没(?:有)?(?:回|发言|说)过)(?:的)?(?:那)?(?:[一二两三四五六几\d]+)?(?:位|个|人|同事|成员|伙伴|朋友)|\b(?:the (?:other|remaining) (?:ones|two|members)|who hasn't (?:answered|spoken)|anyone else)\b/iu;
const BROADCAST = /(?:^|[\s，。！？；：、(（])@(?:全体(?:成员)?|所有人|everyone|all)(?=$|[\s，。！？；：、,.!?;:()（）])/iu;
const ALL = /(?:大家|各位|所有人|你们|每(?:个|一)人|全体|都|一[起齐])[都也请来每人一块儿一下先]*(?:出来|说|讲|介绍|报到|露(?:个|一)?面|回[答复一下]|发[言声]|打[个声]招呼|冒[个下]?泡|聊聊|看看)|(?:请|让)?(?:每[个位]|所有|全部)(?:成员|同事|人|伙伴|机器人)|\b(?:everyone|everybody|each of you|all of you)\b/iu;
// "Each of you" asks every member; "大家看看" is a casual question the coordinator narrows down.
const EACH = /每(?:个|一)(?:人|成员|同事|伙伴|机器人)|每位|所有(?:人|成员|同事|伙伴|机器人)|全部(?:成员|同事|伙伴|机器人)|全体|\b(?:each of you|all of you)\b/iu;
const FOLLOW = /^(?:那[你呢么]|你(?:说|刚|觉得|怎么|继续|刚才|呢)|继续|刚才|接着|然后呢|为什么|如何|怎么说|展开|详细|再说)|\b(?:continue|go on|you said|what do you mean|tell me more)\b/iu;
const ALSO = /^(?:那|那么|还有|然后|再)?(?:其他|其它|其余|剩下|剩余|另外|其[他它]的)/u;
const BOUNDARY = /^(?:$|[\s@，。！？；：、,.!?:;()[\]{}（）「」"'—-]|请|能不能|麻烦|出来|来说|你来)/u;
const NO_REPLY = '[[NO_REPLY]]';

function namedMentions(members, text, hints = []) {
  const picked = new Set();
  for (const hit of text.matchAll(/@/g)) {
    const offset = hit.index;
    const tail = text.slice(offset + 1);
    const candidates = members.flatMap((bot) => [...new Set([bot.name, bot.id])].filter((alias) =>
      typeof alias === 'string' && alias && tail.startsWith(alias) && BOUNDARY.test(tail.slice(alias.length)))
      .map((alias) => ({ id: bot.id, length: alias.length }))).sort((a, b) => b.length - a.length);
    if (!candidates.length) continue;
    const longest = candidates.filter(({ length }) => length === candidates[0].length);
    const exact = longest.filter(({ id, length }) => hints.some((h) =>
      h?.id === id && h.start === offset && h.end === offset + length + 1));
    if (exact.length === 1) picked.add(exact[0].id);
    else if (longest.length === 1) picked.add(longest[0].id);
  }
  return members.filter((bot) => picked.has(bot.id));
}

function priorMessages(group, entry) {
  // A later user turn can arrive while an earlier bot is generating. Its
  // answer still belongs to the earlier turn, not the latest row in the UI.
  const index = group.messages.findIndex((row) => row.id === entry.id);
  if (index < 0) return [];
  const before = group.messages.slice(0, index);
  const origins = new Set(before.map(({ id }) => id));
  return [...before, ...group.messages.slice(index + 1).filter((row) => row.senderId && origins.has(row.replyTo))];
}

function spokeSinceQuestion(previous) {
  const last = previous.findLastIndex((entry) => !entry.senderId && !REMAINING.test(entry.text) && !ALSO.test(entry.text));
  const relevant = previous.slice(last < 0 ? 0 : last);
  const questions = new Set(relevant.filter((e) => !e.senderId).map((e) => e.id));
  return new Set(relevant.filter((e) => e.senderId && (!e.replyTo || questions.has(e.replyTo))).map((e) => e.senderId));
}

function tokens(text) {
  const out = new Set();
  for (const match of String(text || '').toLowerCase().matchAll(/[a-z][a-z0-9-]{2,}|[\p{Script=Han}]+/gu)) {
    const token = match[0];
    if (/^[a-z]/.test(token)) out.add(token);
    else for (let i = 1; i < token.length; i++) out.add(token.slice(i - 1, i + 1));
  }
  return out;
}

function uniqueBots(bots) {
  const seen = new Set();
  return bots.filter((bot) => bot && !seen.has(bot.id) && seen.add(bot.id));
}

function mentionFromHints(members, text, hints = []) {
  const body = String(text || '');
  const ids = new Set();
  for (const hint of Array.isArray(hints) ? hints : []) {
    if (!hint || typeof hint.id !== 'string' || hint.id === '@all') continue;
    if (!Number.isInteger(hint.start) || !Number.isInteger(hint.end) || hint.end < hint.start) continue;
    const member = members.find((bot) => bot.id === hint.id);
    if (!member) continue;
    const slice = body.slice(hint.start, hint.end);
    const aliases = [...new Set([member.name, member.id].filter(Boolean))];
    if (aliases.some((alias) => slice === `@${alias}`)) ids.add(member.id);
  }
  return members.filter((bot) => ids.has(bot.id));
}

function routeGroup(group, entry, members, hints = []) {
  const { text } = entry;
  const eligible = members.filter((b) => b.id !== entry.senderId);
  const none = { mode: 'silent', bots: [] };
  if (!eligible.length || SILENT.test(text)) return none;
  if (!entry.senderId && (BROADCAST.test(text) || hints?.some?.(({ id, start, end }) =>
    id === '@all' && /^(?:@全体(?:成员)?|@所有人|@all|@everyone)$/iu.test(text.slice(start, end))))) {
    return { mode: 'broadcast', bots: eligible };
  }
  const named = uniqueBots([
    ...namedMentions(eligible, text, Array.isArray(hints) ? hints : []),
    ...mentionFromHints(eligible, text, hints)
  ]);
  if (named.length) return { mode: 'named', bots: named };
  // Bots cannot use broadcasts, casual "everyone", or unmentioned replies to fan out.
  if (entry.senderId) return none;
  const previous = priorMessages(group, entry);
  const quoted = entry.replyTo && group.messages.find((row) => row.id === entry.replyTo);
  if (quoted?.senderId && eligible.some((bot) => bot.id === quoted.senderId)) {
    return { mode: 'named', bots: eligible.filter((bot) => bot.id === quoted.senderId) };
  }
  if (REMAINING.test(text) || ALSO.test(text) && /[位人个]|两位|呢[？?]?$/.test(text)) {
    const spoken = spokeSinceQuestion(previous);
    return { mode: 'remaining', bots: eligible.filter((bot) => !spoken.has(bot.id)) };
  }
  if (ALL.test(text)) return { mode: EACH.test(text) ? 'broadcast' : 'all', bots: eligible };
  if (/(?:^|[\s，。！？；：、(（])@/u.test(text)) return none;

  const [top, second] = rankMembers(group, entry, eligible);
  // `clear` lets the caller skip the coordinator when one member plainly owns the topic.
  return { mode: top.score >= 50 ? 'follow' : 'conversation', bots: [top.bot],
    clear: top.score >= 12 && top.score - (second?.score || 0) >= 8 };
}

/** Members ordered by how likely they are the one being addressed (name, follow-up, persona and recent words). */
function rankMembers(group, entry, eligible) {
  const { text } = entry;
  const previous = priorMessages(group, entry);
  const latest = previous.findLast((row) => row.senderId && eligible.some((bot) => bot.id === row.senderId));
  const words = tokens(text);
  return eligible.map((bot, i) => {
    const last = previous.findLastIndex((row) => row.senderId === bot.id);
    const bio = tokens(`${bot.name} ${bot.persona || ''}`);
    const context = tokens(previous.findLast((row) => row.senderId === bot.id)?.text);
    let score = text.includes(bot.name) ? 80 : 0;
    if (latest?.senderId === bot.id && FOLLOW.test(text)) score += 50;
    for (const word of words) score += (bio.has(word) ? 4 : 0) + (context.has(word) ? 1 : 0);
    return { bot, score, last, i };
  }).sort((a, b) => b.score - a.score || a.last - b.last || a.i - b.i);
}

// The coordinator only returns IDs. Its output never becomes a bot instruction.
// An optional "lead" moves that member to the front so the others only add to its answer.
function managerChoices(raw, eligible) {
  try {
    const parsed = JSON.parse(String(raw).trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''));
    if (!Array.isArray(parsed.wake) || parsed.wake.some((id) => !eligible.some((member) => member.id === id))) return null;
    const ids = [...new Set(parsed.wake)];
    if (typeof parsed.lead === 'string' && ids.includes(parsed.lead)) ids.sort((a, b) => (b === parsed.lead) - (a === parsed.lead));
    return ids.map((id) => eligible.find((member) => member.id === id));
  } catch (_) { return null; }
}

module.exports = { routeGroup, rankMembers, priorMessages, managerChoices, namedMentions, mentionFromHints, NO_REPLY };
