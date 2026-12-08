// Export/Import utility functions for Tab Limiter extension

// A group's custom limit is stored as groupOverride_<tag>_<groupId>, and only entries
// under the current session tag (groupLimitSession, "0" when missing) apply. The key
// format is owned by utils/group-overrides.js; this classic script (loaded before the
// options module) can't import it, so it repeats the two rules it needs.
function sessionTagOf(allData) {
    const tag = allData.groupLimitSession;
    return typeof tag === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(tag) ? tag : '0';
}

function parseGroupOverrideKey(key) {
    const match = /^groupOverride_([A-Za-z0-9-]{1,64})_(\d{1,15})$/.exec(key);
    return match ? { tag: match[1], groupId: Number(match[2]) } : null;
}

// A group's limit in the old window-keyed format (groupLimit_<windowId>_<groupId>) is
// never applied: it is adopted at a worker start or removed. One left behind by a
// failed cleanup is not exported or counted. groupLimit_<windowId>_ungrouped still is.
const isLegacyGroupKey = (key) => /^groupLimit_\d{1,15}_\d{1,15}$/.test(key);

// Debug logging configuration
const EXPORT_DEBUG_MODE = false;

function debugLog(...args) {
    if (EXPORT_DEBUG_MODE) {
        console.log('[Tab Limiter Export/Import]', ...args);
    }
}

// Privacy-focused error handling
function safeErrorLog(message, error) {
    if (EXPORT_DEBUG_MODE) {
        console.error(message, error?.name || 'Unknown error');
    } else {
        console.error(message);
    }
}

// Export all extension settings to a JSON object
async function exportSettings() {
    try {
        debugLog('Starting settings export...');
        
        // Get all storage data
        const allData = await chrome.storage.local.get(null);
        
        // Organize data by type with privacy protection
        const exportData = {
            version: '1.0.0',
            exportDate: 'Privacy Protected', // Remove date/time entirely for privacy
            settings: {
                defaultTabLimit: allData.defaultTabLimit || 10,
                maxPendingPerWindow: validateMaxPending(allData.maxPendingPerWindow) ? allData.maxPendingPerWindow : 5,
                windowLimits: {},
                groupLimits: {}
            },
            metadata: {
                totalWindows: 0,
                totalGroups: 0,
                totalCustomLimits: 0
            }
        };
        
        let groupCount = 0;
        let customLimitCount = 0;
        
        // Create anonymization maps for privacy protection
        const windowIdMap = new Map();
        const groupIdMap = new Map();

        // One allocator per map, based only on the map's size, so aliases are
        // unique no matter which storage keys are processed first.
        const aliasFor = (map, realId, prefix) => {
            if (!map.has(realId)) {
                map.set(realId, `${prefix}_${map.size + 1}`);
            }
            return map.get(realId);
        };
        
        // A group's custom limit applies only under the current session tag
        const tag = sessionTagOf(allData);

        // Process all storage keys with ID anonymization
        for (const [key, value] of Object.entries(allData)) {
            const override = parseGroupOverrideKey(key);
            if (override) {
                // A group's custom limit (stored by group ID, no window): anonymize the
                // group ID. Entries from an earlier browser session no longer apply.
                if (override.tag === tag) {
                    exportData.settings.groupLimits[`groupLimit_${aliasFor(groupIdMap, String(override.groupId), 'group')}`] = value;
                    groupCount++;
                    customLimitCount++;
                }
                continue;
            }
            if (key.startsWith('tabLimit_')) {
                // Window-specific tab limits - anonymize window ID
                const realWindowId = key.replace('tabLimit_', '');
                
                const anonymizedWindowId = aliasFor(windowIdMap, realWindowId, 'window');

                exportData.settings.windowLimits[anonymizedWindowId] = value;
                customLimitCount++;
            } else if (key.startsWith('groupLimit_') && !isLegacyGroupKey(key)) {
                // The window's limit for ungrouped tabs - anonymize the window ID
                const parts = key.split('_');
                if (parts.length >= 3) {
                    const realWindowId = parts[1];
                    const realGroupId = parts.slice(2).join('_');
                    
                    const anonymizedKey = `groupLimit_${aliasFor(windowIdMap, realWindowId, 'window')}_${aliasFor(groupIdMap, realGroupId, 'group')}`;
                    exportData.settings.groupLimits[anonymizedKey] = value;
                    groupCount++;
                    customLimitCount++;
                }
            }
        }
        
        // Update metadata
        exportData.metadata.totalWindows = windowIdMap.size;
        exportData.metadata.totalGroups = groupCount;
        exportData.metadata.totalCustomLimits = customLimitCount;
        
        debugLog('Export completed successfully');
        
        return exportData;
        
    } catch (error) {
        safeErrorLog('Error exporting settings', error);
        throw new Error('Failed to export settings');
    }
}

// Write settings through the background (issue #3). Import and reset run there, on the
// queue every write of a limit goes through, so a raise from the popup can never
// interleave with them. In `replace` mode the background makes storage.local hold
// exactly `settings`, writing the new values (and a new session tag, so no custom
// group limit from before can apply again, plan R6) before removing the old keys, so
// a failed write never loses anything. In `merge` mode it writes only the given keys.
// Throws the background's error, so the caller can show it.
async function writeSettingsThroughBackground(mode, settings) {
    let response;
    try {
        response = await chrome.runtime.sendMessage({ action: 'replaceSettings', mode, settings });
    } catch (error) {
        throw new Error('Could not reach the extension');
    }
    if (!response || typeof response !== 'object') {
        throw new Error('Could not reach the extension');
    }
    if (!response.success) {
        throw new Error(response.error || 'The settings could not be saved');
    }
}

// Import settings from a JSON object
async function importSettings(importData, options = {}) {
    try {
        debugLog('Starting settings import...');
        
        // Validate import data structure
        const validation = validateImportData(importData);
        if (!validation.valid) {
            throw new Error(`Invalid import data: ${validation.error}`);
        }
        
        const { replaceExisting = true, mergeLimits = false } = options;
        
        // Prepare data for storage
        const storageData = {};
        
        // Default tab limit
        if (importData.settings.defaultTabLimit) {
            storageData.defaultTabLimit = importData.settings.defaultTabLimit;
        }
        
        // Pending-tab cap
        if (importData.settings.maxPendingPerWindow !== undefined) {
            storageData.maxPendingPerWindow = importData.settings.maxPendingPerWindow;
        }

        // When merging (or not replacing), existing keys are kept because
        // the background writes only the keys it is given;
        // imported values overwrite matching existing keys.

        // Privacy Notice: Window and group-specific limits are not imported
        // to protect user privacy. Only the default limit is restored.
        // Users can manually reconfigure window/group-specific limits if needed.
        
        // Skip importing window-specific limits for privacy protection
        let skippedWindowLimits = 0;
        let skippedGroupLimits = 0;
        
        if (importData.settings.windowLimits) {
            skippedWindowLimits = Object.keys(importData.settings.windowLimits).length;
        }
        
        if (importData.settings.groupLimits) {
            skippedGroupLimits = Object.keys(importData.settings.groupLimits).length;
        }
        
        // When replacing, the background saves the imported data first and removes
        // what is left afterwards, so a failed write never leaves the user with no settings.
        await writeSettingsThroughBackground(replaceExisting && !mergeLimits ? 'replace' : 'merge', storageData);
        
        debugLog('Import completed successfully');
        
        return {
            success: true,
            imported: {
                defaultLimit: !!importData.settings.defaultTabLimit,
                windowLimits: 0, // Privacy protected - not imported
                groupLimits: 0   // Privacy protected - not imported
            },
            privacyNotice: {
                skippedWindowLimits,
                skippedGroupLimits,
                message: 'Window and group-specific limits were not imported to protect your privacy. Only the default limit was restored.'
            }
        };
        
    } catch (error) {
        safeErrorLog('Error importing settings', error);
        throw error;
    }
}

// Validate import data structure
function validateImportData(data) {
    try {
        // Check basic structure
        if (!data || typeof data !== 'object') {
            return { valid: false, error: 'Data must be an object' };
        }
        
        if (!data.settings || typeof data.settings !== 'object') {
            return { valid: false, error: 'Missing or invalid settings object' };
        }
        
        // Check version compatibility
        if (data.version && typeof data.version === 'string') {
            const version = data.version.split('.').map(Number);
            const currentVersion = [1, 0, 0]; // Current extension version
            
            if (version[0] > currentVersion[0]) {
                return { valid: false, error: 'Import data is from a newer version' };
            }
        }
        
        // Validate default limit if present
        if (data.settings.defaultTabLimit !== undefined) {
            if (!validateLimit(data.settings.defaultTabLimit)) {
                return { valid: false, error: 'Invalid default tab limit' };
            }
        }
        
        // Validate the pending-tab cap if present
        if (data.settings.maxPendingPerWindow !== undefined) {
            if (!validateMaxPending(data.settings.maxPendingPerWindow)) {
                return { valid: false, error: 'Invalid pending tab limit' };
            }
        }

        // Validate window limits if present
        if (data.settings.windowLimits) {
            if (typeof data.settings.windowLimits !== 'object') {
                return { valid: false, error: 'Invalid window limits format' };
            }
            
            for (const [windowId, limit] of Object.entries(data.settings.windowLimits)) {
                if (!validateWindowId(windowId) || !validateLimit(limit)) {
                    return { valid: false, error: `Invalid window limit configuration` };
                }
            }
        }
        
        // Validate group limits if present
        if (data.settings.groupLimits) {
            if (typeof data.settings.groupLimits !== 'object') {
                return { valid: false, error: 'Invalid group limits format' };
            }
            
            for (const [groupKey, limit] of Object.entries(data.settings.groupLimits)) {
                if (!validateGroupKey(groupKey) || !validateLimit(limit)) {
                    return { valid: false, error: `Invalid group limit configuration` };
                }
            }
        }
        
        return { valid: true };
        
    } catch (error) {
        return { valid: false, error: 'Failed to validate import data' };
    }
}

// Validate a tab limit value
function validateLimit(limit) {
    return Number.isSafeInteger(limit) && limit >= 1 && limit <= 100;
}

// Validate the pending-tab cap (1-10)
function validateMaxPending(value) {
    return Number.isSafeInteger(value) && value >= 1 && value <= 10;
}

// Validate window ID format to prevent injection
function validateWindowId(windowId) {
    // Window IDs should be numeric strings or safe identifiers
    if (typeof windowId !== 'string') return false;
    
    // Prevent prototype pollution
    if (windowId === '__proto__' || windowId === 'constructor' || windowId === 'prototype') {
        return false;
    }
    
    // Allow only alphanumeric characters, dashes, and underscores
    const validPattern = /^[a-zA-Z0-9_-]+$/;
    return validPattern.test(windowId) && windowId.length <= 50;
}

// Validate group key format to prevent injection
function validateGroupKey(groupKey) {
    if (typeof groupKey !== 'string') return false;
    
    // Prevent prototype pollution
    if (groupKey === '__proto__' || groupKey === 'constructor' || groupKey === 'prototype') {
        return false;
    }
    
    // Must start with 'groupLimit_' and contain valid characters
    if (!groupKey.startsWith('groupLimit_')) return false;
    
    const validPattern = /^groupLimit_[a-zA-Z0-9_-]+$/;
    return validPattern.test(groupKey) && groupKey.length <= 100;
}

// Get current settings summary for display
async function getCurrentSettingsSummary() {
    try {
        const allData = await chrome.storage.local.get(null);
        
        const summary = {
            defaultLimit: allData.defaultTabLimit || 10,
            windowLimits: 0,
            groupLimits: 0,
            totalCustomSettings: 0
        };
        
        // Count different types of settings
        const tag = sessionTagOf(allData);
        for (const key of Object.keys(allData)) {
            if (parseGroupOverrideKey(key)?.tag === tag) {
                summary.groupLimits++;
                summary.totalCustomSettings++;
            } else if (key.startsWith('tabLimit_')) {
                summary.windowLimits++;
                summary.totalCustomSettings++;
            } else if (key.startsWith('groupLimit_') && !isLegacyGroupKey(key)) {
                summary.groupLimits++;
                summary.totalCustomSettings++;
            }
        }
        
        return summary;
        
    } catch (error) {
        safeErrorLog('Error getting settings summary', error);
        return {
            defaultLimit: 10,
            windowLimits: 0,
            groupLimits: 0,
            totalCustomSettings: 0
        };
    }
}

// Reset all extension settings
async function resetAllSettings() {
    try {
        debugLog('Resetting all settings...');
        
        // The background writes the defaults first, then removes everything else
        await writeSettingsThroughBackground('replace', { defaultTabLimit: 10 });
        
        debugLog('All settings reset successfully');
        
        return { success: true };
        
    } catch (error) {
        safeErrorLog('Error resetting settings', error);
        throw new Error('Failed to reset settings');
    }
}

// Generate filename for export. No date or time: the file's content omits them
// on purpose, so its name should not add them back.
function generateExportFilename() {
    return 'tab-limiter-settings.json';
}

// Download data as JSON file
function downloadAsJSON(data, filename) {
    try {
        const jsonString = JSON.stringify(data, null, 2);
        const blob = new Blob([jsonString], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.style.display = 'none';
        
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        
        // Clean up immediately after click
        URL.revokeObjectURL(url);
        
        return true;
        
    } catch (error) {
        safeErrorLog('Error downloading file', error);
        return false;
    }
}

// Read JSON file from file input
function readJSONFile(file) {
    return new Promise((resolve, reject) => {
        if (!file) {
            reject(new Error('No file provided'));
            return;
        }
        
        if (!file.name.toLowerCase().endsWith('.json')) {
            reject(new Error('Please select a JSON file'));
            return;
        }
        
        if (file.size > 1024 * 1024) { // 1MB limit
            reject(new Error('File is too large (max 1MB)'));
            return;
        }
        
        const reader = new FileReader();
        
        reader.onload = (event) => {
            try {
                const textContent = event.target.result;
                
                // Additional security: limit text content size
                if (textContent.length > 2 * 1024 * 1024) { // 2MB text limit
                    reject(new Error('File content too large'));
                    return;
                }
                
                // Parse JSON with potential prototype pollution protection
                const jsonData = JSON.parse(textContent);
                
                // Basic object structure validation
                if (jsonData && typeof jsonData === 'object' && !Array.isArray(jsonData)) {
                    resolve(jsonData);
                } else {
                    reject(new Error('Invalid file format - must be a JSON object'));
                }
            } catch (error) {
                reject(new Error('Invalid JSON file'));
            }
        };
        
        reader.onerror = () => {
            reject(new Error('Failed to read file'));
        };
        
        reader.readAsText(file);
    });
}

// Enhanced HTML escaping for security
function escapeHtml(text) {
    if (typeof text !== 'string') {
        text = String(text);
    }
    
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

// Export all functions for use in options.js
window.TabLimiterExportImport = {
    exportSettings,
    importSettings,
    validateImportData,
    getCurrentSettingsSummary,
    resetAllSettings,
    generateExportFilename,
    downloadAsJSON,
    readJSONFile,
    escapeHtml
};