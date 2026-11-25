// Pure validation helpers for the background service worker.
// Kept free of chrome.* calls so they can be unit tested in Node.

export const VALID_ACTIONS = Object.freeze([
    'getState',
    'closeSelected',
    'closePending',
    'keepThese',
    'startEnforcing',
    'setGroupLimit',
    'raiseLimit',
    'setWindowLimit',
    'setDefaultLimit',
    'replaceSettings'
]);

// Accept messages only from this extension's own pages (popup, options).
// `self` is { id: chrome.runtime.id, origin: chrome.runtime.getURL('') }.
export function isTrustedSender(sender, self) {
    if (!sender || !self || sender.id !== self.id) {
        return false;
    }
    return typeof sender.url === 'string' && sender.url.startsWith(self.origin);
}

const MAX_SELECTION = 1000;

// Fields each action needs. `startEnforcing` is global (D4): it has no window,
// operation or revision, because it must work when no operation exists.
const REQUIRED_FIELDS = Object.freeze({
    getState: ['windowId'],
    closeSelected: ['windowId', 'opId', 'revision', 'tabIds'],
    closePending: ['windowId', 'opId', 'revision'],
    keepThese: ['windowId', 'opId', 'revision'],
    startEnforcing: [],
    setGroupLimit: ['windowId', 'groupId', 'limit'],
    // Issue #3: every write of a limit goes through the background queue
    raiseLimit: ['windowId', 'scope', 'limit'],
    setWindowLimit: ['windowId', 'limit'],
    setDefaultLimit: ['limit'],
    replaceSettings: ['mode', 'settings']
});

const RAISE_SCOPES = Object.freeze(['window', 'group']);
const REPLACE_MODES = Object.freeze(['replace', 'merge']);

// The only settings an import or a reset can write, each with its valid range
const REPLACEABLE_SETTINGS = Object.freeze({
    defaultTabLimit: (value) => Number.isInteger(value) && value >= 1 && value <= 100,
    maxPendingPerWindow: (value) => Number.isInteger(value) && value >= 1 && value <= 10
});

// A plain object holding only replaceable settings, each valid. It may be empty: an
// import file that holds only skipped window or group limits writes nothing new.
function isValidSettings(settings) {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings) || Object.getPrototypeOf(settings) !== Object.prototype) {
        return false;
    }
    return Object.entries(settings).every(([key, value]) => Object.hasOwn(REPLACEABLE_SETTINGS, key) && REPLACEABLE_SETTINGS[key](value));
}

// Validate the shape of a runtime message before acting on it
export function validateMessageRequest(request) {
    if (!request || typeof request !== 'object') {
        return { valid: false, error: 'Invalid message format' };
    }

    const { action } = request;
    if (!VALID_ACTIONS.includes(action)) {
        return { valid: false, error: 'Invalid action' };
    }

    for (const field of REQUIRED_FIELDS[action]) {
        if (request[field] === undefined) {
            return { valid: false, error: `Missing required field ${field} for ${action}` };
        }
    }

    if (request.windowId !== undefined && !(Number.isSafeInteger(request.windowId) && request.windowId > 0)) {
        return { valid: false, error: 'Invalid window ID' };
    }

    if (request.opId !== undefined && !(typeof request.opId === 'string' && request.opId.length >= 1 && request.opId.length <= 64)) {
        return { valid: false, error: 'Invalid operation ID' };
    }

    if (request.revision !== undefined && !(Number.isSafeInteger(request.revision) && request.revision >= 0)) {
        return { valid: false, error: 'Invalid revision' };
    }

    // A tab group ID, or -1 for the window's ungrouped tabs
    if (request.groupId !== undefined && !(Number.isSafeInteger(request.groupId) && request.groupId >= -1)) {
        return { valid: false, error: 'Invalid group ID' };
    }

    if (request.limit !== undefined && !(Number.isInteger(request.limit) && request.limit >= 1 && request.limit <= 100)) {
        return { valid: false, error: 'Invalid limit' };
    }

    if (action === 'raiseLimit') {
        if (!RAISE_SCOPES.includes(request.scope)) {
            return { valid: false, error: 'Invalid scope' };
        }
        // A group raise names its group (-1 for ungrouped tabs); a window raise names none
        if ((request.scope === 'group') !== (request.groupId !== undefined)) {
            return { valid: false, error: 'Invalid group ID for this scope' };
        }
    }

    if (action === 'replaceSettings') {
        if (!REPLACE_MODES.includes(request.mode)) {
            return { valid: false, error: 'Invalid mode' };
        }
        if (!isValidSettings(request.settings)) {
            return { valid: false, error: 'Invalid settings' };
        }
    }

    if (request.tabIds !== undefined) {
        const { tabIds } = request;
        const valid =
            Array.isArray(tabIds) &&
            tabIds.length >= 1 &&
            tabIds.length <= MAX_SELECTION &&
            tabIds.every((id) => Number.isSafeInteger(id) && id > 0) &&
            new Set(tabIds).size === tabIds.length;
        if (!valid) {
            return { valid: false, error: 'Invalid tab IDs' };
        }
    }

    return { valid: true };
}

// Parse a limit typed into a number field. The whole value must be a plain
// decimal number (no hex, no stray characters) that is an integer in range.
// Returns the integer, or null. Never "repairs" input: 1.5 is rejected, not 15.
const DECIMAL_NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

export function parseLimitInput(input, min = 1, max = 100) {
    if (typeof input === 'number') {
        input = String(input);
    }
    if (typeof input !== 'string') {
        return null;
    }
    const text = input.trim();
    if (!DECIMAL_NUMBER.test(text)) {
        return null;
    }
    const value = Number(text);
    return Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}
