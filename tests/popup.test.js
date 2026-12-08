import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';

import { createChromeMock, flush } from './helpers/chrome-mock.js';

// popup.js is an ES module that wires itself to the DOM on DOMContentLoaded.
// These tests give it a tiny fake DOM, capture that handler, and run it.

function createElement(id) {
    const listeners = {};
    const node = {
        id,
        tag: '',
        value: '',
        textContent: '',
        className: '',
        innerHTML: '',
        disabled: false,
        hidden: false,
        checked: false,
        style: {},
        dataset: {},
        attributes: {},
        children: [],
        setAttribute(name, value) {
            node.attributes[name] = value;
        },
        appendChild(child) {
            child.parentNode = node;
            node.children.push(child);
            return child;
        },
        replaceChildren(...nodes) {
            node.children.forEach((child) => (child.parentNode = null));
            nodes.forEach((child) => (child.parentNode = node));
            node.children = nodes;
        },
        remove() {
            if (node.parentNode) {
                node.parentNode.children = node.parentNode.children.filter((child) => child !== node);
                node.parentNode = null;
            }
        },
        addEventListener: (type, fn) => {
            (listeners[type] ||= []).push(fn);
        },
        _fire: (type, event = {}) => Promise.all((listeners[type] || []).map((fn) => fn(event)))
    };
    return node;
}

// All descendants of a node that satisfy a predicate
function findAll(node, predicate, found = []) {
    for (const child of node.children) {
        if (predicate(child)) found.push(child);
        findAll(child, predicate, found);
    }
    return found;
}

let instance = 0;

async function openPopup(chrome, { windowId = 1, groupRows = [], onMessage } = {}) {
    const elements = new Map();
    const getElement = (id) => {
        if (!elements.has(id)) elements.set(id, createElement(id));
        return elements.get(id);
    };
    const documentListeners = {};
    // Group rows are rendered through innerHTML in Chrome; the test supplies them as {input, button}
    const groupInputs = groupRows.map((row) => row.input);
    const groupButtons = groupRows.map((row) => row.button);

    globalThis.document = {
        addEventListener: (type, fn) => {
            (documentListeners[type] ||= []).push(fn);
        },
        getElementById: (id) => groupInputs.find((input) => input.id === id) || getElement(id),
        createElement: (tag) => Object.assign(createElement(), { tag }),
        querySelector: (selector) =>
            selector.endsWith('.group-save-btn')
                ? groupButtons.find((button) => selector.includes(`"${button.dataset.groupId}"`)) || null
                : null,
        querySelectorAll: (selector) =>
            selector === '.group-limit-input' ? groupInputs : selector === '.group-save-btn' ? groupButtons : [],
        body: {}
    };
    const sent = [];
    const pushListeners = [];
    let closed = 0;
    globalThis.window = {
        close() {
            closed++;
        }
    };
    chrome.windows = { ...chrome.windows, getCurrent: async () => ({ id: windowId }) };
    chrome.runtime.sendMessage = async (request) => {
        sent.push(request);
        return onMessage ? onMessage(request) : { success: false };
    };
    chrome.runtime.connect = () => ({ onMessage: { addListener: (fn) => pushListeners.push(fn) } });
    globalThis.chrome = chrome;

    await import(new URL(`../extension/popup.js?popup=${++instance}`, import.meta.url));
    for (const fn of documentListeners.DOMContentLoaded) await fn();
    await flush();

    return {
        getElement,
        documentListeners,
        sent,
        closeCalls: () => closed,
        push: (message) => pushListeners.forEach((fn) => fn(message))
    };
}

let harness;
let consoleError;

beforeEach(() => {
    // The popup schedules timers (hide messages, welcome notice); they must not outlive a test
    mock.timers.enable({ apis: ['setTimeout'] });
    consoleError = mock.method(console, 'error', () => {});
    harness = createChromeMock({
        tabs: [
            { id: 1, windowId: 1 },
            { id: 2, windowId: 1 }
        ]
    });
});

afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
    delete globalThis.document;
    delete globalThis.window;
    delete globalThis.chrome;
});

describe('popup error handling (B-06)', () => {
    it('shows an error instead of throwing when tabs.query fails', async () => {
        harness.chrome.tabs.query = async () => {
            throw new Error('query failed');
        };

        const { getElement } = await openPopup(harness.chrome);

        assert.equal(getElement('currentTabCount').textContent, 'Error');
        assert.equal(getElement('currentLimit').textContent, 10, 'initialization continued past the failure');
        const messages = consoleError.mock.calls.map((c) => String(c.arguments[0]));
        assert.ok(messages.includes('Error updating tab count'));
        assert.equal(
            messages.some((m) => /not defined/i.test(m)),
            false,
            'no ReferenceError may escape the error handler'
        );
    });

    it('reports a failed save instead of throwing', async () => {
        // The background saves it (issue #3: every write of a limit is queued there)
        const { getElement } = await openPopup(harness.chrome, {
            onMessage: (request) =>
                request.action === 'setWindowLimit' ? { success: false, error: 'The limit could not be saved; please try again' } : { success: false }
        });

        getElement('tabLimitInput').value = '7';
        await getElement('saveButton')._fire('click');

        assert.equal(getElement('statusMessage').textContent, 'The limit could not be saved; please try again');
        assert.equal(getElement('saveButton').disabled, false, 'button is re-enabled');
    });

    it('reports a failed save with its own message when the background gives none', async () => {
        const { getElement } = await openPopup(harness.chrome);

        getElement('tabLimitInput').value = '7';
        await getElement('saveButton')._fire('click');

        assert.equal(getElement('statusMessage').textContent, 'Error saving tab limit');
    });
});

describe('popup limit input (B-09)', () => {
    it('does not rewrite 1.5, -5 or 1e1.5 into other numbers', async () => {
        const { getElement } = await openPopup(harness.chrome);
        const before = harness.chrome.storage.local._dump();

        for (const text of ['1.5', '-5', '1e1.5']) {
            getElement('tabLimitInput').value = text;
            await getElement('saveButton')._fire('click');
            assert.equal(getElement('statusMessage').className, 'status-message error', text);
        }

        assert.deepEqual(harness.chrome.storage.local._dump(), before, 'nothing may be stored');
    });

    it('saves a plain integer, through the background (issue #3)', async () => {
        const popup = await openPopup(harness.chrome, { onMessage: () => ({ success: true }) });

        popup.getElement('tabLimitInput').value = '12';
        await popup.getElement('saveButton')._fire('click');
        popup.getElement('defaultLimitInput').value = '20';
        await popup.getElement('saveDefaultButton')._fire('click');

        const saves = popup.sent.filter((r) => r.action === 'setWindowLimit' || r.action === 'setDefaultLimit');
        assert.deepEqual(saves, [
            { action: 'setWindowLimit', windowId: 1, limit: 12 },
            { action: 'setDefaultLimit', limit: 20 }
        ]);
        assert.deepEqual(harness.chrome.storage.local._dump(), {}, 'the popup itself writes nothing');
        assert.equal(popup.getElement('currentLimit').textContent, 12);
    });
});

describe('group limits (B-09)', () => {
    // The popup saves a group's limit through the background (setGroupLimit), which
    // answers with `reply`
    async function openWithGroup(reply = { success: true }) {
        harness.chrome.tabGroups.query = async () => [{ id: 7, title: 'Work', color: 'blue' }];
        const input = createElement('group-7');
        input.dataset.groupId = '7';
        const button = createElement('save-7');
        button.dataset.groupId = '7';
        const popup = await openPopup(harness.chrome, {
            groupRows: [{ input, button }],
            onMessage: (request) => (request.action === 'setGroupLimit' ? reply : { success: false })
        });
        return { input, button, popup };
    }

    const saves = (popup) => popup.sent.filter((r) => r.action === 'setGroupLimit');
    const pressEnter = (input) => input._fire('keydown', { key: 'Enter' });

    it('saves 75 by button and by Enter key, through the background', async () => {
        const { input, button, popup } = await openWithGroup();

        input.value = '75';
        await input._fire('input');
        assert.equal(button.disabled, false, 'live validation accepts 75');
        await pressEnter(input);
        await button._fire('click');

        assert.deepEqual(saves(popup), [
            { action: 'setGroupLimit', windowId: 1, groupId: 7, limit: 75 },
            { action: 'setGroupLimit', windowId: 1, groupId: 7, limit: 75 }
        ]);
        assert.deepEqual(harness.chrome.storage.local._dump(), {}, 'the popup itself writes nothing');
        assert.equal(popup.getElement('statusMessage').textContent, 'Group limit saved');
    });

    it('rejects values over 100, decimals and negatives, including by Enter key', async () => {
        const { input, button, popup } = await openWithGroup();

        for (const text of ['101', '1.5', '-5', '1e3']) {
            input.value = text;
            await input._fire('input');
            assert.equal(button.disabled, true, `Save stays disabled for ${text}`);
            await pressEnter(input);
            assert.deepEqual(saves(popup), [], `${text} must not be sent`);
        }
    });

    it('shows a failed save and keeps the typed value', async () => {
        const { input, popup } = await openWithGroup({ success: false, error: 'The limit could not be saved; please try again' });

        input.value = '12';
        await pressEnter(input);

        assert.equal(popup.getElement('statusMessage').textContent, 'The limit could not be saved; please try again');
        assert.match(popup.getElement('statusMessage').className, /error/);
        assert.equal(input.value, '12');
    });

    it('uses the same 1-100 bound in the markup', async () => {
        const { readFileSync } = await import('node:fs');
        const source = readFileSync(new URL('../extension/popup.js', import.meta.url), 'utf8');
        assert.match(source, /min="1" max="100" data-group-id/);
        assert.doesNotMatch(source, /max="50"/);
    });
});


// ------------------------------------------------------------- decision view

describe('decision view (plan §6)', () => {
    const tab = (id, title, extra = {}) => ({ id, title, groupId: -1, status: 'ordinary', reduces: ['window'], ...extra });

    const operation = (overrides = {}) => ({
        opId: 'op-1',
        revision: 4,
        kind: 'normal',
        phase: 'open',
        rejectedCount: 0,
        constraints: [{ id: 'window', scope: 'window', count: 4, limit: 3, capacity: 3, excess: 1 }],
        tabs: [tab(1, 'Alpha'), tab(2, 'Beta'), tab(3, 'Gamma'), tab(4, '<b>New</b> tab', { status: 'pending' })],
        canKeep: false,
        pendingCount: 1,
        canClosePending: true,
        ...overrides
    });

    // A fake background: answers getState with `current` and records commands
    function background(current, commandResponse = { success: true }) {
        const calls = [];
        const handler = (request) => {
            calls.push(request);
            if (request.action === 'getState') return { success: true, startupOperations: 0, ...current() };
            return typeof commandResponse === 'function' ? commandResponse(request) : commandResponse;
        };
        return { handler, calls };
    }

    const checkboxes = (getElement) => findAll(getElement('tabChoiceList'), (n) => n.attributes.type === 'checkbox');
    const tick = () => flush(5);

    it('shows the operation instead of the settings, with live titles as plain text', async () => {
        const { handler } = background(() => ({ startupMode: false, operation: operation() }));
        const { getElement } = await openPopup(harness.chrome, { onMessage: handler });

        assert.equal(getElement('decisionView').hidden, false);
        assert.equal(getElement('settingsView').hidden, true);
        assert.equal(findAll(getElement('constraintList'), (n) => n.className === 'constraint-text')[0].textContent, 'Window: 1 over (limit 3)');
        const titles = findAll(getElement('tabChoiceList'), (n) => n.className === 'tab-choice-title').map((n) => n.textContent);
        assert.deepEqual(titles, ['Alpha', 'Beta', 'Gamma', '<b>New</b> tab'], 'titles are text, never markup');
        assert.equal(getElement('tabChoiceList').innerHTML, '', 'no innerHTML for page titles');
    });

    it('shows the normal settings view when there is no operation', async () => {
        const { handler } = background(() => ({ startupMode: false, operation: null }));
        const { getElement } = await openPopup(harness.chrome, { onMessage: handler });

        assert.equal(getElement('decisionView').hidden, true);
        assert.equal(getElement('settingsView').hidden, false);
    });

    it('enables "Close selected tabs" only when the selection resolves every constraint', async () => {
        const { handler } = background(() => ({ startupMode: false, operation: operation() }));
        const { getElement } = await openPopup(harness.chrome, { onMessage: handler });
        const [first, second] = checkboxes(getElement);

        assert.equal(getElement('closeSelectedButton').disabled, true, 'nothing selected');
        first.checked = true;
        await first._fire('change');
        assert.equal(getElement('closeSelectedButton').disabled, false, 'one tab resolves 1 over');
        first.checked = false;
        await first._fire('change');
        assert.equal(getElement('closeSelectedButton').disabled, true);
        assert.ok(second);
    });

    it('sends the chosen tabs with the operation ID and revision', async () => {
        const { handler, calls } = background(() => ({ startupMode: false, operation: operation() }));
        const { getElement } = await openPopup(harness.chrome, { onMessage: handler });
        const [first] = checkboxes(getElement);
        first.checked = true;
        await first._fire('change');

        await getElement('closeSelectedButton')._fire('click');

        const command = calls.find((c) => c.action === 'closeSelected');
        assert.deepEqual(command, { action: 'closeSelected', tabIds: [1], windowId: 1, opId: 'op-1', revision: 4 });
    });

    it('B-07: a rejected command keeps the popup open, shows the reason and refreshes', async () => {
        const { handler, calls } = background(
            () => ({ startupMode: false, operation: operation() }),
            { success: false, error: 'The tabs changed; please review again' }
        );
        const { getElement, closeCalls } = await openPopup(harness.chrome, { onMessage: handler });
        const [first] = checkboxes(getElement);
        first.checked = true;
        await first._fire('change');
        const before = calls.filter((c) => c.action === 'getState').length;

        await getElement('closeSelectedButton')._fire('click');

        assert.equal(getElement('statusMessage').textContent, 'The tabs changed; please review again');
        assert.equal(getElement('statusMessage').className, 'status-message error');
        assert.equal(closeCalls(), 0, 'the popup stays open');
        assert.equal(getElement('decisionView').hidden, false, 'the operation is still shown');
        assert.ok(calls.filter((c) => c.action === 'getState').length > before, 'the view was refreshed');
        assert.equal(calls.some((c) => c.action === 'clearSelectorState'), false, 'the old discard message is gone');
    });

    it('closes the popup after a decision that resolves the operation', async () => {
        let current = { startupMode: false, operation: operation() };
        const { handler } = background(() => current, () => {
            current = { startupMode: false, operation: null };
            return { success: true };
        });
        const { getElement, closeCalls } = await openPopup(harness.chrome, { onMessage: handler });
        const [first] = checkboxes(getElement);
        first.checked = true;
        await first._fire('change');

        await getElement('closeSelectedButton')._fire('click');

        assert.equal(closeCalls(), 1);
    });

    it('offers "Keep these" only for a startup operation', async () => {
        let current = { startupMode: false, operation: operation() };
        const { handler } = background(() => current);
        const normal = await openPopup(harness.chrome, { onMessage: handler });
        assert.equal(normal.getElement('keepTheseButton').hidden, true);

        current = { startupMode: true, operation: operation({ kind: 'startup', canKeep: true }) };
        const startup = await openPopup(harness.chrome, { onMessage: handler });
        assert.equal(startup.getElement('keepTheseButton').hidden, false);
        assert.equal(startup.getElement('decisionTitle').textContent, 'Tabs left over from the last browser start');
    });

    it('hides "Close the new tabs" and explains why when it would close the window (R4)', async () => {
        const { handler } = background(() => ({
            startupMode: false,
            operation: operation({ canClosePending: false, pendingCount: 2 })
        }));
        const { getElement } = await openPopup(harness.chrome, { onMessage: handler });

        assert.equal(getElement('closePendingButton').hidden, true);
        assert.equal(getElement('closePendingNote').hidden, false);
    });

    it('announces rejected tabs', async () => {
        const { handler } = background(() => ({ startupMode: false, operation: operation({ rejectedCount: 2 }) }));
        const { getElement } = await openPopup(harness.chrome, { onMessage: handler });

        assert.equal(getElement('rejectedNotice').hidden, false);
        assert.match(getElement('rejectedNotice').textContent, /2 new tabs were closed/);
    });

    describe('"Start enforcing now" (D4)', () => {
        it('shows in the settings view and the operation view while startup mode is on', async () => {
            for (const op of [null, operation({ kind: 'startup', canKeep: true })]) {
                const { handler } = background(() => ({ startupMode: true, operation: op }));
                const { getElement } = await openPopup(harness.chrome, { onMessage: handler });
                assert.equal(getElement('startEnforcingSection').hidden, false, op ? 'operation view' : 'settings view');
            }
        });

        it('is hidden once startup mode is off', async () => {
            const { handler } = background(() => ({ startupMode: false, operation: null }));
            const { getElement } = await openPopup(harness.chrome, { onMessage: handler });
            assert.equal(getElement('startEnforcingSection').hidden, true);
        });

        it('warns that a window still over its limit stays open, only when one exists', async () => {
            for (const [startupOperations, hidden] of [[0, true], [1, false]]) {
                const answer = (request) =>
                    request.action === 'getState'
                        ? { success: true, startupMode: true, startupOperations, operation: null }
                        : { success: true };
                const { getElement } = await openPopup(harness.chrome, { onMessage: answer });
                assert.equal(getElement('startEnforcingNote').hidden, hidden, `startupOperations ${startupOperations}`);
            }
        });

        it('sends a global command without a window, operation or revision, then hides the button', async () => {
            let startupMode = true;
            const { handler, calls } = background(() => ({ startupMode, operation: null }), () => {
                startupMode = false;
                return { success: true };
            });
            const { getElement } = await openPopup(harness.chrome, { onMessage: handler });

            await getElement('startEnforcingButton')._fire('click');

            assert.deepEqual(calls.find((c) => c.action === 'startEnforcing'), { action: 'startEnforcing' });
            assert.equal(getElement('startEnforcingSection').hidden, true);
        });

        it('refreshes when the background says startup mode ended, and when the revision changes', async () => {
            let current = { startupMode: true, operation: operation({ kind: 'startup', canKeep: true }) };
            const { handler, calls } = background(() => current);
            const { getElement, push } = await openPopup(harness.chrome, { onMessage: handler });
            const [first] = checkboxes(getElement);
            first.checked = true;
            await first._fire('change');
            assert.equal(getElement('closeSelectedButton').disabled, false);

            // Another window decided: startup mode ended everywhere
            current = { startupMode: false, operation: operation({ kind: 'startup', canKeep: true }) };
            push({ type: 'state', startupMode: false, revisions: { 1: 4 } });
            await tick();
            assert.equal(getElement('startEnforcingSection').hidden, true);

            // A tab changed: new revision clears the selection
            const [again] = checkboxes(getElement);
            again.checked = true;
            await again._fire('change');
            current = { startupMode: false, operation: operation({ revision: 5 }) };
            const before = calls.filter((c) => c.action === 'getState').length;
            push({ type: 'state', startupMode: false, revisions: { 1: 5 } });
            await tick();
            assert.ok(calls.filter((c) => c.action === 'getState').length > before);
            assert.equal(getElement('closeSelectedButton').disabled, true, 'selection cleared');
        });
    });
});


// ---------------------------------------------------------------- group rows (S-6)

describe('group rows never put stored values into markup', () => {
    async function renderWithStoredLimits(stored) {
        harness.chrome.tabGroups.query = async () => [{ id: 7, title: 'Work <b>"x"</b>', color: 'blue' }];
        harness.chrome.tabs.query = async () => [{ id: 1, windowId: 1, groupId: 7 }];
        await harness.chrome.storage.local.set(stored);
        const { getElement } = await openPopup(harness.chrome);
        return getElement('groupsList').innerHTML;
    }

    it('shows a normal stored limit as a number', async () => {
        const html = await renderWithStoredLimits({ groupOverride_0_7: 12 });
        assert.match(html, /value="12"/);
    });

    it('shows a group limit stored under the current session tag only', async () => {
        const render = async (stored) => {
            await harness.chrome.storage.local.clear();
            return renderWithStoredLimits({ defaultTabLimit: 9, ...stored });
        };
        assert.match(await render({ groupLimitSession: 'b2', groupOverride_b2_7: 6 }), /value="6"/);
        // An entry from an earlier session, or in the old window-keyed format, never applies
        assert.match(await render({ groupLimitSession: 'b2', groupOverride_0_7: 6 }), /value="9"/);
        assert.match(await render({ groupLimit_1_7: 6 }), /value="9"/);
    });

    it('shows the limit again when a stored limit changes while it is open', async () => {
        const html = await renderWithStoredLimits({ groupOverride_0_7: 12 });
        assert.match(html, /value="12"/);
        await harness.chrome.storage.local.set({ groupOverride_0_7: 4 });
        await flush();
        assert.match(globalThis.document.getElementById('groupsList').innerHTML, /value="4"/);
    });

    it('while a group limit is typed, a change waits until the focus leaves the group rows (Codex)', async () => {
        await renderWithStoredLimits({ groupOverride_0_7: 12 });
        const list = () => globalThis.document.getElementById('groupsList');
        const input = { classList: { contains: (name) => name === 'group-limit-input' } };
        const saveButton = { classList: { contains: (name) => name === 'group-save-btn' } };
        globalThis.document.activeElement = input;

        await harness.chrome.storage.local.set({ groupLimitSession: 'b2' }); // a new session: no limit applies
        await flush();
        assert.match(list().innerHTML, /value="12"/, 'not re-rendered under the typing');

        await list()._fire('focusout', { relatedTarget: saveButton });
        await flush();
        assert.match(list().innerHTML, /value="12"/, 'not while the Save button is being clicked');

        globalThis.document.activeElement = null;
        await list()._fire('focusout', { relatedTarget: null });
        await flush();
        assert.match(list().innerHTML, /value="10"/, 'shown once the focus has left');
    });

    it('a deferred refresh also waits while the focus is on a Save button (Codex)', async () => {
        await renderWithStoredLimits({ groupOverride_0_7: 12 });
        const list = () => globalThis.document.getElementById('groupsList');
        const input = { classList: { contains: (name) => name === 'group-limit-input' } };
        const saveButton = { classList: { contains: (name) => name === 'group-save-btn' } };
        globalThis.document.activeElement = input;
        await harness.chrome.storage.local.set({ groupLimitSession: 'b2' });
        await flush();

        // The focus moves to Save, and then another change arrives
        globalThis.document.activeElement = saveButton;
        await list()._fire('focusout', { relatedTarget: saveButton });
        await harness.chrome.storage.local.set({ defaultTabLimit: 8 });
        await flush();
        assert.match(list().innerHTML, /value="12"/, 'the row under the click is not redrawn');

        globalThis.document.activeElement = null;
        await list()._fire('focusout', { relatedTarget: null });
        await flush();
        assert.match(list().innerHTML, /value="8"/);
    });

    it('shows the default as soon as the background says the gate turned on (Codex)', async () => {
        const { getElement, push } = await openPopup(harness.chrome);
        harness.chrome.tabGroups.query = async () => [{ id: 7, title: 'Work', color: 'blue' }];
        harness.chrome.tabs.query = async () => [{ id: 1, windowId: 1, groupId: 7 }];
        await harness.chrome.storage.local.set({ defaultTabLimit: 9, groupOverride_0_7: 12 });
        await flush();
        assert.match(getElement('groupsList').innerHTML, /value="12"/);

        push({ type: 'groupLimits', paused: true });
        await flush();
        assert.match(getElement('groupsList').innerHTML, /value="9"/);
    });

    it('shows the default while the background has custom group limits paused, and the limit once they apply (Codex)', async () => {
        harness.chrome.tabGroups.query = async () => [{ id: 7, title: 'Work', color: 'blue' }];
        harness.chrome.tabs.query = async () => [{ id: 1, windowId: 1, groupId: 7 }];
        await harness.chrome.storage.local.set({ defaultTabLimit: 9, groupOverride_0_7: 12 });
        const { getElement, push } = await openPopup(harness.chrome, {
            onMessage: (request) =>
                request.action === 'getState'
                    ? { success: true, startupMode: true, groupLimitsPaused: true, startupOperations: 0, operation: null }
                    : { success: false }
        });
        assert.match(getElement('groupsList').innerHTML, /value="9"/, 'paused: the default applies');

        push({ type: 'state', startupMode: true, groupLimitsPaused: false, revisions: {} });
        await flush();
        assert.match(getElement('groupsList').innerHTML, /value="12"/);
    });

    it('ignores a hostile stored limit and falls back to the default', async () => {
        const hostile = '"><img src=x onerror=alert(1)>';
        for (const value of [hostile, 1.5, -3, 0, 101, null, { a: 1 }, [5]]) {
            const html = await renderWithStoredLimits({ defaultTabLimit: 9, groupOverride_0_7: value });
            assert.equal(/<img|onerror/i.test(html), false, JSON.stringify(value));
            assert.match(html, /value="9"/, JSON.stringify(value));
        }
    });

    it('escapes the group title', async () => {
        const html = await renderWithStoredLimits({ groupOverride_0_7: 4 });
        assert.equal(html.includes('<b>'), false);
        assert.ok(html.includes('&lt;b&gt;'));
    });
});

// ------------------------------------------------- issue #3: raising a limit

describe('raising a limit from the decision view (issue #3)', () => {
    const windowOver = { id: 'window', scope: 'window', count: 6, limit: 5, capacity: 5, excess: 1 };
    const groupOver = { id: 'group:7', scope: 'group', groupId: 7, title: 'Work', count: 3, limit: 2, capacity: 2, excess: 1 };
    const ungroupedOver = { id: 'group:-1', scope: 'group', groupId: -1, title: 'Ungrouped tabs', count: 4, limit: 3, capacity: 3, excess: 1 };
    const op = (constraints, extra = {}) => ({
        opId: 'op-1',
        revision: 4,
        kind: 'normal',
        phase: 'open',
        rejectedCount: 0,
        constraints,
        tabs: [{ id: 1, title: 'A', groupId: -1, status: 'ordinary', reduces: ['window'] }],
        canKeep: false,
        pendingCount: 0,
        canClosePending: false,
        ...extra
    });
    const state = (operation) => ({ success: true, startupMode: false, startupOperations: 0, operation });
    const FAILED = { success: false, error: 'Error loading tab limits' };
    const deferred = () => {
        let resolve;
        const promise = new Promise((r) => (resolve = r));
        return { promise, resolve };
    };

    // A scripted background: getState answers from `states` in order (the last repeats).
    // An entry is a response, or a function called with the request (it may push, or
    // return a promise). raiseLimit answers with `raise(request)`.
    async function open({ states, raise = () => ({ success: true }) }) {
        let calls = 0;
        const popup = await openPopup(harness.chrome, {
            onMessage: (request) => {
                if (request.action === 'getState') {
                    const entry = states[Math.min(calls++, states.length - 1)];
                    return typeof entry === 'function' ? entry(request) : entry;
                }
                if (request.action === 'raiseLimit') return raise(request);
                return { success: true };
            }
        });
        popup.gets = () => calls;
        popup.raises = () => popup.sent.filter((r) => r.action === 'raiseLimit');
        popup.status = () => popup.getElement('statusMessage').textContent;
        popup.rows = () => popup.getElement('constraintList').children;
        popup.row = (i) => {
            const li = popup.rows()[i];
            const part = (className) => li.children.find((n) => n.className === className);
            return { li, text: part('constraint-text'), input: part('raise-input'), button: part('raise-btn'), note: part('constraint-note') };
        };
        return popup;
    }
    const type = async (row, value) => {
        row.input.value = value;
        await row.input._fire('input');
    };
    const tick = () => flush(10);
    const pushRevision = (popup, revision, opId = 'op-1') =>
        popup.push({ type: 'state', startupMode: false, revisions: { 1: revision }, opIds: { 1: revision === null ? null : opId } });

    it('shows a field and a Raise button on each exceeded limit, starting at the value that fits', async () => {
        const popup = await open({ states: [state(op([windowOver, groupOver]))] });

        const window = popup.row(0);
        assert.equal(window.text.textContent, 'Window: 1 over (limit 5)');
        assert.equal(window.input.value, '6');
        assert.equal(window.input.attributes.min, '6');
        assert.equal(window.input.attributes.max, '100');
        assert.equal(window.input.attributes['aria-label'], 'New limit for the window');
        assert.equal(window.button.disabled, false);
        assert.equal(popup.row(1).input.value, '3');
        assert.equal(popup.row(1).input.attributes['aria-label'], 'New limit for Work');
    });

    it('enables Raise only for a whole number above the current limit and at most 100', async () => {
        const popup = await open({ states: [state(op([windowOver]))] });
        const row = popup.row(0);

        for (const value of ['5', '4', '101', '5.5', '-6', '1e3', '']) {
            await type(row, value);
            assert.equal(row.button.disabled, true, `disabled for "${value}"`);
            await row.input._fire('keydown', { key: 'Enter' });
        }
        assert.deepEqual(popup.raises(), [], 'nothing invalid is sent, by Enter either');
        await type(row, '7');
        assert.equal(row.button.disabled, false);
    });

    it('a limit already at 100 shows no field, only that it is at the maximum', async () => {
        const popup = await open({ states: [state(op([{ ...windowOver, count: 120, limit: 100, capacity: 100, excess: 20 }]))] });
        const row = popup.row(0);
        assert.equal(row.input.hidden, true);
        assert.equal(row.button.hidden, true);
        assert.equal(row.note.hidden, false);
        assert.equal(row.note.textContent, '(already at the maximum)');
    });

    it('raising the window: sends the raise, then shows the settings with the new limit once every tab fits', async () => {
        const popup = await open({
            states: [state(op([windowOver])), state(null)],
            raise: async () => {
                await harness.chrome.storage.local.set({ tabLimit_1: 6 }); // what the background writes
                return { success: true, limit: 6 };
            }
        });

        await popup.row(0).button._fire('click');
        await tick();

        assert.deepEqual(popup.raises(), [{ action: 'raiseLimit', windowId: 1, scope: 'window', limit: 6 }]);
        assert.equal(popup.getElement('decisionView').hidden, true);
        assert.equal(popup.getElement('settingsView').hidden, false);
        assert.equal(popup.status(), 'Limit raised to 6; all tabs fit.');
        assert.match(popup.getElement('statusMessage').className, /success/);
        assert.equal(popup.getElement('currentLimit').textContent, 6, 'the settings show the raised limit');
        assert.equal(popup.closeCalls(), 0, 'the popup stays open');
    });

    it('raising a group sends its ID, the ungrouped tabs -1, and Enter raises too', async () => {
        const popup = await open({ states: [state(op([groupOver, ungroupedOver]))] });

        await popup.row(0).input._fire('keydown', { key: 'Enter' });
        await tick();
        await popup.row(1).button._fire('click');
        await tick();

        assert.deepEqual(popup.raises(), [
            { action: 'raiseLimit', windowId: 1, scope: 'group', groupId: 7, limit: 3 },
            { action: 'raiseLimit', windowId: 1, scope: 'group', groupId: -1, limit: 4 }
        ]);
    });

    it('when another limit is still over, the decision stays and the message says what remains', async () => {
        const popup = await open({ states: [state(op([windowOver, groupOver])), state(op([windowOver], { revision: 5 }))] });

        await popup.row(1).button._fire('click');
        await tick();

        assert.equal(popup.getElement('decisionView').hidden, false);
        assert.equal(popup.status(), 'Limit raised to 3. Still over: Window: 1 over (limit 5).');
        assert.equal(popup.rows().length, 1);
    });

    it('a refused raise shows why, keeps the typed value and refreshes', async () => {
        const popup = await open({
            states: [state(op([windowOver])), state(op([{ ...windowOver, count: 9, limit: 8, capacity: 8, excess: 1 }], { revision: 5 }))],
            raise: () => ({ success: false, error: 'The limit is already 8' })
        });
        const row = popup.row(0);

        await type(row, '7');
        await row.button._fire('click');
        await tick();

        assert.equal(popup.status(), 'The limit is already 8. Still over: Window: 1 over (limit 8).');
        assert.match(popup.getElement('statusMessage').className, /error/);
        assert.equal(popup.row(0).input, row.input, 'the same field');
        assert.equal(row.input.value, '7', 'the typed value is kept');
        assert.equal(popup.gets(), 2, 'it refreshed');
    });

    it('saved but not rechecked: it says the limit was raised and that the tabs could not be rechecked (Codex)', async () => {
        const popup = await open({ states: [state(op([windowOver])), FAILED] });

        await popup.row(0).button._fire('click');
        await tick();

        assert.equal(popup.status(), 'Limit raised to 6. The tabs could not be rechecked; reopen the popup to see what is still over.');
        assert.equal(popup.getElement('decisionView').hidden, false, 'the last view stays');
    });

    it('refused and not rechecked: both parts are shown (Codex)', async () => {
        const popup = await open({ states: [state(op([windowOver])), FAILED], raise: () => ({ success: false, error: 'The limit is already 8' }) });

        await popup.row(0).button._fire('click');
        await tick();

        assert.equal(popup.status(), 'The limit is already 8. The tabs could not be rechecked; reopen the popup to see what is still over.');
    });

    it("the timer that clears the popup's opening message can't erase a raise's result (Codex)", async () => {
        const popup = await open({ states: [state(op([windowOver])), state(null)] });

        await popup.row(0).button._fire('click');
        await tick();
        mock.timers.tick(2500);

        assert.equal(popup.status(), 'Limit raised to 6; all tabs fit.');
    });

    it('one raise at a time: a second Raise or Enter on any row sends nothing while one is running (Codex)', async () => {
        const pending = deferred();
        const popup = await open({ states: [state(op([windowOver, groupOver])), state(op([windowOver], { revision: 5 }))], raise: () => pending.promise });

        popup.row(0).button._fire('click'); // not awaited: the save is held
        await tick();
        assert.equal(popup.row(0).button.disabled, true);
        assert.equal(popup.row(1).button.disabled, true);
        // Not awaited either: a second raise, if one started, would wait on the held save too
        popup.row(0).button._fire('click');
        popup.row(1).input._fire('keydown', { key: 'Enter' });
        popup.row(1).button._fire('click');
        await tick();
        assert.equal(popup.raises().length, 1);

        pending.resolve({ success: true, limit: 6 });
        await tick();
        assert.equal(popup.row(0).button.disabled, false, 'released once the raise has its result');
    });

    describe('pushes and refreshes while a raise runs (Codex)', () => {
        it('a push during the save leads to exactly one recheck', async () => {
            const pending = deferred();
            const popup = await open({ states: [state(op([windowOver])), state(null)], raise: () => pending.promise });

            popup.row(0).button._fire('click'); // not awaited: the save is held
            await tick();
            pushRevision(popup, 5);
            await tick();
            assert.equal(popup.gets(), 1, 'the push waits for the raise');

            pending.resolve({ success: true, limit: 6 });
            await tick();
            assert.equal(popup.gets(), 2, 'one recheck covers it');
            assert.equal(popup.status(), 'Limit raised to 6; all tabs fit.');
        });

        it('a newer push before the recheck answers: a follow-up applies the newer state, and the outcome stays', async () => {
            let popup;
            popup = await open({
                states: [
                    state(op([windowOver, groupOver])),
                    () => {
                        pushRevision(popup, 6); // sent after the recheck's state was read
                        return state(op([windowOver], { revision: 5 }));
                    },
                    state(op([{ ...windowOver, count: 7, excess: 2 }], { revision: 6 }))
                ]
            });

            await popup.row(1).button._fire('click');
            await tick();

            assert.equal(popup.gets(), 3, 'the recheck and one follow-up');
            assert.equal(popup.status(), 'Limit raised to 3. Still over: Window: 2 over (limit 5).');
        });

        it('a failed recheck covers none of the pushes: a follow-up runs', async () => {
            const popup = await open({ states: [state(op([windowOver])), FAILED, state(null)] });

            await popup.row(0).button._fire('click');
            await tick();

            assert.equal(popup.gets(), 3);
            assert.equal(popup.status(), 'Limit raised to 6; all tabs fit.');
        });

        it('a refresh already in flight when the raise starts is ignored when it answers late, even with a failure', async () => {
            const late = deferred();
            const popup = await open({ states: [state(op([windowOver])), () => late.promise, state(null)] });

            pushRevision(popup, 5); // starts an ordinary refresh, which hangs
            await tick();
            await popup.row(0).button._fire('click');
            await tick();
            assert.equal(popup.status(), 'Limit raised to 6; all tabs fit.');

            late.resolve({ success: false, error: 'Something went wrong; please try again' });
            await tick();
            assert.equal(popup.status(), 'Limit raised to 6; all tabs fit.', 'the late failure is dropped');
            assert.equal(popup.getElement('settingsView').hidden, false);
        });

        it('a refresh already in flight when the raise starts cannot take over the status during the save (Codex)', async () => {
            const late = deferred();
            const save = deferred();
            const popup = await open({ states: [state(op([windowOver])), () => late.promise, state(null)], raise: () => save.promise });

            pushRevision(popup, 5); // starts an ordinary refresh, which hangs
            await tick();
            popup.row(0).button._fire('click'); // not awaited: the save is held
            await tick();
            late.resolve({ success: false, error: 'Something went wrong; please try again' });
            await tick();
            assert.equal(popup.status(), 'Saving…', 'the late failure is dropped');

            save.resolve({ success: true, limit: 6 });
            await tick();
            assert.equal(popup.status(), 'Limit raised to 6; all tabs fit.');
        });

        it('a push during the last follow-up: the controls are released and one more quiet refresh applies the newer state (Codex)', async () => {
            let popup;
            let revision = 5;
            const pushing = () => {
                pushRevision(popup, revision + 100); // always newer than what this answer shows
                return state(op([{ ...windowOver, count: 6 + revision - 5, excess: 1 + revision - 5 }], { revision: revision++ }));
            };
            popup = await open({
                states: [state(op([windowOver, groupOver])), pushing, pushing, pushing, pushing, state(op([{ ...windowOver, count: 20, excess: 15 }], { revision: 50 }))]
            });

            await popup.row(1).button._fire('click');
            await tick();

            assert.equal(popup.gets(), 6, 'the recheck, three follow-ups, then one ordinary refresh');
            assert.equal(popup.row(0).text.textContent, 'Window: 15 over (limit 5)', 'the newest state is applied');
            assert.equal(popup.status(), 'Limit raised to 3. Still over: Window: 15 over (limit 5).', 'the message matches what is shown (Codex)');
            assert.equal(popup.row(0).button.disabled, false, 'the controls are released');
        });

        // Stage 1 review (Codex, CX-1.1): the last refresh after the follow-ups updates the
        // raise's message, keeps its settings reads quiet, and leaves a newer message alone
        describe('the refresh after the last follow-up', () => {
            const pushingStates = (getPopup) => {
                let revision = 5;
                return () => {
                    pushRevision(getPopup(), revision + 100);
                    return state(op([{ ...windowOver, count: 6 + revision - 5, excess: 1 + revision - 5 }], { revision: revision++ }));
                };
            };

            it('when it clears the operation: the settings view, "all tabs fit", and a failed settings read stays quiet', async () => {
                let popup;
                const pushing = pushingStates(() => popup);
                popup = await open({
                    states: [
                        state(op([windowOver, groupOver])),
                        pushing,
                        pushing,
                        pushing,
                        () => {
                            // A settings read that fails late, after the message is written
                            harness.chrome.storage.local.get = async () => {
                                await flush(3);
                                throw new Error('read failed');
                            };
                            return pushing();
                        },
                        state(null)
                    ]
                });

                await popup.row(1).button._fire('click');
                await tick();

                assert.equal(popup.getElement('settingsView').hidden, false);
                assert.equal(popup.getElement('currentLimit').textContent, 'Error');
                assert.equal(popup.status(), 'Limit raised to 3; all tabs fit.');
            });

            it('a push that supersedes it, and clears the operation, still brings the message up to date (Codex, CX-2.1)', async () => {
                let popup;
                const pushing = pushingStates(() => popup);
                const last = deferred();
                popup = await open({
                    states: [
                        state(op([windowOver, groupOver])),
                        pushing,
                        pushing,
                        pushing,
                        pushing,
                        () => last.promise, // the quiet refresh after the follow-ups, held
                        () => {
                            // The ordinary refresh the next push starts; a settings read that
                            // fails late must not replace the raise's message either
                            harness.chrome.storage.local.get = async () => {
                                await flush(3);
                                throw new Error('read failed');
                            };
                            return state(null);
                        }
                    ]
                });

                await popup.row(1).button._fire('click');
                await tick();
                pushRevision(popup, null); // the operation was resolved meanwhile
                await tick();
                last.resolve(state(op([{ ...windowOver, count: 20, excess: 15 }], { revision: 50 })));
                await tick();

                assert.equal(popup.gets(), 7);
                assert.equal(popup.getElement('settingsView').hidden, false, 'the newer reply is the one applied');
                assert.equal(popup.status(), 'Limit raised to 3; all tabs fit.');
            });

            it('a message shown after the raise finished is not replaced when that refresh answers', async () => {
                let popup;
                const pushing = pushingStates(() => popup);
                const last = deferred();
                popup = await open({ states: [state(op([windowOver, groupOver])), pushing, pushing, pushing, pushing, () => last.promise] });

                await popup.row(1).button._fire('click');
                await tick();
                popup.getElement('tabLimitInput').value = '12';
                await popup.getElement('saveButton')._fire('click');
                assert.equal(popup.status(), 'Tab limit saved successfully');

                last.resolve(state(op([{ ...windowOver, count: 20, excess: 15 }], { revision: 50 })));
                await tick();
                assert.equal(popup.row(0).text.textContent, 'Window: 15 over (limit 5)', 'the state is applied');
                assert.equal(popup.status(), 'Tab limit saved successfully', 'the newer message stays');
            });
        });

        it('a decision that opens and closes again while a follow-up is pending is not brought back (Codex, CX-2.2)', async () => {
            let popup;
            const followUp = deferred();
            popup = await open({
                states: [
                    state(op([windowOver])),
                    () => {
                        pushRevision(popup, 1, 'op-2'); // a tab opened a new decision after this snapshot
                        return state(null);
                    },
                    () => followUp.promise, // the follow-up, held
                    state(null)
                ]
            });

            popup.row(0).button._fire('click'); // not awaited: the follow-up is held
            await tick();
            assert.equal(popup.getElement('settingsView').hidden, false, 'the recheck showed the settings');
            pushRevision(popup, null); // the new decision closed again: it matches what is shown
            followUp.resolve(state(op([windowOver], { opId: 'op-2', revision: 1 })));
            await tick();

            assert.equal(popup.gets(), 4, 'the push got a refresh of its own');
            assert.equal(popup.getElement('settingsView').hidden, false, 'the closed decision is not shown again');
            assert.equal(popup.status(), 'Limit raised to 6; all tabs fit.');
        });

        it('a repeated announcement, from a change in another window, does not throw away a pending good reply (Codex, CX-3.1)', async () => {
            const held = deferred();
            const popup = await open({ states: [state(null), () => held.promise, FAILED] });

            pushRevision(popup, 1, 'op-2'); // a decision opened: its refresh is held
            await tick();
            pushRevision(popup, 1, 'op-2'); // another window changed: the same announcement again
            await tick();
            held.resolve(state(op([windowOver], { opId: 'op-2', revision: 1 })));
            await tick();

            assert.equal(popup.gets(), 2, 'no second request for the repeat');
            assert.equal(popup.getElement('decisionView').hidden, false, 'the good reply is applied');
        });

        it('a repeated announcement during a raise needs no extra follow-up (Codex, CX-3.1)', async () => {
            let popup;
            const recheck = deferred();
            popup = await open({ states: [state(op([windowOver])), () => recheck.promise, state(null)] });

            popup.row(0).button._fire('click'); // not awaited: the recheck is held
            await tick();
            pushRevision(popup, null); // resolved: announced while the recheck is pending
            await tick();
            pushRevision(popup, null); // repeated by a change in another window
            await tick();
            recheck.resolve(state(null));
            await tick();

            assert.equal(popup.gets(), 3, 'the recheck and one follow-up for the first announcement only');
            assert.equal(popup.status(), 'Limit raised to 6; all tabs fit.');
        });

        it('with no refresh pending, a push for a new operation at the same revision is still seen (Codex, CX-1.2)', async () => {
            const popup = await open({ states: [state(op([windowOver], { revision: 2 })), state(op([{ ...windowOver, count: 8, excess: 3 }], { opId: 'op-2', revision: 2 }))] });

            pushRevision(popup, 2, 'op-2'); // no push in between said the old one was gone
            await tick();

            assert.equal(popup.gets(), 2);
            assert.equal(popup.row(0).text.textContent, 'Window: 3 over (limit 5)');
        });

        it('outside a raise too: a push that matches what is shown still gets a refresh while an older one is pending (Codex, CX-2.2)', async () => {
            const older = deferred();
            const popup = await open({ states: [state(null), () => older.promise, state(null)] });
            assert.equal(popup.getElement('settingsView').hidden, false);

            pushRevision(popup, 1, 'op-2'); // a decision opened: a refresh starts and is held
            await tick();
            pushRevision(popup, null); // and closed again, matching what is shown
            await tick();
            older.resolve(state(op([windowOver], { opId: 'op-2', revision: 1 })));
            await tick();

            assert.equal(popup.gets(), 3);
            assert.equal(popup.getElement('settingsView').hidden, false, 'the older reply is dropped');
        });

        it('a repeat is not skipped for an older request that can no longer be applied (Codex, CX-4.1)', async () => {
            const obsolete = deferred();
            const popup = await open({ states: [state(null), () => obsolete.promise, FAILED, state(op([windowOver], { opId: 'op-3', revision: 1 }))] });

            pushRevision(popup, 1, 'op-2'); // its refresh is held
            await tick();
            pushRevision(popup, 1, 'op-3'); // a newer refresh, which fails
            await tick();
            pushRevision(popup, 1, 'op-3'); // repeated: the held request can't cover it
            await tick();
            obsolete.resolve(state(op([windowOver], { opId: 'op-2', revision: 1 })));
            await tick();

            assert.equal(popup.gets(), 4);
            assert.equal(popup.getElement('decisionView').hidden, false, 'the current decision is shown');
            assert.equal(popup.row(0).text.textContent, 'Window: 1 over (limit 5)');
        });

        it('after a failed refresh, a push that matches the unconfirmed view still rechecks it (Codex, CX-4.2)', async () => {
            const popup = await open({ states: [state(op([windowOver])), state(null), FAILED, state(null)] });

            await popup.row(0).button._fire('click');
            await tick();
            pushRevision(popup, 1, 'op-2'); // a new decision, whose refresh fails
            await tick();
            assert.match(popup.status(), /could not be rechecked/);

            pushRevision(popup, null); // it resolved: this matches the settings already shown
            await tick();

            assert.equal(popup.gets(), 4, 'a recheck ran');
            assert.equal(popup.status(), 'Limit raised to 6; all tabs fit.');
        });

        it('a later refresh that fails keeps the outcome and says the tabs could not be rechecked; the next success restores it (Codex, CX-3.2)', async () => {
            const popup = await open({ states: [state(op([windowOver])), state(null), FAILED, state(op([windowOver], { opId: 'op-2', revision: 1 }))] });

            await popup.row(0).button._fire('click');
            await tick();
            assert.equal(popup.status(), 'Limit raised to 6; all tabs fit.');

            pushRevision(popup, 1, 'op-2'); // a new decision, whose refresh fails
            await tick();
            assert.equal(popup.status(), 'Limit raised to 6. The tabs could not be rechecked; reopen the popup to see what is still over.');

            pushRevision(popup, 1, 'op-2'); // announced again: nothing is pending, and it isn't shown yet
            await tick();
            assert.equal(popup.getElement('decisionView').hidden, false);
            assert.equal(popup.status(), 'Limit raised to 6. Still over: Window: 1 over (limit 5).');
        });

        it('a new operation that reuses the old revision number is still seen (Codex, CX-1.2)', async () => {
            const save = deferred();
            const recheck = deferred();
            const popup = await open({
                states: [state(op([windowOver], { revision: 2 })), () => recheck.promise, state(op([windowOver], { opId: 'op-2', revision: 2 }))],
                raise: () => save.promise
            });

            popup.row(0).button._fire('click'); // not awaited: the save is held
            await tick();
            pushRevision(popup, null); // the raise resolved the operation
            save.resolve({ success: true, limit: 6 });
            await tick();
            pushRevision(popup, 2, 'op-2'); // a later tab opened a new one, at revision 2 again
            recheck.resolve(state(null)); // the recheck's snapshot is from before it
            await tick();

            assert.equal(popup.gets(), 3, 'a follow-up ran');
            assert.equal(popup.getElement('decisionView').hidden, false, 'the new operation is shown');
            assert.equal(popup.status(), 'Limit raised to 6. Still over: Window: 1 over (limit 5).');
        });

        it('switching to the settings view: a failure loading the limits does not replace the raise result (Codex)', async () => {
            const popup = await open({
                states: [state(op([windowOver])), state(null)],
                raise: () => {
                    // A read that fails late, after the raise has shown its result
                    harness.chrome.storage.local.get = async () => {
                        await flush(3);
                        throw new Error('read failed');
                    };
                    return { success: true, limit: 6 };
                }
            });

            await popup.row(0).button._fire('click');
            await tick();

            assert.equal(popup.getElement('currentLimit').textContent, 'Error');
            assert.equal(popup.status(), 'Limit raised to 6; all tabs fit.');
        });
    });

    describe('typed values last for one operation (Codex)', () => {
        it('a new revision of the same operation keeps the field and what was typed in it', async () => {
            const popup = await open({
                states: [state(op([windowOver])), state(op([{ ...windowOver, count: 7, excess: 2 }], { revision: 5 }))]
            });
            const before = popup.row(0);
            await type(before, '9');

            pushRevision(popup, 5);
            await tick();

            const after = popup.row(0);
            assert.equal(after.li, before.li, 'the same row');
            assert.equal(after.input, before.input, 'the same field, so focus stays in it');
            assert.equal(after.input.value, '9');
            assert.equal(after.text.textContent, 'Window: 2 over (limit 5)', 'the description is current');
        });

        it('a value typed while the raise is saving survives the recheck (Codex, CX-1.3)', async () => {
            const save = deferred();
            const fiveInGroup = { ...groupOver, count: 5, excess: 3 };
            const popup = await open({
                states: [state(op([fiveInGroup])), state(op([{ ...fiveInGroup, limit: 3, capacity: 3, excess: 2 }], { revision: 5 }))],
                raise: () => save.promise
            });
            const row = popup.row(0);
            await type(row, '3');

            row.button._fire('click'); // not awaited: the save is held
            await tick();
            await type(row, '9');
            save.resolve({ success: true, limit: 3 });
            await tick();

            assert.equal(popup.row(0).input, row.input, 'the same field');
            assert.equal(row.input.value, '9', 'the newer value is kept');
        });

        it('after a successful raise with no newer typing, the field suggests a value again', async () => {
            const fiveInGroup = { ...groupOver, count: 5, excess: 3 };
            const popup = await open({
                states: [state(op([fiveInGroup])), state(op([{ ...fiveInGroup, limit: 3, capacity: 3, excess: 2 }], { revision: 5 }))]
            });
            await type(popup.row(0), '3');
            await popup.row(0).button._fire('click');
            await tick();
            assert.equal(popup.row(0).input.value, '5');
        });

        it('an untouched field follows the suggested value', async () => {
            const popup = await open({ states: [state(op([windowOver])), state(op([{ ...windowOver, count: 7, excess: 2 }], { revision: 5 }))] });
            pushRevision(popup, 5);
            await tick();
            assert.equal(popup.row(0).input.value, '7');
        });

        it('a new operation starts over', async () => {
            const popup = await open({
                states: [state(op([windowOver])), state(op([{ ...windowOver, count: 7, excess: 2 }], { opId: 'op-2', revision: 1 }))]
            });
            const before = popup.row(0);
            await type(before, '9');

            pushRevision(popup, 1, 'op-2');
            await tick();

            assert.notEqual(popup.row(0).input, before.input);
            assert.equal(popup.row(0).input.value, '7');
        });
    });

    it('the hint offers raising a limit, and still says open tabs close only on confirmation', async () => {
        const popup = await open({ states: [state(op([windowOver]))] });
        assert.equal(
            popup.getElement('decisionHint').textContent,
            'Choose tabs to close, close the new tabs, or raise a limit. Tabs you have open close only when you confirm.'
        );
    });
});
