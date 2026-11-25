import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    isTrustedSender,
    validateMessageRequest,
    parseLimitInput,
    VALID_ACTIONS
} from '../extension/utils/validation.js';

const SELF = { id: 'ext-id', origin: 'chrome-extension://ext-id/' };

describe('isTrustedSender', () => {
    it('accepts this extension\'s own pages', () => {
        for (const page of ['popup.html', 'options.html?x=1']) {
            assert.equal(isTrustedSender({ id: 'ext-id', url: SELF.origin + page }, SELF), true, page);
        }
    });

    it('rejects a different extension', () => {
        assert.equal(isTrustedSender({ id: 'other-id', url: 'chrome-extension://other-id/x.html' }, SELF), false);
    });

    it('rejects a web page claiming our id (e.g. a content script context)', () => {
        assert.equal(isTrustedSender({ id: 'ext-id', url: 'https://evil.example/' }, SELF), false);
    });

    it('rejects a lookalike origin prefix', () => {
        assert.equal(
            isTrustedSender({ id: 'ext-id', url: 'chrome-extension://ext-id.evil.example/' }, SELF),
            false
        );
    });

    it('rejects missing sender, missing url, or missing self', () => {
        assert.equal(isTrustedSender(undefined, SELF), false);
        assert.equal(isTrustedSender(null, SELF), false);
        assert.equal(isTrustedSender({ id: 'ext-id' }, SELF), false);
        assert.equal(isTrustedSender({ id: 'ext-id', url: SELF.origin }, undefined), false);
    });
});

describe('validateMessageRequest', () => {
    const decision = { windowId: 1, opId: 'op-1', revision: 3 };

    it('accepts every known action with its required fields', () => {
        const requests = [
            { action: 'getState', windowId: 1 },
            { action: 'closeSelected', ...decision, tabIds: [2, 3] },
            { action: 'closePending', ...decision },
            { action: 'keepThese', ...decision },
            { action: 'startEnforcing' },
            { action: 'setGroupLimit', windowId: 1, groupId: 7, limit: 4 },
            { action: 'raiseLimit', windowId: 1, scope: 'window', limit: 6 },
            { action: 'setWindowLimit', windowId: 1, limit: 6 },
            { action: 'setDefaultLimit', limit: 6 },
            { action: 'replaceSettings', mode: 'replace', settings: { defaultTabLimit: 10 } }
        ];
        assert.deepEqual(requests.map((r) => r.action), [...VALID_ACTIONS]);
        for (const request of requests) {
            assert.deepEqual(validateMessageRequest(request), { valid: true }, request.action);
        }
    });

    it('setGroupLimit takes a group ID (or -1 for ungrouped tabs) and a whole limit from 1 to 100', () => {
        const ok = (groupId, limit) => validateMessageRequest({ action: 'setGroupLimit', windowId: 1, groupId, limit }).valid;
        assert.equal(ok(-1, 1), true);
        assert.equal(ok(123456789, 100), true);
        for (const [groupId, limit] of [[-2, 5], [1.5, 5], ['7', 5], [7, 0], [7, 101], [7, 2.5], [7, '5'], [undefined, 5], [7, undefined]]) {
            assert.equal(ok(groupId, limit), false, `${groupId} / ${limit}`);
        }
    });

    describe('issue #3: raising a limit and the queued settings writes', () => {
        const valid = (request) => validateMessageRequest(request).valid;

        it('raiseLimit: the window scope names no group; the group scope names one, or -1 for ungrouped tabs', () => {
            assert.equal(valid({ action: 'raiseLimit', windowId: 1, scope: 'window', limit: 6 }), true);
            assert.equal(valid({ action: 'raiseLimit', windowId: 1, scope: 'group', groupId: 7, limit: 6 }), true);
            assert.equal(valid({ action: 'raiseLimit', windowId: 1, scope: 'group', groupId: -1, limit: 6 }), true);
            for (const request of [
                { action: 'raiseLimit', windowId: 1, limit: 6 },
                { action: 'raiseLimit', windowId: 1, scope: 'tab', limit: 6 },
                { action: 'raiseLimit', windowId: 1, scope: 'group', limit: 6 },
                { action: 'raiseLimit', windowId: 1, scope: 'window', groupId: 7, limit: 6 },
                { action: 'raiseLimit', windowId: 1, scope: 'window', limit: 101 },
                { action: 'raiseLimit', windowId: 1, scope: 'window', limit: 0 },
                { action: 'raiseLimit', windowId: 1, scope: 'window', limit: 2.5 },
                { action: 'raiseLimit', scope: 'window', limit: 6 }
            ]) {
                assert.equal(valid(request), false, JSON.stringify(request));
            }
        });

        it('setWindowLimit needs a window; setDefaultLimit is global; both take a whole limit from 1 to 100', () => {
            assert.equal(valid({ action: 'setWindowLimit', windowId: 1, limit: 1 }), true);
            assert.equal(valid({ action: 'setDefaultLimit', limit: 100 }), true);
            for (const request of [
                { action: 'setWindowLimit', limit: 5 },
                { action: 'setWindowLimit', windowId: 1, limit: 101 },
                { action: 'setDefaultLimit' },
                { action: 'setDefaultLimit', limit: '5' }
            ]) {
                assert.equal(valid(request), false, JSON.stringify(request));
            }
        });

        it('replaceSettings: replace or merge, and only the default limit and the pending cap, each in range', () => {
            for (const settings of [{}, { defaultTabLimit: 1 }, { maxPendingPerWindow: 10 }, { defaultTabLimit: 100, maxPendingPerWindow: 1 }]) {
                assert.equal(valid({ action: 'replaceSettings', mode: 'replace', settings }), true, JSON.stringify(settings));
                assert.equal(valid({ action: 'replaceSettings', mode: 'merge', settings }), true, JSON.stringify(settings));
            }
            for (const request of [
                { action: 'replaceSettings', settings: {} },
                { action: 'replaceSettings', mode: 'append', settings: {} },
                { action: 'replaceSettings', mode: 'replace' },
                { action: 'replaceSettings', mode: 'replace', settings: null },
                { action: 'replaceSettings', mode: 'replace', settings: [] },
                { action: 'replaceSettings', mode: 'replace', settings: 'x' },
                { action: 'replaceSettings', mode: 'replace', settings: { tabLimit_1: 5 } },
                { action: 'replaceSettings', mode: 'replace', settings: { groupLimitSession: 'x' } },
                { action: 'replaceSettings', mode: 'replace', settings: { defaultTabLimit: 0 } },
                { action: 'replaceSettings', mode: 'replace', settings: { defaultTabLimit: 101 } },
                { action: 'replaceSettings', mode: 'replace', settings: { maxPendingPerWindow: 11 } },
                { action: 'replaceSettings', mode: 'replace', settings: { maxPendingPerWindow: 2.5 } }
            ]) {
                assert.equal(valid(request), false, JSON.stringify(request));
            }
        });
    });

    it('startEnforcing is global: it needs no window, operation or revision (D4)', () => {
        assert.deepEqual(validateMessageRequest({ action: 'startEnforcing' }), { valid: true });
    });

    it('rejects non-objects, unknown actions and the removed legacy actions', () => {
        for (const request of [null, 'x', 5, {}, { action: 'closeAllTabs' }, { action: 'tabSelected', tabId: 1, windowId: 1, newTabId: 2 },
            { action: 'tabSelectedForReplacement', tabId: 1, windowId: 1 }, { action: 'getSelectorState' }, { action: 'clearSelectorState' }]) {
            assert.equal(validateMessageRequest(request).valid, false, JSON.stringify(request));
        }
    });

    it('requires the per-window fields for per-window commands', () => {
        for (const action of ['closeSelected', 'closePending', 'keepThese']) {
            for (const missing of ['windowId', 'opId', 'revision']) {
                const request = { action, ...decision, tabIds: [2] };
                delete request[missing];
                assert.equal(validateMessageRequest(request).valid, false, `${action} without ${missing}`);
            }
        }
        assert.equal(validateMessageRequest({ action: 'closeSelected', ...decision }).valid, false, 'tabIds missing');
        assert.equal(validateMessageRequest({ action: 'getState' }).valid, false);
    });

    it('rejects malformed IDs, revisions and selections', () => {
        const bad = [
            { windowId: '1' }, { windowId: 0 }, { windowId: -1 }, { windowId: 1.5 }, { windowId: 2 ** 60 },
            { opId: '' }, { opId: 5 }, { opId: 'x'.repeat(65) },
            { revision: -1 }, { revision: '3' }, { revision: 1.5 },
            { tabIds: [] }, { tabIds: ['2'] }, { tabIds: [0] }, { tabIds: [2, 2] }, { tabIds: 'all' },
            { tabIds: Array.from({ length: 1001 }, (_, i) => i + 1) }
        ];
        for (const override of bad) {
            const request = { action: 'closeSelected', ...decision, tabIds: [2], ...override };
            assert.equal(validateMessageRequest(request).valid, false, JSON.stringify(override).slice(0, 60));
        }
    });
});

describe('parseLimitInput (B-09)', () => {
    it('accepts whole numbers in range, with surrounding spaces', () => {
        for (const [input, expected] of [['1', 1], ['10', 10], [' 75 ', 75], ['100', 100], [5, 5], ['007', 7], ['1e2', 100], ['10.0', 10]]) {
            assert.equal(parseLimitInput(input), expected, String(input));
        }
    });

    it('does not rewrite malformed values into different numbers', () => {
        // The old digit-stripping code turned these into 15, 5, 12 and 1
        for (const input of ['1.5', '-5', '1e1.5', '1,5', '1 5', 'abc', '5abc', '0x10', '', '   ', '+', '.', 'Infinity', 'NaN']) {
            assert.equal(parseLimitInput(input), null, JSON.stringify(input));
        }
    });

    it('rejects values outside the range', () => {
        for (const input of ['0', '101', '1e3', '99999999999999999999']) {
            assert.equal(parseLimitInput(input), null, input);
        }
        assert.equal(parseLimitInput('75', 1, 50), null);
        assert.equal(parseLimitInput('50', 1, 50), 50);
    });

    it('rejects non-string, non-number input', () => {
        for (const input of [null, undefined, {}, [], true, NaN]) {
            assert.equal(parseLimitInput(input), null, String(input));
        }
    });
});
