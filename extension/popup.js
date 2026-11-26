// Popup script for Tab Limiter extension
import { escapeHtml } from './utils/sanitize.js';
import { parseLimitInput } from './utils/validation.js';
import { remainingNeeds, canCloseSelection } from './utils/selection.js';
import { groupOverridesOf } from './utils/group-overrides.js';

// Debug logging configuration
const DEBUG_MODE = false; // Set to false in production

function debugLog(...args) {
    if (DEBUG_MODE) {
        console.log('[Tab Limiter Popup]', ...args);
    }
}

// Privacy-focused error handling - never log user data
function safeErrorLog(message, error) {
    if (DEBUG_MODE) {
        console.error(message, error?.name || 'Unknown error');
    } else {
        console.error(message);
    }
}

// Import storage functions (note: in Chrome extensions, import/export works differently)
// We'll access the storage functions directly from chrome.storage.local (local storage only)

// DOM elements
let currentTabCountElement;
let currentLimitElement;
let tabLimitInput;
let defaultLimitInput;
let saveButton;
let saveDefaultButton;
let refreshButton;
let settingsButton;
let statusMessage;
let groupsListElement;
let welcomeNotice;

// Current window ID
let currentWindowId = null;
// After a browser start, until the extension has started a new session for group
// limits, no custom group limit applies (the background's startup gate)
let groupLimitsPaused = false;
// A refresh of the group list waits while a group row is being edited
let groupListStale = false;

// Initialize popup when DOM is loaded
document.addEventListener('DOMContentLoaded', async () => {
    debugLog('Popup initializing...');

    // Get DOM elements
    currentTabCountElement = document.getElementById('currentTabCount');
    currentLimitElement = document.getElementById('currentLimit');
    tabLimitInput = document.getElementById('tabLimitInput');
    defaultLimitInput = document.getElementById('defaultLimitInput');
    saveButton = document.getElementById('saveButton');
    saveDefaultButton = document.getElementById('saveDefaultButton');
    refreshButton = document.getElementById('refreshButton');
    settingsButton = document.getElementById('settingsButton');
    statusMessage = document.getElementById('statusMessage');
    groupsListElement = document.getElementById('groupsList');
    welcomeNotice = document.getElementById('welcomeNotice');

    // Set up event listeners
    saveButton.addEventListener('click', handleSaveTabLimit);
    saveDefaultButton.addEventListener('click', handleSaveDefaultLimit);
    refreshButton.addEventListener('click', handleRefresh);
    settingsButton.addEventListener('click', handleOpenSettings);
    setupDecisionListeners();

    // Add input validation
    tabLimitInput.addEventListener('input', validateTabLimitInput);
    defaultLimitInput.addEventListener('input', validateDefaultLimitInput);

    // Initial data load
    await loadInitialData();
    await refreshDecisionState();
    connectToBackground();
    chrome.storage.onChanged.addListener(handleStoredLimitsChanged);
    groupsListElement.addEventListener('focusout', handleGroupRowsFocusOut);
    await checkFirstRun();

    debugLog('Popup initialized');
});

// Load initial data for the popup
async function loadInitialData() {
    try {
        showMessage('Loading...', 'info');

        // Get current window
        const currentWindow = await chrome.windows.getCurrent();
        currentWindowId = currentWindow.id;

        // Load current tab count
        await updateTabCount();

        // Load current limits
        await loadLimits();

        // Load tab groups
        await loadTabGroups();

        flashMessage('Data loaded successfully', 'success', 2000);

    } catch (error) {
        safeErrorLog('Error loading initial data', error);
        showMessage('Error loading data', 'error');
    }
}

// Update the current tab count display
async function updateTabCount() {
    try {
        const tabs = await chrome.tabs.query({ windowId: currentWindowId });
        const tabCount = tabs.length;

        currentTabCountElement.textContent = tabCount;

        return tabCount;
    } catch (error) {
        safeErrorLog('Error updating tab count', error);
        currentTabCountElement.textContent = 'Error';
        return 0;
    }
}

// Load current limits from storage. `quiet` leaves the status message alone (a raise
// owns it while the view switches to the settings); the limit still shows "Error".
async function loadLimits({ quiet = false } = {}) {
    try {
        // Get current window limit
        const windowLimitKey = `tabLimit_${currentWindowId}`;
        const result = await chrome.storage.local.get([windowLimitKey, 'defaultTabLimit']);

        const currentLimit = result[windowLimitKey] || result.defaultTabLimit || 10;
        const defaultLimit = result.defaultTabLimit || 10;

        // Update display
        currentLimitElement.textContent = currentLimit;

        // Update input fields
        tabLimitInput.value = currentLimit;
        defaultLimitInput.value = defaultLimit;

    } catch (error) {
        safeErrorLog('Error loading limits', error);
        currentLimitElement.textContent = 'Error';
        if (!quiet) {
            showMessage('Error loading limits', 'error');
        }
    }
}

// Handle saving tab limit for current window
async function handleSaveTabLimit() {
    try {
        const limit = sanitizeNumericInput(tabLimitInput.value);

        if (!validateLimit(limit)) {
            showMessage('Please enter a valid limit (1-100)', 'error');
            return;
        }

        saveButton.disabled = true;
        showMessage('Saving...', 'info');

        // The background saves it, on the same queue as every other write of a limit
        const response = await send({ action: 'setWindowLimit', windowId: currentWindowId, limit });
        if (!response.success) {
            showMessage(response.error || 'Error saving tab limit', 'error');
            return;
        }

        // Update display
        currentLimitElement.textContent = limit;

        flashMessage('Tab limit saved successfully', 'success', 2000);

    } catch (error) {
        safeErrorLog('Error saving tab limit', error);
        showMessage('Error saving tab limit', 'error');
    } finally {
        saveButton.disabled = false;
    }
}

// Handle saving default limit for new windows
async function handleSaveDefaultLimit() {
    try {
        const limit = sanitizeNumericInput(defaultLimitInput.value);

        if (!validateLimit(limit)) {
            showMessage('Please enter a valid default limit (1-100)', 'error');
            return;
        }

        saveDefaultButton.disabled = true;
        showMessage('Saving default...', 'info');

        // The background saves it, on the same queue as every other write of a limit
        const response = await send({ action: 'setDefaultLimit', limit });
        if (!response.success) {
            showMessage(response.error || 'Error saving default limit', 'error');
            return;
        }

        flashMessage('Default limit saved successfully', 'success', 2000);

    } catch (error) {
        safeErrorLog('Error saving default limit', error);
        showMessage('Error saving default limit', 'error');
    } finally {
        saveDefaultButton.disabled = false;
    }
}

// Handle refresh button click
async function handleRefresh() {
    try {
        refreshButton.disabled = true;
        showMessage('Refreshing...', 'info');

        await loadInitialData();
            await checkFirstRun();

    } catch (error) {
        safeErrorLog('Error refreshing data', error);
        showMessage('Error refreshing data', 'error');
    } finally {
        refreshButton.disabled = false;
    }
}

// Handle opening settings page
function handleOpenSettings() {
    chrome.runtime.openOptionsPage();
}

// Check if this is the first run and show welcome message
async function checkFirstRun() {
    try {
        const result = await chrome.storage.local.get(['hasSeenWelcome']);
        
        if (!result.hasSeenWelcome) {
            // Show welcome message for first-time users
            welcomeNotice.style.display = 'block';
            
            // Mark as seen after a delay
            setTimeout(async () => {
                await chrome.storage.local.set({ hasSeenWelcome: true });
                
                // Hide welcome message after 10 seconds
                setTimeout(() => {
                    if (welcomeNotice) {
                        welcomeNotice.style.display = 'none';
                    }
                }, 10000);
            }, 1000);
        }
    } catch (error) {
        safeErrorLog('Error checking first run status', error);
    }
}

// Limits are whole numbers from 1 to 100, for windows and groups alike
const MIN_LIMIT = 1;
const MAX_LIMIT = 100;

// Parse the whole input value. Never rewrite it (1.5 must not become 15).
function sanitizeNumericInput(input) {
    return parseLimitInput(input, MIN_LIMIT, MAX_LIMIT) ?? NaN;
}

function validateLimit(limit) {
    return Number.isSafeInteger(limit) && limit >= MIN_LIMIT && limit <= MAX_LIMIT;
}

// Validate tab limit input
function validateTabLimitInput() {
    const value = sanitizeNumericInput(tabLimitInput.value);
    const isValid = validateLimit(value);

    saveButton.disabled = !isValid;

    if (tabLimitInput.value && !isValid) {
        tabLimitInput.style.borderColor = '#ea4335';
    } else {
        tabLimitInput.style.borderColor = '#dadce0';
    }
}

// Validate default limit input
function validateDefaultLimitInput() {
    const value = sanitizeNumericInput(defaultLimitInput.value);
    const isValid = validateLimit(value);

    saveDefaultButton.disabled = !isValid;

    if (defaultLimitInput.value && !isValid) {
        defaultLimitInput.style.borderColor = '#ea4335';
    } else {
        defaultLimitInput.style.borderColor = '#dadce0';
    }
}

// One timer clears a temporary message. Any new message cancels it, so an earlier
// timer (such as the one started when the popup opens) never erases a later result.
let messageTimer = null;
// Counts every change to the status message, so a late reply can tell whether its
// message is still the one shown (issue #3)
let statusVersion = 0;

// Show status message
function showMessage(message, type = 'info') {
    statusVersion += 1;
    clearTimeout(messageTimer);
    messageTimer = null;
    statusMessage.textContent = message;
    statusMessage.className = `status-message ${type}`;
}

// Show a message that clears itself after `ms`
function flashMessage(message, type, ms) {
    showMessage(message, type);
    messageTimer = setTimeout(() => clearMessage(), ms);
}

// Clear status message
function clearMessage() {
    statusVersion += 1;
    clearTimeout(messageTimer);
    messageTimer = null;
    statusMessage.textContent = '';
    statusMessage.className = 'status-message';
}

// Load and display tab groups
async function loadTabGroups() {
    try {
        // Get all tab groups in current window
        const groups = await chrome.tabGroups.query({ windowId: currentWindowId });

        // Get tabs to count per group
        const tabs = await chrome.tabs.query({ windowId: currentWindowId });

        // Count tabs per group
        const groupCounts = {};
        let ungroupedCount = 0;

        tabs.forEach(tab => {
            if (tab.groupId === -1) {
                ungroupedCount++;
            } else {
                groupCounts[tab.groupId] = (groupCounts[tab.groupId] || 0) + 1;
            }
        });

        await displayTabGroups(groups, groupCounts, ungroupedCount);

    } catch (error) {
        safeErrorLog('Error loading tab groups', error);
        groupsListElement.innerHTML = '<div class="no-groups">Error loading groups</div>';
    }
}

// Display tab groups in the popup
async function displayTabGroups(groups, groupCounts, ungroupedCount) {
    try {
        if (groups.length === 0 && ungroupedCount === 0) {
            groupsListElement.innerHTML = '<div class="no-groups">No tabs found</div>';
            return;
        }

        let html = '';

        // Add ungrouped tabs if any
        if (ungroupedCount > 0) {
            const ungroupedLimit = await getGroupLimitLocal(-1);
            html += createGroupItemHTML(-1, 'Ungrouped Tabs', '#888888', ungroupedCount, ungroupedLimit);
        }

        // Add grouped tabs
        for (const group of groups) {
            const count = groupCounts[group.id] || 0;
            const limit = await getGroupLimitLocal(group.id);
            const color = getGroupColor(group.color);
            const title = group.title || `Group ${group.id}`;

            html += createGroupItemHTML(group.id, title, color, count, limit);
        }

        groupsListElement.innerHTML = html;

        // Apply colors to group-color elements (CSP-compliant)
        document.querySelectorAll('.group-color[data-color]').forEach(el => {
            el.style.backgroundColor = el.dataset.color;
        });
        
        // Add event listeners to save buttons
        setupGroupEventListeners();

    } catch (error) {
        safeErrorLog('Error displaying tab groups', error);
        groupsListElement.innerHTML = '<div class="no-groups">Error displaying groups</div>';
    }
}

// Create HTML for a group item
function createGroupItemHTML(groupId, title, color, count, limit) {
    const safeTitle = escapeHtml(title);
    // Everything but the title is a number or a fixed color; coerce so that nothing
    // stored or reported can ever add markup to an attribute
    groupId = Number(groupId);
    count = Number(count);
    limit = Number(limit);
    color = escapeHtml(color);
    const inputId = `group-${groupId}`;

    return `
        <div class="group-item" data-group-id="${groupId}">
            <div class="group-info">
                <div class="group-name">
                    <div class="group-color" data-color="${color}"></div>
                    ${safeTitle}
                </div>
                <div class="group-count">${count} tab${count !== 1 ? 's' : ''}</div>
            </div>
            <input type="number" class="group-limit-input" id="${inputId}"
                   value="${limit}" min="1" max="100" data-group-id="${groupId}">
            <button class="group-save-btn" data-group-id="${groupId}">Save</button>
        </div>
    `;
}

// The limit that applies to a group now. A group's custom limit is stored by group
// ID under the current session tag (utils/group-overrides.js), so it follows the
// group between windows; the ungrouped limit belongs to this window.
async function getGroupLimitLocal(groupId) {
    try {
        const local = await chrome.storage.local.get(null);
        const stored =
            groupId === -1
                ? local[`groupLimit_${currentWindowId}_ungrouped`]
                : groupLimitsPaused
                  ? undefined
                  : groupOverridesOf(local)[groupId];

        // Only a whole number in range is ever shown; anything else falls back
        const asLimit = (value) => (Number.isInteger(value) && value >= 1 && value <= 100 ? value : null);
        return asLimit(stored) ?? asLimit(local.defaultTabLimit) ?? 10;
    } catch (error) {
        return 10;
    }
}

// A limit changed (saved here, in another window's popup, or by the options page):
// show the limits that apply now. A group row being edited is left alone.
function handleStoredLimitsChanged(changes, area) {
    if (area !== 'local') {
        return;
    }
    const relevant = Object.keys(changes).some(
        (key) => key === 'defaultTabLimit' || key === 'groupLimitSession' || key.startsWith('groupLimit_') || key.startsWith('groupOverride_')
    );
    if (relevant) {
        refreshGroupList();
    }
}

const isGroupInput = (element) => Boolean(element?.classList?.contains('group-limit-input'));
const isInGroupRow = (element) => isGroupInput(element) || Boolean(element?.classList?.contains('group-save-btn'));

// Show the limits that apply now, unless a group row is in use (a limit being typed,
// or its Save button about to be clicked): then wait until the focus leaves the rows
function refreshGroupList() {
    if (isInGroupRow(document.activeElement)) {
        groupListStale = true;
        return;
    }
    groupListStale = false;
    loadTabGroups();
}

// The focus left a group row. Moving to another row's input or Save button keeps
// the wait: re-rendering then would drop the click or the value being typed.
function handleGroupRowsFocusOut(event) {
    if (groupListStale && !isInGroupRow(event.relatedTarget)) {
        groupListStale = false;
        loadTabGroups();
    }
}

// Set up event listeners for group controls
function setupGroupEventListeners() {
    // Save buttons
    const saveButtons = document.querySelectorAll('.group-save-btn');
    saveButtons.forEach(button => {
        button.addEventListener('click', () => {
            const groupId = parseInt(button.dataset.groupId);
            handleSaveGroupLimit(groupId);
        });
    });

    // Input validation
    const inputs = document.querySelectorAll('.group-limit-input');
    inputs.forEach(input => {
        input.addEventListener('input', () => {
            const groupId = parseInt(input.dataset.groupId);
            validateGroupInput(groupId);
        });

        input.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') {
                const groupId = parseInt(input.dataset.groupId);
                handleSaveGroupLimit(groupId);
            }
        });
    });
}

// Handle saving group limit
async function handleSaveGroupLimit(groupId) {
    try {
        const input = document.getElementById(`group-${groupId}`);
        const button = document.querySelector(`[data-group-id="${groupId}"].group-save-btn`);

        const limit = sanitizeNumericInput(input.value);

        if (!validateLimit(limit)) {
            showMessage('Please enter a valid limit (1-100)', 'error');
            return;
        }

        button.disabled = true;
        button.textContent = 'Saving...';

        // The background saves it, on the same queue as everything else that writes
        // group limits. On a failure the typed value stays in the input.
        const response = await send({ action: 'setGroupLimit', windowId: currentWindowId, groupId, limit });
        if (!response.success) {
            showMessage(response.error || 'Error saving group limit', 'error');
            return;
        }

        flashMessage('Group limit saved', 'success', 1500);

    } catch (error) {
        safeErrorLog('Error saving group limit', error);
        showMessage('Error saving group limit', 'error');
    } finally {
        const button = document.querySelector(`[data-group-id="${groupId}"].group-save-btn`);
        if (button) {
            button.disabled = false;
            button.textContent = 'Save';
        }
    }
}

// Validate group input
function validateGroupInput(groupId) {
    const input = document.getElementById(`group-${groupId}`);
    const button = document.querySelector(`[data-group-id="${groupId}"].group-save-btn`);

    const value = sanitizeNumericInput(input.value);
    const isValid = validateLimit(value);

    if (button) {
        button.disabled = !isValid;
    }

    if (input.value && !isValid) {
        input.style.borderColor = '#ea4335';
    } else {
        input.style.borderColor = '#dadce0';
    }
}

// Get Chrome tab group color mapping
function getGroupColor(chromeColor) {
    const colorMap = {
        'grey': '#5f6368',
        'blue': '#1a73e8',
        'red': '#d93025',
        'yellow': '#fbbc04',
        'green': '#34a853',
        'pink': '#e91e63',
        'purple': '#9c27b0',
        'cyan': '#00bcd4',
        'orange': '#ff9800'
    };

    return colorMap[chromeColor] || '#5f6368';
}

// Handle keyboard shortcuts
document.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
        if (document.activeElement === tabLimitInput) {
            handleSaveTabLimit();
        } else if (document.activeElement === defaultLimitInput) {
            handleSaveDefaultLimit();
        }
    }
});

// ----------------------------------------------------------------------------
// Decision view: what to do when a window is over a limit (docs/review.md plan §6)
// ----------------------------------------------------------------------------

let decisionState = null; // latest getState response
const selectedTabIds = new Set();
let port = null;

// Send a command to the background and always return a response object.
// B-07: callers check `success`; nothing is cleared on a rejection.
async function send(request) {
    try {
        const response = await chrome.runtime.sendMessage(request);
        return response && typeof response === 'object' ? response : { success: false, error: 'No response from the extension' };
    } catch (error) {
        safeErrorLog('Error sending message', error);
        return { success: false, error: 'Could not reach the extension' };
    }
}

// Build an element without ever touching innerHTML (titles come from web pages)
function h(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
        if (key === 'className') {
            node.className = value;
        } else if (key === 'text') {
            node.textContent = value;
        } else if (key === 'disabled' || key === 'checked' || key === 'hidden') {
            node[key] = value;
        } else if (key.startsWith('on')) {
            node.addEventListener(key.slice(2).toLowerCase(), value);
        } else {
            node.setAttribute(key, value);
        }
    }
    for (const child of children) {
        node.appendChild(child);
    }
    return node;
}

function byId(id) {
    return document.getElementById(id);
}

function setupDecisionListeners() {
    byId('startEnforcingButton').addEventListener('click', handleStartEnforcing);
    byId('closeSelectedButton').addEventListener('click', handleCloseSelected);
    byId('closePendingButton').addEventListener('click', handleClosePending);
    byId('keepTheseButton').addEventListener('click', handleKeepThese);
    byId('decideLaterButton').addEventListener('click', () => window.close());
}

// Keep a port open so the background can tell us when anything changed
function connectToBackground() {
    try {
        port = chrome.runtime.connect({ name: 'popup' });
        port.onMessage.addListener(handleBackgroundPush);
    } catch (error) {
        safeErrorLog('Error connecting to the background', error);
    }
}

function noteGroupLimitsPaused(paused) {
    if (typeof paused === 'boolean' && paused !== groupLimitsPaused) {
        groupLimitsPaused = paused;
        refreshGroupList();
    }
}

function handleBackgroundPush(message) {
    if (message?.type === 'groupLimits') {
        noteGroupLimitsPaused(message.paused);
        return;
    }
    if (message?.type !== 'state') {
        return;
    }
    noteGroupLimitsPaused(message.groupLimitsPaused);
    if (!decisionState) {
        return;
    }
    // The operation shown and the one pushed: the same only if both its ID and its
    // revision match. A new operation can reuse the old one's revision number.
    const shown = decisionState.operation;
    const pushedRevision = message.revisions?.[currentWindowId] ?? null;
    const pushedOp = message.opIds?.[currentWindowId] ?? null;
    const changed =
        message.startupMode !== decisionState.startupMode || pushedRevision !== (shown?.revision ?? null) || pushedOp !== (shown?.opId ?? null);
    // The background pushes every window's state, so a change elsewhere repeats this
    // window's last announcement. A refresh requested since that announcement arrived
    // already covers a repeat: the newest refresh, while it is still pending (an older
    // one can never be applied), or a raise's recheck to come.
    const latestPending = latestRefreshPending();
    const announced = `${message.startupMode}|${pushedOp}|${pushedRevision}`;
    const repeat = announced === lastAnnounced;
    lastAnnounced = announced;
    if (repeat && (latestPending || raiseInFlight)) {
        return;
    }
    // A push gets a refresh of its own when it differs from what is shown; when the newest
    // refresh is pending, since its reply may describe the state from before this
    // announcement (a decision that opened and closed again); and when the last refresh
    // failed, since what is shown has not been confirmed (issue #3).
    if (changed || latestPending || !viewVerified) {
        if (raiseInFlight) {
            refreshWanted = true; // the raise refreshes once it has its result (issue #3)
        } else {
            refreshDecisionState(); // clears the selection
        }
    }
}

// Each refresh takes a number, and only the newest one requested is applied. An older
// reply that arrives late is dropped, success or failure. `quiet` returns the error
// instead of showing it, for a caller that owns the status message (a raise).
let refreshSeq = 0;
// The newest refresh still waiting for its reply, or null. A raise's start supersedes it.
let pendingRefreshSeq = null;
const latestRefreshPending = () => pendingRefreshSeq !== null && pendingRefreshSeq === refreshSeq;
// False while the newest refresh to answer has failed: what is shown is then unconfirmed
let viewVerified = true;
// This window's state as last announced by a push: "startupMode|opId|revision"
let lastAnnounced = null;

async function refreshDecisionState({ quiet = false } = {}) {
    const seq = ++refreshSeq;
    pendingRefreshSeq = seq;
    const response = await send({ action: 'getState', windowId: currentWindowId });
    if (pendingRefreshSeq === seq) {
        pendingRefreshSeq = null;
    }
    if (seq !== refreshSeq) {
        return { ok: false, superseded: true };
    }
    viewVerified = Boolean(response.success);
    // A finished raise whose message is still the one shown: whichever refresh answers
    // next brings that message up to date, and keeps its own reads quiet. If it fails,
    // the message keeps the save's outcome and says the tabs could not be rechecked.
    const raiseOwnsStatus = !raiseInFlight && raiseResult !== null && raiseResult.version === statusVersion;
    if (!response.success) {
        const error = response.error || 'Error loading tab limits';
        if (raiseOwnsStatus) {
            showRaiseResult(raiseResult, false);
        } else if (!quiet) {
            showMessage(error, 'error');
        }
        return { ok: false, error };
    }
    applyDecisionState(response, { quiet: quiet || raiseOwnsStatus });
    if (raiseOwnsStatus) {
        showRaiseResult(raiseResult, true);
    }
    return { ok: true };
}

// `quiet`: the caller owns the status message, so loading the settings view doesn't
// write to it either
function applyDecisionState(state, { quiet = false } = {}) {
    const previous = decisionState?.operation;
    decisionState = state;
    noteGroupLimitsPaused(state.groupLimitsPaused);
    if (!state.operation || !previous || previous.opId !== state.operation.opId || previous.revision !== state.operation.revision) {
        selectedTabIds.clear(); // the tabs changed under the selection
    }

    renderStartEnforcing(state);
    const decisionView = byId('decisionView');
    const settingsView = byId('settingsView');
    const wasDeciding = !decisionView.hidden;
    if (state.operation) {
        renderDecision(state.operation);
        decisionView.hidden = false;
        settingsView.hidden = true;
    } else {
        dropRaiseRows();
        decisionView.hidden = true;
        settingsView.hidden = false;
        if (wasDeciding) {
            refreshSettingsView({ quiet });
        }
    }
}

// The settings view was hidden while the decision was open: show what applies now.
// While a raise owns the status message, a failure here doesn't replace it.
function refreshSettingsView({ quiet = false } = {}) {
    updateTabCount();
    loadLimits({ quiet });
    refreshGroupList();
}

// "Start enforcing now" (D4): shown in both views while startup mode is on
function renderStartEnforcing(state) {
    byId('startEnforcingSection').hidden = !state.startupMode;
    byId('startEnforcingNote').hidden = !(state.startupMode && state.startupOperations > 0);
}

function plural(count, word) {
    return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function describeConstraint(constraint) {
    const name = constraint.scope === 'window' ? 'Window' : constraint.title;
    return `${name}: ${constraint.excess} over (limit ${constraint.limit})`;
}

function renderDecision(operation) {
    byId('decisionTitle').textContent =
        operation.kind === 'startup' ? 'Tabs left over from the last browser start' : 'Tab limit reached';

    renderConstraints(operation);

    const rejected = byId('rejectedNotice');
    rejected.hidden = operation.rejectedCount === 0;
    rejected.textContent = `${plural(operation.rejectedCount, 'new tab')} ${operation.rejectedCount === 1 ? 'was' : 'were'} closed. Decide here before opening more.`;

    byId('decisionHint').textContent =
        operation.kind === 'startup'
            ? 'Nothing is closed automatically. Keep these tabs, choose which to close, or raise a limit.'
            : 'Choose tabs to close, close the new tabs, or raise a limit. Tabs you have open close only when you confirm.';

    byId('tabChoiceList').replaceChildren(
        ...operation.tabs.map((tab) => {
            const checkbox = h('input', { type: 'checkbox', checked: selectedTabIds.has(tab.id) });
            checkbox.addEventListener('change', () => handleTabToggled(tab.id, checkbox.checked));
            const children = [checkbox, h('span', { className: 'tab-choice-title', text: tab.title || 'Untitled' })];
            if (tab.status === 'pending' || tab.status === 'moved') {
                children.push(h('span', { className: `tab-choice-tag ${tab.status}`, text: tab.status === 'pending' ? 'New' : 'Moved' }));
            }
            return h('li', {}, h('label', {}, ...children));
        })
    );

    const closePending = byId('closePendingButton');
    closePending.hidden = operation.pendingCount === 0 || !operation.canClosePending;
    closePending.textContent = `Close the ${plural(operation.pendingCount, 'new tab')}`;
    byId('closePendingNote').hidden = !(operation.pendingCount > 0 && !operation.canClosePending);
    byId('keepTheseButton').hidden = !operation.canKeep;

    updateSelectionSummary();
}

function handleTabToggled(tabId, checked) {
    if (checked) {
        selectedTabIds.add(tabId);
    } else {
        selectedTabIds.delete(tabId);
    }
    updateSelectionSummary();
}

function updateSelectionSummary() {
    const operation = decisionState?.operation;
    if (!operation) {
        return;
    }
    const needs = remainingNeeds(operation.constraints, operation.tabs, selectedTabIds);
    const stillNeeded = needs.filter((entry) => entry.need > 0);
    byId('selectionSummary').textContent =
        stillNeeded.length === 0
            ? `${selectedTabIds.size} selected.`
            : `${selectedTabIds.size} selected. ${stillNeeded.map((entry) => {
                  const constraint = operation.constraints.find((c) => c.id === entry.id);
                  return `${describeConstraint({ ...constraint, excess: entry.need }).replace(' over', ' more to close')}`;
              }).join('; ')}.`;
    byId('closeSelectedButton').disabled = !canCloseSelection(operation.constraints, operation.tabs, selectedTabIds);
}

// Run a decision command. On rejection nothing is discarded: show the reason
// and refresh so the user can choose again (B-07).
async function runDecision(request, successMessage) {
    const operation = decisionState?.operation;
    if (!operation) {
        return;
    }
    const response = await send({ ...request, windowId: currentWindowId, opId: operation.opId, revision: operation.revision });
    if (!response.success) {
        showMessage(response.error || 'That did not work', 'error');
        await refreshDecisionState();
        return;
    }
    showMessage(successMessage, 'success');
    await refreshDecisionState();
    if (!decisionState?.operation) {
        window.close(); // resolved
    }
}

function handleCloseSelected() {
    return runDecision({ action: 'closeSelected', tabIds: [...selectedTabIds] }, 'Tabs closed');
}

function handleClosePending() {
    return runDecision({ action: 'closePending' }, 'New tabs closed');
}

function handleKeepThese() {
    return runDecision({ action: 'keepThese' }, 'Tabs kept');
}

async function handleStartEnforcing() {
    const response = await send({ action: 'startEnforcing' });
    if (!response.success) {
        showMessage(response.error || 'Could not start enforcing', 'error');
        await refreshDecisionState();
        return;
    }
    showMessage('Limits are now enforced for new tabs', 'success');
    await refreshDecisionState();
}

// ----------------------------------------------------------------------------
// Raising an exceeded limit from the decision view (issue #3)
// ----------------------------------------------------------------------------

// One row per exceeded limit: its description, a field for the new limit and a Raise
// button. Rows belong to one operation: within it, a new revision updates them in
// place, so the field keeps its node, focus and typed value; a new operation (or none)
// drops them.
const raiseRows = new Map(); // constraint id -> row
let raiseRowsOpId = null;

// One raise at a time per popup. While it runs, pushes only note that a refresh is
// wanted, and the raise owns the status message through its save and recheck.
let raiseInFlight = false;
let refreshWanted = false;
const MAX_FOLLOW_UPS = 3;

function scopeName(constraint) {
    return constraint.scope === 'window' ? 'the window' : constraint.title;
}

function dropRaiseRows() {
    raiseRows.clear();
    raiseRowsOpId = null;
    byId('constraintList').replaceChildren();
}

function renderConstraints(operation) {
    if (raiseRowsOpId !== operation.opId) {
        dropRaiseRows();
        raiseRowsOpId = operation.opId;
    }
    const list = byId('constraintList');
    const current = new Set(operation.constraints.map((constraint) => constraint.id));
    for (const [id, row] of raiseRows) {
        if (!current.has(id)) {
            row.li.remove();
            raiseRows.delete(id);
        }
    }
    for (const constraint of operation.constraints) {
        let row = raiseRows.get(constraint.id);
        if (!row) {
            row = createRaiseRow(constraint.id);
            raiseRows.set(constraint.id, row);
            list.appendChild(row.li);
        }
        updateRaiseRow(row, constraint);
    }
}

function createRaiseRow(constraintId) {
    const text = h('span', { className: 'constraint-text' });
    const input = h('input', { type: 'number', className: 'raise-input', max: String(MAX_LIMIT) });
    const button = h('button', { className: 'raise-btn', text: 'Raise' });
    const atMaximum = h('span', { className: 'constraint-note', text: '(already at the maximum)', hidden: true });
    const row = { li: h('li', { className: 'constraint-row' }, text, input, button, atMaximum), text, input, button, atMaximum, edited: false, edits: 0, constraint: null };

    input.addEventListener('input', () => {
        row.edited = true;
        row.edits += 1;
        updateRaiseButton(row);
    });
    input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            handleRaiseLimit(constraintId);
        }
    });
    button.addEventListener('click', () => handleRaiseLimit(constraintId));
    return row;
}

function updateRaiseRow(row, constraint) {
    row.constraint = constraint;
    row.text.textContent = describeConstraint(constraint);
    const canRaise = constraint.limit < MAX_LIMIT;
    row.input.hidden = !canRaise;
    row.button.hidden = !canRaise;
    row.atMaximum.hidden = canRaise;
    row.input.setAttribute('min', String(Math.min(constraint.limit + 1, MAX_LIMIT)));
    row.input.setAttribute('aria-label', `New limit for ${scopeName(constraint)}`);
    if (!row.edited) {
        // The value that makes these tabs fit, as far as a limit can go
        row.input.value = String(Math.min(constraint.count, MAX_LIMIT));
    }
    updateRaiseButton(row);
}

// The typed limit if it is a whole number above the current limit and at most 100
function raiseValue(row) {
    const value = parseLimitInput(row.input.value, MIN_LIMIT, MAX_LIMIT);
    return value !== null && row.constraint && value > row.constraint.limit ? value : null;
}

function updateRaiseButton(row) {
    row.button.disabled = raiseInFlight || raiseValue(row) === null;
}

function updateRaiseButtons() {
    for (const row of raiseRows.values()) {
        updateRaiseButton(row);
    }
}

// The latest raise's result: { outcome, saved, version }. `version` is the status
// version of its message, so a later refresh can tell whether it is still shown.
let raiseResult = null;

// The raise's message: its outcome, then what is left from the latest state applied,
// or that no recheck succeeded
function showRaiseResult(result, rechecked) {
    const { outcome, saved } = result;
    if (!rechecked) {
        showMessage(`${outcome}. The tabs could not be rechecked; reopen the popup to see what is still over.`, saved ? 'info' : 'error');
    } else {
        const constraints = decisionState?.operation?.constraints ?? [];
        const remaining = constraints.length === 0 ? '; all tabs fit.' : `. Still over: ${constraints.map(describeConstraint).join('; ')}.`;
        showMessage(`${outcome}${remaining}`, saved ? 'success' : 'error');
    }
    result.version = statusVersion;
}

async function handleRaiseLimit(constraintId) {
    if (raiseInFlight) {
        return; // one raise at a time, including by Enter
    }
    const row = raiseRows.get(constraintId);
    const constraint = decisionState?.operation?.constraints.find((c) => c.id === constraintId);
    if (!row || !constraint) {
        return;
    }
    row.constraint = constraint;
    const limit = raiseValue(row);
    if (limit === null) {
        showMessage(`Enter a whole number from ${Math.min(constraint.limit + 1, MAX_LIMIT)} to ${MAX_LIMIT}`, 'error');
        return;
    }

    raiseInFlight = true;
    raiseResult = null;
    refreshSeq += 1; // a refresh already in flight is superseded: its reply can't take over
    refreshWanted = false;
    updateRaiseButtons();
    row.button.textContent = 'Saving…';
    showMessage('Saving…', 'info');

    const request =
        constraint.scope === 'window'
            ? { action: 'raiseLimit', windowId: currentWindowId, scope: 'window', limit }
            : { action: 'raiseLimit', windowId: currentWindowId, scope: 'group', groupId: constraint.groupId, limit };
    const editsAtSubmit = row.edits;
    const response = await send(request);
    const result = {
        outcome: response.success ? `Limit raised to ${limit}` : response.error || 'The limit could not be raised',
        saved: Boolean(response.success),
        version: -1
    };
    raiseResult = result;
    if (response.success && row.edits === editsAtSubmit) {
        // The field suggests a value for the new state again, unless something new was
        // typed while the raise was saving
        row.edited = false;
    }

    // Recheck, then follow up on pushes that arrived meanwhile. A failed recheck covers
    // none of them, so it counts as wanting another.
    let rechecked = false;
    let followUps = 0;
    do {
        refreshWanted = false;
        const refresh = await refreshDecisionState({ quiet: true });
        if (refresh.ok) {
            rechecked = true;
        } else {
            refreshWanted = true;
        }
        showRaiseResult(result, rechecked);
    } while (refreshWanted && followUps++ < MAX_FOLLOW_UPS);

    raiseInFlight = false;
    row.button.textContent = 'Raise';
    updateRaiseButtons();
    if (refreshWanted) {
        // Out of follow-ups: the controls are released, and one more quiet refresh
        // applies the newest state. That refresh, or any that supersedes it, brings the
        // raise's message up to date while it is still the one shown (see
        // refreshDecisionState); a message shown since then is left alone.
        refreshWanted = false;
        refreshDecisionState({ quiet: true });
    }
}
