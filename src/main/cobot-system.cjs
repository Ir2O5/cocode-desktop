'use strict';

const { execFile } = require('node:child_process');
const { COMM_TOOLS, planCommunication, executeCommunication } = require('./cobot-communications.cjs');

// Native macOS Calendar and Reminders for CoBots, through EventKit (JXA bridge).
// Each operation is its own CoBot grant; macOS asks the user once for CoCode's
// own access (Info.plist usage descriptions) the first time a granted Bot uses it.

const MAX_ITEMS = 200;
const DAY = 24 * 60 * 60;
const date = { type: 'string', description: 'Local date YYYY-MM-DD, or date and time YYYY-MM-DDTHH:mm' };
function tool(name, description, properties, required = []) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}
const SYSTEM_TOOLS = Object.freeze([
  tool('calendar_events', '读取 macOS 日历在一段日期内的日程（默认从今天起 7 天）。', {
    from: { type: 'string', description: 'Local date YYYY-MM-DD' }, days: { type: 'integer', minimum: 1, maximum: 31 },
    query: { type: 'string', maxLength: 80 }
  }),
  tool('calendar_add', '在 macOS 日历中新建一个日程。不会邀请任何人。只有日期时为全天日程。', {
    title: { type: 'string', minLength: 1, maxLength: 200 }, start: date, end: date,
    location: { type: 'string', maxLength: 200 }, notes: { type: 'string', maxLength: 2000 }, calendar: { type: 'string', maxLength: 100 }
  }, ['title', 'start']),
  tool('reminders_list', '读取 macOS 提醒事项（默认只看未完成的）。', {
    list: { type: 'string', maxLength: 100 }, includeCompleted: { type: 'boolean' }, query: { type: 'string', maxLength: 80 }
  }),
  tool('reminders_add', '在 macOS 提醒事项中新建一条提醒。', {
    title: { type: 'string', minLength: 1, maxLength: 200 }, due: date,
    notes: { type: 'string', maxLength: 2000 }, list: { type: 'string', maxLength: 100 }
  }, ['title']),
  ...COMM_TOOLS
]);
const SYSTEM_TOOL_NAMES = new Set(SYSTEM_TOOLS.map(({ name }) => name));
const COMM_TOOL_NAMES = new Set(COMM_TOOLS.map(({ name }) => name));
const GRANTS = Object.freeze({
  calendar_events: ['calendarRead', '日历'], calendar_add: ['calendarWrite', '日历'],
  reminders_list: ['remindersRead', '提醒事项'], reminders_add: ['remindersWrite', '提醒事项']
});

const ERRORS = Object.freeze({
  invalid_arguments: 'Invalid arguments for this tool.',
  system_unsupported: 'These system integrations are only available on macOS.',
  permission_required: 'macOS has not allowed CoCode to access this data yet. Ask the user to allow CoCode in the system prompt, or in System Settings › Privacy & Security › Calendars / Reminders, then try again.',
  permission_denied: 'macOS denied CoCode access. The user can allow it in System Settings › Privacy & Security › Calendars / Reminders. Do not try another route.',
  restricted: 'Access is restricted on this Mac (device management or parental controls).',
  write_only: 'CoCode only has add-only access to Calendar, so events cannot be read. The user can switch it to Full Access in System Settings › Privacy & Security › Calendars.',
  calendar_not_found: 'No calendar or list with that exact name.',
  read_only_calendar: 'That calendar cannot be modified.',
  no_default: 'There is no default calendar or list for new items.',
  save_failed: 'macOS could not save the item.',
  system_unavailable: 'Calendar or Reminders could not be reached.'
});

const failure = (code, detail) => ({ ok: false, code,
  message: detail ? `${ERRORS[code] || ERRORS.system_unavailable} ${clean(detail, 300)}` : ERRORS[code] || ERRORS.system_unavailable });
const clean = (text, max) => [...String(text ?? '').replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim()].slice(0, max).join('');
const okText = (value, max) => typeof value === 'string' && value.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
const okName = (value) => okText(value, 100) && value.trim() === value && value.length > 0;

/** Local date or date-time → { at: epoch seconds, dateOnly }; null when invalid (2026-02-30, 25:00). */
function parseLocal(value) {
  const m = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?$/.exec(value);
  if (!m) return null;
  const [y, mo, d, h = 0, mi = 0] = m.slice(1).map((v) => (v === undefined ? undefined : Number(v)));
  const when = new Date(y, mo - 1, d, h ?? 0, mi ?? 0);
  if (when.getFullYear() !== y || when.getMonth() !== mo - 1 || when.getDate() !== d ||
    when.getHours() !== (h ?? 0) || when.getMinutes() !== (mi ?? 0) || y < 1970 || y > 2100) return null;
  return { at: Math.floor(when.getTime() / 1000), dateOnly: m[4] === undefined };
}

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const pad = (n) => String(n).padStart(2, '0');
function formatLocal(seconds, dateOnly = false) {
  if (!Number.isFinite(seconds)) return null;
  const d = new Date(seconds * 1000);
  const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${WEEK[d.getDay()]}`;
  return dateOnly ? day : `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Validate one call and name its grant. Returns { ok, capability, target, request } where
 * `request` is the exact EventKit request, or a failure.
 */
function planSystem(name, args) {
  if (COMM_TOOL_NAMES.has(name)) return planCommunication(name, args);
  const tool = SYSTEM_TOOLS.find((entry) => entry.name === name);
  if (!tool || !args || typeof args !== 'object' || Array.isArray(args)) return failure('invalid_arguments');
  const { properties, required } = tool.inputSchema;
  if (Object.keys(args).some((key) => !Object.hasOwn(properties, key)) || required.some((key) => args[key] === undefined)) return failure('invalid_arguments');
  const [capability, target] = GRANTS[name];
  const grant = (request) => ({ ok: true, capability, target, persistable: true, request });
  const bad = () => failure('invalid_arguments');
  if (args.query !== undefined && !okText(args.query, 80)) return bad();
  switch (name) {
    case 'calendar_events': {
      const today = new Date();
      const from = args.from === undefined ? parseLocal(`${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`) : parseLocal(args.from);
      const days = args.days ?? 7;
      if (!from || !from.dateOnly || !Number.isSafeInteger(days) || days < 1 || days > 31) return bad();
      // Add calendar days, not 86400 s, so a daylight-saving change does not shift the range.
      const start = new Date(from.at * 1000);
      const end = Math.floor(new Date(start.getFullYear(), start.getMonth(), start.getDate() + days).getTime() / 1000);
      return grant({ kind: 'calendar', op: 'events', from: from.at, to: end });
    }
    case 'calendar_add': {
      if (!okText(args.title, 200) || !args.title.trim()) return bad();
      for (const key of ['location', 'notes']) if (args[key] !== undefined && !okText(args[key], key === 'notes' ? 2000 : 200)) return bad();
      if (args.calendar !== undefined && !okName(args.calendar)) return bad();
      const start = parseLocal(args.start);
      const end = args.end === undefined ? null : parseLocal(args.end);
      if (!start || (args.end !== undefined && (!end || end.dateOnly !== start.dateOnly))) return bad();
      const endAt = end ? end.at : start.at + (start.dateOnly ? 0 : 3600);
      if (endAt < start.at || (!start.dateOnly && endAt === start.at) || endAt - start.at > 31 * DAY) return bad();
      return grant({ kind: 'calendar', op: 'addEvent', title: args.title, start: start.at, end: endAt, allDay: start.dateOnly,
        location: args.location, notes: args.notes, calendar: args.calendar });
    }
    case 'reminders_list':
      if ((args.list !== undefined && !okName(args.list)) || (args.includeCompleted !== undefined && typeof args.includeCompleted !== 'boolean')) return bad();
      return grant({ kind: 'reminders', op: 'reminders', list: args.list, includeCompleted: args.includeCompleted === true });
    case 'reminders_add': {
      if (!okText(args.title, 200) || !args.title.trim()) return bad();
      if (args.notes !== undefined && !okText(args.notes, 2000)) return bad();
      if (args.list !== undefined && !okName(args.list)) return bad();
      const due = args.due === undefined ? null : parseLocal(args.due);
      if (args.due !== undefined && !due) return bad();
      return grant({ kind: 'reminders', op: 'addReminder', title: args.title, notes: args.notes, list: args.list,
        ...(due ? { due: due.at, dueDateOnly: due.dateOnly } : {}) });
    }
    default: return bad();
  }
}

// EventKit through JXA. `$()` is nil (JavaScript null would become NSNull).
// Authorization: 0 not determined, 1 restricted, 2 denied, 3 full access, 4 write only.
const EVENTKIT = String.raw`
ObjC.import('EventKit');
function wait(check, seconds) {
  const until = Date.now() + seconds * 1000;
  while (!check() && Date.now() < until) $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
  return check();
}
function str(value) {
  if (!value || (value.isNil && value.isNil())) return '';
  const plain = ObjC.unwrap(value);
  return typeof plain === 'string' ? plain : '';
}
function run(argv) {
  const req = JSON.parse(argv[0]);
  const fail = (code, detail) => JSON.stringify({ ok: false, code: code, detail: detail || '' });
  const type = req.kind === 'calendar' ? 0 : 1;
  const status = () => Number($.EKEventStore.authorizationStatusForEntityType(type));
  if (status() === 0 && req.request === true) {
    let done = false;
    const finish = () => { done = true; };
    const asking = $.EKEventStore.alloc.init;
    if (type === 0) asking.requestFullAccessToEventsWithCompletion(finish);
    else asking.requestFullAccessToRemindersWithCompletion(finish);
    wait(() => done, 120);
  }
  const granted = status();
  if (granted !== 3 && req.unauthorizedProbe !== true) {
    return fail(granted === 0 ? 'permission_required' : granted === 4 ? 'write_only' : granted === 1 ? 'restricted' : 'permission_denied');
  }
  const store = $.EKEventStore.alloc.init;
  const all = store.calendarsForEntityType(type);
  const names = [];
  let named = null;
  for (let i = 0; i < Number(all.count); i++) {
    const item = all.objectAtIndex(i);
    names.push(str(item.title));
    if (req.calendar !== undefined && str(item.title) === req.calendar) named = named ? 'ambiguous' : item;
    if (req.list !== undefined && str(item.title) === req.list) named = named ? 'ambiguous' : item;
  }
  const wanted = req.calendar !== undefined || req.list !== undefined;
  if (wanted && (!named || named === 'ambiguous')) return fail('calendar_not_found', names.slice(0, 30).join(' / '));
  const at = (seconds) => $.NSDate.dateWithTimeIntervalSince1970(seconds);
  const saved = (ok, error, item, id) => ok ? JSON.stringify({ ok: true, id: id, calendar: str(item.calendar.title) })
    : fail('save_failed', error[0] && !error[0].isNil() ? str(error[0].localizedDescription) : '');

  if (req.op === 'events') {
    const found = store.eventsMatchingPredicate(store.predicateForEventsWithStartDateEndDateCalendars(at(req.from), at(req.to), $()));
    const count = found && !found.isNil() ? Number(found.count) : 0;
    const items = [];
    for (let i = 0; i < Math.min(count, ${MAX_ITEMS}); i++) {
      const e = found.objectAtIndex(i);
      items.push({ title: str(e.title), start: Number(e.startDate.timeIntervalSince1970), end: Number(e.endDate.timeIntervalSince1970),
        allDay: e.allDay === true, location: str(e.location), notes: str(e.notes), calendar: str(e.calendar.title) });
    }
    return JSON.stringify({ ok: true, items: items, truncated: count > items.length });
  }
  if (req.op === 'addEvent') {
    const target = named || store.defaultCalendarForNewEvents;
    if (!target || target.isNil()) return fail('no_default');
    if (!target.allowsContentModifications) return fail('read_only_calendar');
    const e = $.EKEvent.eventWithEventStore(store);
    e.setTitle($(req.title));
    e.setStartDate(at(req.start));
    e.setEndDate(at(req.end));
    e.setAllDay(req.allDay === true);
    if (req.location) e.setLocation($(req.location));
    if (req.notes) e.setNotes($(req.notes));
    e.setCalendar(target);
    const error = Ref();
    return saved(store.saveEventSpanCommitError(e, 0, true, error), error, e, str(e.eventIdentifier));
  }
  const calendar = $.NSCalendar.currentCalendar;
  if (req.op === 'reminders') {
    const scope = named ? $.NSArray.arrayWithObject(named) : $();
    const predicate = req.includeCompleted ? store.predicateForRemindersInCalendars(scope)
      : store.predicateForIncompleteRemindersWithDueDateStartingEndingCalendars($(), $(), scope);
    let done = false;
    const items = [];
    let count = 0;
    store.fetchRemindersMatchingPredicateCompletion(predicate, (found) => {
      count = found && !found.isNil() ? Number(found.count) : 0;
      for (let i = 0; i < Math.min(count, ${MAX_ITEMS}); i++) {
        const r = found.objectAtIndex(i);
        const parts = r.dueDateComponents;
        let due = null;
        let dateOnly = false;
        if (parts && !parts.isNil()) {
          const when = calendar.dateFromComponents(parts);
          if (when && !when.isNil()) due = Number(when.timeIntervalSince1970);
          dateOnly = Number(parts.hour) > 1e15;
        }
        items.push({ title: str(r.title), due: due, dateOnly: dateOnly, completed: r.completed === true,
          notes: str(r.notes), list: str(r.calendar.title), priority: Number(r.priority) || 0 });
      }
      done = true;
    });
    if (!wait(() => done, 30)) return fail('system_unavailable', 'timeout');
    return JSON.stringify({ ok: true, items: items, truncated: count > items.length });
  }
  if (req.op === 'addReminder') {
    const target = named || store.defaultCalendarForNewReminders;
    if (!target || target.isNil()) return fail('no_default');
    if (!target.allowsContentModifications) return fail('read_only_calendar');
    const r = $.EKReminder.reminderWithEventStore(store);
    r.setTitle($(req.title));
    r.setCalendar(target);
    if (req.notes) r.setNotes($(req.notes));
    if (typeof req.due === 'number') {
      const units = $.NSCalendarUnitYear | $.NSCalendarUnitMonth | $.NSCalendarUnitDay |
        (req.dueDateOnly ? 0 : ($.NSCalendarUnitHour | $.NSCalendarUnitMinute));
      r.setDueDateComponents(calendar.componentsFromDate(units, at(req.due)));
    }
    const error = Ref();
    return saved(store.saveReminderCommitError(r, true, error), error, r, str(r.calendarItemIdentifier));
  }
  return fail('invalid_arguments');
}`;

function runEventKit(request, { signal } = {}) {
  return new Promise((resolve) => {
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', EVENTKIT, '--', JSON.stringify(request)],
      { timeout: 150000, maxBuffer: 4 * 1024 * 1024, signal }, (err, stdout) => {
        if (err) { resolve({ ok: false, code: 'system_unavailable' }); return; }
        try { resolve(JSON.parse(stdout)); } catch (_) { resolve({ ok: false, code: 'system_unavailable' }); }
      });
  });
}

const matches = (query, ...fields) => !query || fields.some((field) => field.toLowerCase().includes(query.toLowerCase()));

/** Shape EventKit output for the model: local times, bounded text, query filter. */
function present(name, request, result, query) {
  if (name === 'calendar_events') {
    const events = result.items.filter((e) => matches(query, e.title, e.location, e.notes))
      .sort((a, b) => a.start - b.start)
      .map((e) => ({ title: clean(e.title, 200), start: formatLocal(e.start, e.allDay),
        end: formatLocal(e.allDay ? e.end - 1 : e.end, e.allDay), allDay: e.allDay,
        ...(e.location ? { location: clean(e.location, 200) } : {}), calendar: clean(e.calendar, 100),
        ...(e.notes ? { notes: clean(e.notes, 300) } : {}) }));
    return { range: `${formatLocal(request.from, true)} – ${formatLocal(request.to - 1, true)}`, count: events.length, truncated: result.truncated, events };
  }
  if (name === 'reminders_list') {
    const reminders = result.items.filter((r) => matches(query, r.title, r.notes, r.list))
      .sort((a, b) => (a.due ?? Infinity) - (b.due ?? Infinity))
      .map((r) => ({ title: clean(r.title, 200), ...(r.due !== null ? { due: formatLocal(r.due, r.dateOnly) } : {}),
        list: clean(r.list, 100), ...(r.completed ? { completed: true } : {}), ...(r.priority ? { priority: r.priority } : {}),
        ...(r.notes ? { notes: clean(r.notes, 300) } : {}) }));
    return { count: reminders.length, truncated: result.truncated, reminders };
  }
  return { saved: true, in: clean(result.calendar, 100),
    ...(request.op === 'addEvent' ? { start: formatLocal(request.start, request.allDay) } : request.due ? { due: formatLocal(request.due, request.dueDateOnly) } : {}) };
}

class CoBotSystem {
  constructor({ run = runEventKit, runCommunications, platform = process.platform } = {}) {
    this.run = run;
    this.runCommunications = runCommunications;
    this.platform = platform;
  }

  plan(name, args) { return planSystem(name, args); }

  /** Run a call the CoBot grant allowed. The first use may show macOS's own prompt. */
  async execute(name, args, { signal, state = { mailIds: new Map() } } = {}) {
    if (this.platform !== 'darwin') return failure('system_unsupported');
    const planned = planSystem(name, args);
    if (!planned.ok) return planned;
    if (COMM_TOOL_NAMES.has(name)) return executeCommunication(planned, { state, signal, run: this.runCommunications });
    const result = await this.run({ ...planned.request, request: true }, { signal });
    if (signal?.aborted) return failure('system_unavailable');
    if (result?.ok !== true) return failure(Object.hasOwn(ERRORS, result?.code) ? result.code : 'system_unavailable', result?.detail);
    if (['events', 'reminders'].includes(planned.request.op) && !Array.isArray(result.items)) return failure('system_unavailable');
    return JSON.stringify(present(name, planned.request, result, args.query));
  }
}

module.exports = { SYSTEM_TOOLS, SYSTEM_TOOL_NAMES, planSystem, parseLocal, formatLocal, runEventKit, CoBotSystem, EVENTKIT };
