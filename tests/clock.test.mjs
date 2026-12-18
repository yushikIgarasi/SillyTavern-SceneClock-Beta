import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

let context;
const injections = [];
globalThis.SillyTavern = { getContext: () => context };
globalThis.jQuery = () => {}; // Do not initialize UI in this logic-only harness.
const source = await readFile(new URL('../index.js', import.meta.url), 'utf8');
const internal = await import('data:text/javascript;base64,' + Buffer.from(source + '\nexport {buildPromptText, cleanText, cleanMessage, getSettings, getChatState, collectMessages, lastPause, formatElapsed, sendDateOf, stampOf, onGenerationAfterCommands, bodyHtml, stampMessage, updatePrompt};').toString('base64'));

const stamp = (date) => Date.parse(date);
function setup() {
    context = {
        extensionSettings: { scene_clock: { enabled: false, timezone: 'Europe/Moscow' } },
        chatMetadata: {},
        chat: [],
        saveSettingsDebounced() {},
        saveMetadataDebounced() {},
        setExtensionPrompt: (...args) => injections.push(args),
    };
    injections.length = 0;
    const state = internal.getChatState();
    state.useReal = false;
    state.base = stamp('2026-12-19T00:18:00Z');
    state.start = Date.now();
    return state;
}
function message(text, is_user, at, key = 'scene_clock_beta') {
    return { mes: text, is_user, extra: { [key]: { t: stamp(at) } } };
}

test('midnight and 8 h 18 min gap with legacy timestamp', () => {
    setup();
    context.chat = [
        message('A meeting at 18:00.', false, '2026-12-18T16:00:00Z', 'scene_clock'),
        message('Hey!', true, '2026-12-19T00:18:00Z'),
    ];
    const prompt = internal.buildPromptText();
    assert.match(prompt, /Saturday, December 19, 2026, 00:18/);
    assert.match(prompt, /part_of_day: night/);
    assert.match(prompt, /time_passed_since_previous_message: 8 h 18 min/);
    assert.match(prompt, /8 h 18 min ago/);
    assert.match(prompt, /<time_check>/);
    assert.match(prompt, /Time alone does not determine/);
    assert.doesNotMatch(prompt, /hunger|tiredness|breakfast|sleep|food gone cold/i);
});
test('two-minute gap does not disappear', () => {
    const state = setup();
    state.base = stamp('2026-12-19T09:02:00Z');
    context.chat = [
        message('I am going to class.', false, '2026-12-19T09:00:00Z'),
        message('Wait!', true, '2026-12-19T09:02:00Z'),
    ];
    assert.match(internal.buildPromptText(), /time_passed_since_previous_message: 2 min/);
});
test('modes and quiet/impersonate generation', () => {
    setup();
    const settings = internal.getSettings();
    for (const logic of ['off', 'normal']) {
        settings.logic = logic;
        assert.doesNotMatch(internal.buildPromptText(), /<time_check>/);
    }
    settings.logic = 'check';
    assert.doesNotMatch(internal.buildPromptText('continue'), /<time_check>/);
    assert.doesNotMatch(internal.buildPromptText('impersonate'), /<time_check>/);
    internal.onGenerationAfterCommands('normal');
    assert.equal(injections.length, 1);
    assert.equal(injections[0][0], 'scene_clock_beta');
    assert.match(injections[0][1], /<time_check>/);
    internal.onGenerationAfterCommands('quiet');
    assert.equal(injections.at(-1)[1], '');
    internal.onGenerationAfterCommands('impersonate');
    assert.equal(injections.at(-1)[1], '');
    settings.enabled = false;
    internal.onGenerationAfterCommands('normal');
    assert.equal(injections.at(-1)[1], '');
});
test('time check and stray clock lines are stripped; prose preserved', () => {
    setup();
    const result = internal.cleanText('<time_check>00:18; 8 h 18 min; meeting plausibly past</time_check>\n\nHow did it go?');
    assert.equal(result.clean, 'How did it go?');
    assert.equal(result.check, '00:18; 8 h 18 min; meeting plausibly past');
    assert.equal(internal.cleanText('time_since_latest_message: less than a minute\n- Dec 18, 16:00 character (8 h 18 min ago): "A meeting"\nHello!').clean, 'Hello!');
    assert.equal(internal.cleanText('Hello! Do you want to get coffee?').clean, 'Hello! Do you want to get coffee?');
});
test('historical send_date and timezone align', () => {
    setup().useReal = true;
    const old = { send_date: '2026-12-18T13:00:00Z' };
    assert.equal(internal.sendDateOf(old), stamp('2026-12-18T16:00:00Z'));
});
test('legacy settings and metadata are not overwritten', () => {
    setup();
    const legacy = { useReal: true, base: 123, start: 456, location: 'old place' };
    context.chatMetadata = { scene_clock: legacy };
    const newState = internal.getChatState();
    assert.notEqual(newState, legacy);
    newState.location = 'new place';
    assert.equal(legacy.location, 'old place');
    assert.equal(context.extensionSettings.scene_clock.enabled, false);
    assert.equal(internal.getSettings().logic, 'check');
});
test('check is per-message, not retained in displayed reply', () => {
    setup();
    const m = { is_user: false, mes: '<time_check>00:18</time_check>\nGood evening.' };
    assert.equal(internal.cleanMessage(m, true), true);
    assert.equal(m.mes, 'Good evening.');
    assert.equal(m.extra.scene_clock_beta.check, '00:18');
    context.chat.push(m);
    internal.stampMessage(0);
    assert.ok(Number.isFinite(m.extra.scene_clock_beta.t));
    assert.equal(m.extra.scene_clock_beta.check, '00:18');
});
test('no send-area clock trigger; panel retains clock and control', () => {
    const body = internal.bodyHtml();
    assert.match(body, /scb_panel_check/);
    assert.match(body, /Show the clock over the chat/);
    assert.doesNotMatch(source, /scb_trigger|sc_trigger|leftSendForm|send_form/);
});
