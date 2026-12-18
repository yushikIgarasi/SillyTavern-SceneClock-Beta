// Scene Clock Beta — experimental SillyTavern extension
// Gives the character the current date and time and the timing of recent messages,
// and makes it check events against that clock before replying. The block goes in through
// SillyTavern's own extension prompt. Anything of it the model writes into a reply is
// removed from the message. No extra requests to the model.

const MODULE = 'scene_clock_beta';     // key in extensionSettings
const META_KEY = 'scene_clock_beta';   // key in chat metadata (per-chat state)
const STAMP_KEY = 'scene_clock_beta';  // key in message.extra (time and time check of a message)
const PROMPT_KEY = 'scene_clock_beta'; // key of the main extension prompt
const LEGACY_KEY = 'scene_clock'; // read-only fallback for previous timestamps and initial state
const MAX_RECENT = 5;             // how many recent locations to remember
const EXCERPT_LENGTH = 90;        // characters of each message quoted in the timeline
const MINUTE = 60_000;
const HOUR = 3_600_000;

// The block for the bot is always in English. The language setting of SillyTavern
// changes the interface only.
const PROMPT_LOCALE = 'en-US';

// SillyTavern's extension_prompt_types and extension_prompt_roles.
const IN_CHAT = 1;
const ROLES = { system: 0, user: 1, assistant: 2 };

const DEFAULTS = Object.freeze({
    enabled: true,
    logic: 'check',      // off | normal | check: how firmly the bot must reason about time
    history: 6,          // how many recent messages are listed with their times
    showDate: true,      // weekday and date
    showPartOfDay: true, // morning / afternoon / evening / night
    showPause: true,     // how much story time passed since the previous message
    quotes: true,        // short quotes in the message list
    showHud: false,      // floating clock over the chat
    role: 'system',      // system | user | assistant
    depth: 0,            // 0 = after the last message, 1 = before it, ...
    timezone: '',        // '' = this computer's time zone (used in real-time mode only)
    recentLocations: [],
});

// Time constrains chronology, not the character's goals, dialogue, or actions.
// Keep the rules compact so the clock does not compete with the character card.
const LOGIC_RULES = [
    'These timestamps are factual background for continuity. Keep the current date, time of day and elapsed time consistent with the conversation.',
    'Use elapsed time to distinguish ongoing, past and planned events. A past event may no longer be current, but an earlier plan does not establish that the user carried it out. Trust the latest account from the user of what is happening; ask about an earlier event only if its outcome matters. The character may naturally develop their own off-screen activities consistent with the established story and elapsed time.',
    'Treat the latest message and established character as the primary basis for the response. Time alone does not determine the subject, mood, needs, obligations, or whether the conversation should continue. Let temporal awareness stay implicit unless it is relevant; avoid repetitive time-based suggestions or questions.',
];
const QUIET_RULE = 'Use the clock as background knowledge. Respond naturally to the conversation; do not insert an unrelated schedule or obligation just because of the time. Mention elapsed time or the time of day only when genuinely relevant.';
const PRIVATE_RULE = 'This block is private reference context. Never reproduce it in the conversation.';
const CHECK_RULE = 'Before the actual message, output one short <time_check>now; gap before the latest user messages (if known); relevant event status, if any (ongoing, plausibly past, or uncertain)</time_check> line. Record only temporal facts or qualified event status, not a goal, instruction, routine, or decision about what the character should do. If no earlier event matters, just record the time and elapsed interval. The extension removes this line from the visible message. Then answer the user naturally in character; do not mention the check.';

const ctx = () => SillyTavern.getContext();

// ───────────────────────── i18n ─────────────────────────
// locales/_manifest.json maps a language name to its file and date locale.
// A translation file maps English UI strings to translated ones.
// Missing translation -> the English string is shown.

let manifest = {};
let table = {};
let activeLocale = 'en-US';

async function fetchJson(relativePath) {
    try {
        const response = await fetch(new URL(relativePath, import.meta.url));
        return response.ok ? await response.json() : null;
    } catch {
        return null;
    }
}

const t = (key) => table[key] ?? key;

function resolveLanguage() {
    let guess = '';
    try { guess = String(ctx().getCurrentLocale?.() || ''); } catch { /* ignore */ }
    guess = (guess || globalThis.document?.documentElement?.lang || globalThis.navigator?.language || 'en').toLowerCase();
    for (const [name, info] of Object.entries(manifest)) {
        if (info.locale && guess.startsWith(info.locale.slice(0, 2).toLowerCase())) return name;
    }
    return 'English';
}

async function initI18n() {
    manifest = (await fetchJson('locales/_manifest.json')) || { English: { file: null, locale: 'en-US' } };
    const info = manifest[resolveLanguage()] || {};
    activeLocale = info.locale || 'en-US';
    table = info.file ? ((await fetchJson('locales/' + info.file)) || {}) : {};
}

// ───────────────────────── settings & per-chat state ─────────────────────────

function getSettings() {
    const store = ctx().extensionSettings;
    if (!store[MODULE]) store[MODULE] = { timezone: typeof store[LEGACY_KEY]?.timezone === 'string' ? store[LEGACY_KEY].timezone : '' };
    const settings = store[MODULE];
    // Older versions had an editable template and a language for the block.
    if ('template' in settings || 'language' in settings) {
        delete settings.template;
        delete settings.language;
        settings.depth = DEFAULTS.depth;
    }
    for (const [key, value] of Object.entries(DEFAULTS)) {
        if (!(key in settings)) settings[key] = Array.isArray(value) ? [...value] : value;
    }
    return settings;
}

const saveSettings = () => ctx().saveSettingsDebounced();

// Per-chat state:
//   useReal  - true: bot gets the computer's time; false: bot gets "your time"
//   base     - "your time" (ms, wall-clock-as-UTC) at the moment `start`; frozen while useReal
//   start    - Date.now() when `base` was set / resumed
//   location - free text
let detachedState = null; // used when no chat is open yet (not saved)

function newState() {
    return { useReal: true, base: realNow(), start: Date.now(), location: '' };
}

function getChatState() {
    const metadata = ctx().chatMetadata;
    let state;
    if (metadata) {
        state = metadata[META_KEY];
        if (!state || typeof state !== 'object') {
            const previous = metadata[LEGACY_KEY];
            const validPrevious = previous && typeof previous.useReal === 'boolean' && Number.isFinite(previous.base) && Number.isFinite(previous.start);
            state = metadata[META_KEY] = validPrevious
                ? { useReal: previous.useReal, base: previous.base, start: previous.start, location: typeof previous.location === 'string' ? previous.location : '' }
                : newState();
            saveChat();
        }
    } else {
        state = detachedState ??= newState();
    }
    if (!Number.isFinite(state.base) || !Number.isFinite(state.start)) Object.assign(state, newState());
    return state;
}

function saveChat() {
    try {
        const c = ctx();
        (c.saveMetadataDebounced || c.saveMetadata)?.call(c);
    } catch (e) {
        console.warn('[Scene Clock Beta] could not save chat metadata', e);
    }
}

// ───────────────────────── time ─────────────────────────
// "Wall-clock" time is stored as a UTC timestamp (so it has no time zone and no DST jumps).
// Date and time are one value: midnight rolls the date over by itself.

const formatterCache = new Map();

function toWallClock(date) {
    let timeZone = getSettings().timezone || undefined;
    const key = timeZone || '';
    let formatter = formatterCache.get(key);
    if (!formatter) {
        const options = { hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' };
        try {
            formatter = new Intl.DateTimeFormat('en-CA', { ...options, timeZone });
        } catch {
            formatter = new Intl.DateTimeFormat('en-CA', options); // invalid zone -> computer's zone
        }
        formatterCache.set(key, formatter);
    }
    const p = {};
    for (const part of formatter.formatToParts(date)) p[part.type] = part.value;
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
}

const realNow = () => toWallClock(new Date());

const manualValue = (state) => (state.useReal ? state.base : state.base + (Date.now() - state.start));
const worldNow = (state) => (state.useReal ? realNow() : manualValue(state));

function describe(ms, locale = PROMPT_LOCALE) {
    const date = new Date(ms);
    return {
        weekday: new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' }).format(date),
        date: new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(date),
        time: date.toISOString().slice(11, 16),
    };
}

function partOfDay(ms) {
    const hour = new Date(ms).getUTCHours();
    if (hour < 5) return 'night';
    if (hour < 12) return 'morning';
    if (hour < 17) return 'afternoon';
    if (hour < 23) return 'evening';
    return 'night';
}

// ── message timestamps ──
// Every message gets the clock's time when it is sent (yours) or received (the bot's).
// It is stored in message.extra, never in the message text.

function stampMessage(messageId) {
    try {
        if (!getSettings().enabled) return;
        const message = ctx().chat?.[messageId];
        if (!message || message.is_system) return;
        message.extra = message.extra || {};
        message.extra[STAMP_KEY] = { ...message.extra[STAMP_KEY], t: worldNow(getChatState()) };
    } catch (e) {
        console.warn('[Scene Clock Beta] could not stamp the message', e);
    }
}

const isBotMessage = (message) => !message.is_user && !message.is_system;

// Messages written before the extension was installed still have SillyTavern's send_date.
// It is a real date, so it only makes sense while the clock shows real time.
function sendDateOf(message) {
    if (!getChatState().useReal) return null;
    const raw = message?.send_date;
    if (raw === null || raw === undefined || raw === '') return null;
    const parsed = new Date(typeof raw === 'number' ? raw : String(raw).replace(/(\d)(am|pm)$/i, '$1 $2'));
    if (!Number.isFinite(parsed.getTime())) return null;
    return toWallClock(parsed);
}

const stampOf = (message) => {
    const value = message?.extra?.[STAMP_KEY]?.t;
    const legacy = message?.extra?.[LEGACY_KEY]?.t;
    return Number.isFinite(value) ? value : Number.isFinite(legacy) ? legacy : sendDateOf(message);
};

// Which messages count for this generation, oldest first, with their times.
function collectMessages(type) {
    const chat = ctx().chat || [];
    let end = chat.length;
    // When regenerating / swiping, the bot's last reply is being replaced, so it doesn't count.
    if ((type === 'regenerate' || type === 'swipe') && end > 0 && isBotMessage(chat[end - 1])) end--;
    return chat.slice(0, end)
        .filter((message) => !message.is_system)
        .map((message) => ({ message, stamp: stampOf(message) }))
        .filter((entry) => entry.stamp !== null);
}

function shortStamp(ms, nowMs) {
    const date = new Date(ms);
    const options = { day: 'numeric', month: 'short', timeZone: 'UTC' };
    if (date.getUTCFullYear() !== new Date(nowMs).getUTCFullYear()) options.year = 'numeric';
    return `${new Intl.DateTimeFormat(PROMPT_LOCALE, options).format(date)}, ${date.toISOString().slice(11, 16)}`;
}

// Used both in the block for the bot and in the panel, so the unit words are passed in.
function formatElapsed(ms, words) {
    if (ms < 0) return ''; // time was moved backwards: say nothing
    const total = Math.floor(ms / MINUTE);
    if (total < 1) return words.none;
    const days = Math.floor(total / 1440);
    const hours = Math.floor((total % 1440) / 60);
    const minutes = total % 60;
    const parts = [];
    if (days) parts.push(words.d.replace('{n}', days));
    if (hours) parts.push(words.h.replace('{n}', hours));
    if (minutes) parts.push(words.m.replace('{n}', minutes));
    return parts.join(' ');
}

const PROMPT_UNITS = { none: 'less than a minute', d: '{n} d', h: '{n} h', m: '{n} min' };
const panelUnits = () => ({ none: t('less than a minute'), d: t('{n} d'), h: t('{n} h'), m: t('{n} min') });

// A quote must not break out of the block or be read as a macro.
function excerpt(text) {
    const clean = String(text || '').replace(/\{\{|\}\}|[<>]/g, '').replace(/\s+/g, ' ').trim();
    return clean.length > EXCERPT_LENGTH ? `${clean.slice(0, EXCERPT_LENGTH).trimEnd()}…` : clean;
}

// The pause the character has to react to: from the last message before the user's
// newest run of messages to the first message of that run.
function lastPause(entries) {
    let i = entries.length - 1;
    if (i < 0 || !entries[i].message.is_user) return null;
    while (i > 0 && entries[i - 1].message.is_user) i--;
    return i > 0 ? entries[i].stamp - entries[i - 1].stamp : null;
}

// A continued reply already has its check, and an impersonated message is the user's own text.
const asksForCheck = (type) => getSettings().logic === 'check' && type !== 'continue' && type !== 'impersonate';

function buildPromptText(type = 'normal') {
    try {
        const settings = getSettings();
        const state = getChatState();
        const nowMs = worldNow(state);
        const { weekday, date, time } = describe(nowMs);
        const entries = collectMessages(type);
        const lines = ['<scene_clock>'];

        lines.push(`now: ${settings.showDate ? `${weekday}, ${date}, ` : ''}${time}`);
        if (settings.showPartOfDay) lines.push(`part_of_day: ${partOfDay(nowMs)}`);
        const location = (state.location || '').trim();
        if (location) lines.push(`location: ${location.replace(/[<>]/g, '').replace(/\s+/g, ' ')}`);

        const pause = lastPause(entries);
        if (settings.showPause && pause !== null && pause >= 0) lines.push(`time_passed_since_previous_message: ${formatElapsed(pause, PROMPT_UNITS)} (gap before the latest run of user messages)`);

        const latest = entries.at(-1);
        if (settings.showPause && latest && nowMs >= latest.stamp) {
            lines.push(`time_since_latest_message: ${formatElapsed(nowMs - latest.stamp, PROMPT_UNITS)}`);
        }

        const recent = settings.history > 0 ? entries.slice(-settings.history) : [];
        if (recent.length) {
            lines.push('recent_messages:');
            for (const { message, stamp } of recent) {
                const who = message.is_user ? 'user' : 'character';
                const quote = settings.quotes ? excerpt(message.mes) : '';
                const age = settings.showPause && nowMs >= stamp ? ` (${formatElapsed(nowMs - stamp, PROMPT_UNITS)} ago)` : '';
                lines.push(`- ${shortStamp(stamp, nowMs)} ${who}${age}${quote ? `: "${quote}"` : ''}`);
            }
        }

        lines.push('');
        if (settings.logic !== 'off') lines.push(...LOGIC_RULES);
        lines.push(QUIET_RULE);
        lines.push(PRIVATE_RULE);
        if (asksForCheck(type)) lines.push(CHECK_RULE);
        lines.push('</scene_clock>');
        return lines.join('\n');
    } catch (e) {
        console.warn('[Scene Clock Beta] could not build the block', e);
        return '';
    }
}

// ───────────────────────── prompt injection ─────────────────────────
// Same mechanism as tracker extensions: the block is registered as an extension prompt
// and SillyTavern places it in the chat by itself when it assembles the prompt.

let scriptModule = null;

async function loadSetExtensionPrompt() {
    if (ctx().setExtensionPrompt) return;
    try {
        scriptModule = await import('../../../../script.js');
    } catch (e) {
        console.error('[Scene Clock Beta] setExtensionPrompt is not available', e);
    }
}

function setPrompts(text) {
    const settings = getSettings();
    const setExtensionPrompt = ctx().setExtensionPrompt || scriptModule?.setExtensionPrompt;
    const role = ROLES[settings.role] ?? ROLES.system;
    setExtensionPrompt?.(PROMPT_KEY, text, IN_CHAT, settings.depth, false, role);
}

let generationType = 'normal';

function updatePrompt() {
    try {
        if (!getSettings().enabled || (generationType === 'quiet' || generationType === 'impersonate')) {
            setPrompts('');
            return;
        }
        setPrompts(buildPromptText(generationType));
    } catch (e) {
        console.error('[Scene Clock Beta] could not update the prompt', e);
    }
}

function onGenerationAfterCommands(type, _options, dryRun) {
    if (!dryRun) generationType = type || 'normal';
    updatePrompt();
}

// The user's message enters the chat after GENERATION_AFTER_COMMANDS, so the block
// is rebuilt here to include it.
function onMessageSent(messageId) {
    stampMessage(messageId);
    updatePrompt();
    refreshUI();
}

// ───────────────────────── keeping replies clean ─────────────────────────
// The finished reply must not contain the time check or any part of the block.
// The text itself is changed, so nothing returns to the prompt with the chat history.

const CHECK_PATTERN = /<time_check>([\s\S]*?)<\/time_check>/gi;
const UNCLOSED_CHECK_PATTERN = /<time_check>[^\n]*\n*/gi;
const BLOCK_PATTERN = /<scene_clock>[\s\S]*?(<\/scene_clock>|$)/gi;
const STRAY_TAG_PATTERN = /<\/?(scene_clock|time_check)>/gi;

// Lines of the block (this version and older ones) that were copied without its tags.
const STRAY_LINE_PATTERNS = [
    /^now: .*\d{2}:\d{2}\s*$/,
    /^part_of_day: (night|morning|afternoon|evening)\s*$/,
    /^pause_before_latest_user_message: .*$/,
    /^time_passed_since_previous_message: .*$/,
    /^time_since_latest_message: .*$/,
    /^recent_messages:\s*$/,
    /^- [A-Z][a-z]{2} \d{1,2},(?: \d{4},)? \d{2}:\d{2} (user|character)(?: \([^)]* ago\))?(: ".*")?\s*$/,
    /^date: .*\d{4}\s*$/,
    /^time: \d{2}:\d{2}\s*$/,
    /^user_messages_since_your_last_reply: .*$/,
    /^your_previous_reply_at: .*$/,
    /^time_since_last_user_message: .*$/,
    /^This is reference data about the current moment in the story\..*$/,
    /^Это справочные данные о текущем моменте в истории\..*$/,
    /^This block is private\..*$/,
];

function cleanText(text) {
    let check = '';
    let clean = String(text ?? '').replace(CHECK_PATTERN, (_match, inner) => {
        check = inner.trim();
        return '';
    });
    clean = clean.replace(UNCLOSED_CHECK_PATTERN, '').replace(BLOCK_PATTERN, '').replace(STRAY_TAG_PATTERN, '');
    let previousRemoved = false;
    const lines = clean.split('\n').filter((line) => {
        // "location: ..." can be ordinary text, so it goes only right after another block line.
        const isRule = [...LOGIC_RULES, QUIET_RULE, PRIVATE_RULE, CHECK_RULE].includes(line.trim());
        const remove = isRule || STRAY_LINE_PATTERNS.some((pattern) => pattern.test(line)) || (previousRemoved && /^location: .*$/.test(line));
        previousRemoved = remove;
        return !remove;
    });
    return { clean: lines.join('\n').replace(/\n{3,}/g, '\n\n').trim(), check };
}

// Returns true if the message was changed.
function cleanMessage(message, keepCheck = false) {
    if (!message || message.is_user || message.is_system || typeof message.mes !== 'string') return false;
    const { clean, check } = cleanText(message.mes);
    const changed = clean !== message.mes.trim();
    if (changed) message.mes = clean;
    if (keepCheck && check) {
        message.extra = message.extra || {};
        message.extra[STAMP_KEY] = { ...message.extra[STAMP_KEY], check };
    }
    if (Array.isArray(message.swipes)) {
        message.swipes = message.swipes.map((swipe) => cleanText(swipe).clean);
    }
    return changed;
}

function redrawMessage(messageId) {
    try {
        const c = ctx();
        if (globalThis.document?.querySelector(`#chat .mes[mesid="${messageId}"]`)) {
            c.updateMessageBlock?.(messageId, c.chat[messageId]);
        }
    } catch (e) {
        console.warn('[Scene Clock Beta] could not redraw the message', e);
    }
}

function cleanAndRedraw(messageId) {
    try {
        const message = ctx().chat?.[Number(messageId)];
        const changed = cleanMessage(message, true);
        if (changed) redrawMessage(Number(messageId));
        return changed;
    } catch (e) {
        console.warn('[Scene Clock Beta] could not clean the message', e);
        return false;
    }
}

function onMessageReceived(messageId) {
    if (!getSettings().enabled || generationType === 'quiet' || generationType === 'impersonate') return;
    cleanAndRedraw(messageId);
    stampMessage(messageId);
    refreshUI();
}

function onCharacterMessageRendered(messageId) {
    if (!getSettings().enabled || generationType === 'quiet' || generationType === 'impersonate') return;
    if (cleanAndRedraw(messageId)) ctx().saveChat?.();
    refreshUI();
}

// Last line of defence: whatever path the reply took, it is clean when generation ends.
function onGenerationEnded() {
    if (!getSettings().enabled || generationType === 'quiet' || generationType === 'impersonate') return;
    const chat = ctx().chat || [];
    for (let i = chat.length - 1; i >= 0; i--) {
        if (chat[i].is_user) break;
        if (isBotMessage(chat[i])) {
            if (cleanAndRedraw(i)) ctx().saveChat?.();
            break;
        }
    }
    refreshUI();
}

// Old messages that already contain the block would teach the model to repeat it.
function cleanWholeChat() {
    const chat = ctx().chat || [];
    let count = 0;
    chat.forEach((message, i) => {
        if (cleanMessage(message)) {
            count++;
            redrawMessage(i);
        }
    });
    if (count) ctx().saveChat?.();
    globalThis.toastr?.info(t('Messages cleaned: {n}').replace('{n}', count), t('Scene Clock Beta'));
}

// ───────────────────────── macros ─────────────────────────
// Optional: {{clock_time}} {{clock_date}} {{clock_weekday}} {{clock_location}}
// can be used by hand in a character card or a prompt.

function registerMacros() {
    const c = ctx();
    const current = () => describe(worldNow(getChatState()));
    const definitions = {
        clock_time: ['Current time (HH:MM) from Scene Clock Beta', () => current().time],
        clock_date: ['Current date from Scene Clock Beta', () => current().date],
        clock_weekday: ['Current day of the week from Scene Clock Beta', () => current().weekday],
        clock_location: ['Current location from Scene Clock Beta', () => (getChatState().location || '').trim()],
    };

    for (const [name, [description, compute]] of Object.entries(definitions)) {
        const handler = () => {
            try { return getSettings().enabled ? compute() : ''; } catch { return ''; }
        };
        try {
            if (c.macros?.register) {
                c.macros.register(name, { category: c.macros.category?.STATE || 'state', description, handler });
            } else if (c.registerMacro) {
                c.registerMacro(name, handler, description); // older SillyTavern
            }
        } catch (e) {
            console.warn('[Scene Clock Beta] could not register macro', name, e);
        }
    }
}

// ───────────────────────── settings panel ─────────────────────────

function segmented(setting, options) {
    const buttons = options.map(([value, label]) => `<div class="menu_button" data-seg="${setting}" data-value="${value}">${t(label)}</div>`);
    return `<div class="scb-seg">${buttons.join('')}</div>`;
}

function toggle(setting, label) {
    return `<label class="checkbox_label"><input type="checkbox" data-toggle="${setting}"><span>${t(label)}</span></label>`;
}

function bodyHtml() {
    return `
    <label class="checkbox_label"><input type="checkbox" id="scb_enabled"><span>${t('Enable extension')}</span></label>

    <div class="scb-clock">
        <div class="scb-clock-time" data-clock="time"></div>
        <div class="scb-clock-date" data-clock="date"></div>
        <div class="scb-clock-pause" data-clock="pause"></div>
        <div class="scb-hud-check" id="scb_panel_check"></div>
    </div>

    <div class="scb-block">
        <div class="scb-title">${t('How the character treats time')}</div>
        ${segmented('logic', [['off', 'Only knows it'], ['normal', 'Takes it into account'], ['check', 'Checks before replying']])}
        <small class="scb-hint" id="scb_logic_hint"></small>
    </div>

    <div class="scb-block">
        <div class="scb-title">${t('Recent messages with their times')}</div>
        ${segmented('history', [[0, 'None'], [3, '3'], [6, '6'], [12, '12']])}
    </div>

    <div class="scb-block">
        <div class="scb-title">${t('Also tell the character')}</div>
        ${toggle('showDate', 'Date and day of the week')}
        ${toggle('showPartOfDay', 'Part of the day')}
        ${toggle('showPause', 'Time since the previous message')}
        ${toggle('quotes', 'Short quotes from the messages')}
    </div>

    <div class="scb-block">
        <label class="scb-field">${t('Location')}
            <input type="text" id="scb_loc" class="text_pole" list="scb_loc_list" placeholder="${t('e.g. Café, Saint Petersburg')}">
            <datalist id="scb_loc_list"></datalist>
        </label>
    </div>

    <div class="scb-block">
        <label class="checkbox_label"><input type="checkbox" id="scb_real"><span>${t('Use real time')}</span></label>
        <small class="scb-hint">${t('Uses your computer clock. Turn off to set your own time, which keeps ticking from the point you set.')}</small>
        <div id="scb_manual">
            <div class="scb-row">
                <label class="scb-field">${t('Date')}<input type="date" id="scb_date" class="text_pole"></label>
                <label class="scb-field">${t('Time')}<input type="time" id="scb_time" class="text_pole"></label>
            </div>
            <div class="scb-row">
                <div class="menu_button" id="scb_now">${t('Now')}</div>
                <div class="menu_button" data-delta="${15 * MINUTE}">${t('+15 min')}</div>
                <div class="menu_button" data-delta="${HOUR}">${t('+1 hour')}</div>
                <div class="menu_button" data-delta="${24 * HOUR}">${t('+1 day')}</div>
            </div>
        </div>
    </div>

    <div class="scb-block">
        ${toggle('showHud', 'Show the clock over the chat')}
        <div class="menu_button" id="scb_clean">${t('Remove traces of the block from this chat')}</div>
    </div>

    <details class="scb-advanced">
        <summary>${t('Advanced')}</summary>
        <label class="scb-field">${t('Message role')}
            <select id="scb_role" class="text_pole">
                <option value="system">${t('System')}</option>
                <option value="user">${t('User')}</option>
                <option value="assistant">${t('Assistant')}</option>
            </select>
        </label>
        <label class="scb-field">${t('Insert depth (0 = after the last message, 1 = before it)')}<input type="number" id="scb_depth" class="text_pole" min="0" max="50" step="1"></label>
        <label class="scb-field">${t('Time zone for real time (empty = this computer)')}<input type="text" id="scb_tz" class="text_pole" placeholder="Europe/Moscow"></label>
        <div class="scb-title">${t('What the bot receives (not shown in chat):')}</div>
        <pre id="scb_preview" class="scb-preview"></pre>
    </details>`;
}

function renderPanel() {
    const host = $('#extensions_settings2').length ? $('#extensions_settings2') : $('#extensions_settings');
    if (!host.length) return;
    $('#scene_clock_beta_settings').remove();
    host.append(`
    <div id="scene_clock_beta_settings" class="scene-clock-beta">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b id="scb_title"></b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content" id="scb_body"></div>
        </div>
    </div>`);
    renderBody();
}

function renderBody() {
    if (!$('#scb_body').length) return;
    const settings = getSettings();
    $('#scb_title').text(t('Scene Clock Beta'));
    $('#scb_body').html(bodyHtml());

    $('#scb_role').val(settings.role);
    $('#scb_depth').val(settings.depth);
    $('#scb_tz').val(settings.timezone);
    fillRecentLocations();
    bindEvents();
    refreshUI(true);
}

// ── clock over the chat ──

function renderHud() {
    $('#scb_hud').remove();
    $('body').append(`
    <div id="scb_hud" class="scene-clock-beta scb-hud">
        <div class="scb-clock-time" data-clock="time"></div>
        <div class="scb-clock-date" data-clock="date"></div>
        <div class="scb-clock-pause" data-clock="pause"></div>
        <div class="scb-hud-check" id="scb_hud_check"></div>
    </div>`);
}

function fillRecentLocations() {
    const list = $('#scb_loc_list').empty();
    for (const place of getSettings().recentLocations) list.append($('<option>').val(place));
}

function rememberLocation(place) {
    if (!place) return;
    const settings = getSettings();
    settings.recentLocations = [place, ...settings.recentLocations.filter((x) => x !== place)].slice(0, MAX_RECENT);
    saveSettings();
    fillRecentLocations();
}

function setUseReal(on) {
    const state = getChatState();
    if (on === state.useReal) return;
    if (on) {
        state.base = manualValue(state); // freeze "your time" where it is
        state.useReal = true;
    } else {
        state.useReal = false;           // resume from the frozen value
        state.start = Date.now();
    }
    saveChat();
    refreshUI(true);
}

function setManual(ms) {
    const state = getChatState();
    state.base = ms;
    state.start = Date.now();
    saveChat();
    refreshUI(true);
}

function applyManualFields() {
    const state = getChatState();
    if (state.useReal) return;
    const date = $('#scb_date').val();
    let time = $('#scb_time').val();
    if (!date || !time) return;
    if (time.length === 5) time += ':00';
    const ms = Date.parse(`${date}T${time}Z`);
    if (Number.isFinite(ms)) setManual(ms);
}

function bindEvents() {
    $('#scb_enabled').on('change', (e) => { getSettings().enabled = e.target.checked; saveSettings(); updatePrompt(); refreshUI(); });
    $('#scb_real').on('change', (e) => setUseReal(e.target.checked));
    $('#scb_date, #scb_time').on('change', applyManualFields);

    $('#scb_body [data-seg]').on('click', function () {
        const setting = this.dataset.seg;
        getSettings()[setting] = typeof DEFAULTS[setting] === 'number' ? Number(this.dataset.value) : this.dataset.value;
        saveSettings();
        refreshUI();
    });
    $('#scb_body [data-toggle]').on('change', function () {
        getSettings()[this.dataset.toggle] = this.checked;
        saveSettings();
        refreshUI();
    });
    $('#scb_clean').on('click', cleanWholeChat);

    $('#scb_now').on('click', () => { if (!getChatState().useReal) setManual(realNow()); });
    $('#scb_body [data-delta]').on('click', function () {
        const state = getChatState();
        if (!state.useReal) setManual(manualValue(state) + Number($(this).data('delta')));
    });

    $('#scb_loc')
        .on('input', (e) => { getChatState().location = e.target.value; saveChat(); refreshUI(); })
        .on('change', (e) => rememberLocation(e.target.value.trim()));

    $('#scb_role').on('change', (e) => { getSettings().role = e.target.value; saveSettings(); });
    $('#scb_depth').on('change', (e) => {
        const depth = Math.min(50, Math.max(0, Math.floor(Number(e.target.value) || 0)));
        getSettings().depth = depth;
        e.target.value = depth;
        saveSettings();
    });
    $('#scb_tz').on('change', (e) => {
        const zone = e.target.value.trim();
        if (zone) {
            try {
                new Intl.DateTimeFormat('en', { timeZone: zone });
            } catch {
                globalThis.toastr?.warning(t('Invalid time zone'), t('Scene Clock Beta'));
                e.target.value = getSettings().timezone;
                return;
            }
        }
        getSettings().timezone = zone;
        saveSettings();
        refreshUI();
    });
}

const LOGIC_HINTS = {
    off: 'The character receives time as background reference information.',
    normal: 'The character uses time to keep events consistent, without a separate check.',
    check: 'A short check records time, elapsed intervals and relevant event status without directing the character. It is removed from the visible message.',
};

function lastCheck() {
    const chat = ctx().chat || [];
    for (let i = chat.length - 1; i >= 0; i--) {
        if (isBotMessage(chat[i])) return chat[i].extra?.[STAMP_KEY]?.check || '';
    }
    return '';
}

function refreshUI(force = false) {
    const settings = getSettings();
    const state = getChatState();
    const nowMs = worldNow(state);
    const shown = describe(nowMs, activeLocale);
    const pause = lastPause(collectMessages('normal'));

    $('.scene-clock-beta [data-clock="time"]').text(shown.time);
    $('.scene-clock-beta [data-clock="date"]').text(`${shown.weekday}, ${shown.date} · ${t(partOfDay(nowMs))}`);
    $('.scene-clock-beta [data-clock="pause"]').text(pause !== null && pause >= 0 ? `${t('Pause before your last message:')} ${formatElapsed(pause, panelUnits())}` : '');
    $('#scb_hud').toggle(settings.enabled && settings.showHud);
    $('#scb_hud_check, #scb_panel_check').text(settings.enabled && settings.logic === 'check' ? lastCheck() : '');

    if (!$('#scb_body').length) return;
    $('#scb_enabled').prop('checked', settings.enabled);
    $('#scb_real').prop('checked', state.useReal);
    $('#scb_manual').toggle(!state.useReal);

    $('#scb_body [data-seg]').each(function () {
        $(this).toggleClass('scb-active', String(settings[this.dataset.seg]) === this.dataset.value);
    });
    $('#scb_body [data-toggle]').each(function () {
        $(this).prop('checked', Boolean(settings[this.dataset.toggle]));
    });
    $('#scb_logic_hint').text(t(LOGIC_HINTS[settings.logic] || ''));

    // Don't overwrite a field while the person is typing in it.
    if (force || !$('#scb_date, #scb_time').is(':focus')) {
        try {
            const iso = new Date(manualValue(state)).toISOString();
            $('#scb_date').val(iso.slice(0, 10));
            $('#scb_time').val(iso.slice(11, 16));
        } catch { /* date out of range: leave the fields alone */ }
    }
    if (force || !$('#scb_loc').is(':focus')) $('#scb_loc').val(state.location || '');

    $('#scb_preview').text(settings.enabled ? (buildPromptText() || '—') : t('Extension is off'));
}

// ───────────────────────── start ─────────────────────────

jQuery(async () => {
    try {
        getSettings();
        await initI18n();
        await loadSetExtensionPrompt();
        renderPanel();
        renderHud();
        registerMacros();
        refreshUI(true);

        const c = ctx();
        const events = c.eventTypes || c.event_types;
        if (c.eventSource && events) {
            c.eventSource.on(events.CHAT_CHANGED, () => { setPrompts(''); refreshUI(true); });
            c.eventSource.on(events.GENERATION_AFTER_COMMANDS, onGenerationAfterCommands);
            c.eventSource.on(events.GENERATION_ENDED, onGenerationEnded);
            c.eventSource.on(events.MESSAGE_SENT, onMessageSent);
            c.eventSource.on(events.MESSAGE_RECEIVED, onMessageReceived);
            c.eventSource.on(events.CHARACTER_MESSAGE_RENDERED, onCharacterMessageRendered);
        }
        // Keep the clock and the preview ticking while they are on screen.
        setInterval(() => {
            if ($('#scb_body').is(':visible') || $('#scb_hud').is(':visible')) refreshUI();
        }, 1000);
    } catch (e) {
        console.error('[Scene Clock Beta] failed to start', e);
    }
});
