(function initializePopup() {
    'use strict';

    var activeTab = null;
    var activeJobId = null;
    var pageState = document.getElementById('page-state');
    var statusElement = document.getElementById('status');
    var jumpButton = document.getElementById('export-jump');
    var simulateButton = document.getElementById('export-simulate');
    var cancelButton = document.getElementById('cancel');
    var resolutionSelect = document.getElementById('resolution');
    var customResolution = document.getElementById('custom-resolution');
    var checkboxSettingsKey = 'archiveCheckboxSettings';

    function readCheckboxSettings() {
        return {
            includeComments: document.getElementById('include-comments').checked,
            includePageScreenshot: document.getElementById('include-page').checked
        };
    }

    async function restoreCheckboxSettings() {
        var stored = await browser.storage.local.get(checkboxSettingsKey);
        var settings = stored[checkboxSettingsKey];

        if (!settings || typeof settings !== 'object') {
            return;
        }

        if (typeof settings.includeComments === 'boolean') {
            document.getElementById('include-comments').checked = settings.includeComments;
        }

        if (typeof settings.includePageScreenshot === 'boolean') {
            document.getElementById('include-page').checked =
                settings.includePageScreenshot;
        }
    }

    function saveCheckboxSettings() {
        var value = {};
        value[checkboxSettingsKey] = readCheckboxSettings();

        return browser.storage.local.set(value);
    }

    function isShaderUrl(url) {
        try {
            var parsed = new URL(url);

            return (
                parsed.origin === 'https://www.shadertoy.com' &&
                /^\/view\/[A-Za-z0-9]+\/?$/.test(parsed.pathname)
            );
        } catch (_ignore) {
            return false;
        }
    }

    function parseTimes() {
        var values = document
            .getElementById('times')
            .value.split(',')
            .map(function toNumber(value) {
                return Number(value.trim());
            });

        if (
            values.length === 0 ||
            values.length > 12 ||
            values.some(function invalid(value) {
                return !Number.isFinite(value) || value < 0 || value > 120;
            })
        ) {
            throw new Error('Enter 1–12 comma-separated times between 0 and 120 seconds.');
        }

        return Array.from(new Set(values)).sort(function ascending(left, right) {
            return left - right;
        });
    }

    function getResolution() {
        if (resolutionSelect.value === 'current') {
            return { mode: 'current' };
        }

        if (resolutionSelect.value === 'custom') {
            var width = Number(document.getElementById('custom-width').value);
            var height = Number(document.getElementById('custom-height').value);

            if (
                !Number.isInteger(width) ||
                !Number.isInteger(height) ||
                width < 16 ||
                height < 16 ||
                width > 8192 ||
                height > 8192
            ) {
                throw new Error('Custom width and height must be integers from 16 to 8192.');
            }

            return { mode: 'exact', width: width, height: height };
        }

        var dimensions = resolutionSelect.value.split('x').map(Number);

        return {
            mode: 'exact',
            width: dimensions[0],
            height: dimensions[1]
        };
    }

    function setRunning(running) {
        jumpButton.disabled = running || !activeTab;
        simulateButton.disabled = running || !activeTab;
        cancelButton.hidden = !running;
    }

    function showStatus(message, kind) {
        statusElement.textContent = message || '';
        statusElement.className = 'status' + (kind ? ' ' + kind : '');
    }

    function readOptions(mode) {
        var checkboxSettings = readCheckboxSettings();

        return {
            mode: mode,
            times: parseTimes(),
            resolution: getResolution(),
            includeComments: checkboxSettings.includeComments,
            includePageScreenshot: checkboxSettings.includePageScreenshot
        };
    }

    async function startExport(mode) {
        try {
            var options = readOptions(mode);

            await saveCheckboxSettings();
            setRunning(true);
            showStatus('Starting export…');

            var response = await browser.runtime.sendMessage({
                type: 'startExport',
                tabId: activeTab.id,
                windowId: activeTab.windowId,
                options: options
            });

            if (!response || !response.ok) {
                throw new Error(response && response.error ? response.error : 'Could not start export.');
            }

            activeJobId = response.jobId;
            showStatus('Export started. Keep this Shadertoy tab active.');
        } catch (error) {
            setRunning(false);
            showStatus(error.message || String(error), 'error');
        }
    }

    async function restoreJobStatus() {
        try {
            var response = await browser.runtime.sendMessage({ type: 'getExportStatus' });

            if (response && response.running) {
                activeJobId = response.jobId;
                setRunning(true);
                showStatus(response.message || 'Export in progress…');
            }
        } catch (_ignore) {}
    }

    resolutionSelect.addEventListener('change', function toggleCustomResolution() {
        customResolution.hidden = resolutionSelect.value !== 'custom';
    });

    ['include-comments', 'include-page'].forEach(function rememberCheckbox(id) {
        document.getElementById(id).addEventListener('change', function persistCheckboxes() {
            saveCheckboxSettings().catch(function ignoreStorageError() {});
        });
    });

    jumpButton.addEventListener('click', function exportJump() {
        startExport('jump');
    });

    simulateButton.addEventListener('click', function exportSimulated() {
        startExport('simulate');
    });

    cancelButton.addEventListener('click', async function cancelExport() {
        cancelButton.disabled = true;
        showStatus('Cancelling…');

        try {
            await browser.runtime.sendMessage({
                type: 'cancelExport',
                jobId: activeJobId
            });
        } finally {
            cancelButton.disabled = false;
        }
    });

    browser.runtime.onMessage.addListener(function receiveStatus(message) {
        if (!message || message.type !== 'exportStatus') {
            return;
        }

        if (activeJobId && message.jobId && activeJobId !== message.jobId) {
            return;
        }

        if (message.state === 'complete') {
            activeJobId = null;
            setRunning(false);
            showStatus(message.message, 'success');
        } else if (message.state === 'error' || message.state === 'cancelled') {
            activeJobId = null;
            setRunning(false);
            showStatus(message.message, 'error');
        } else {
            setRunning(true);
            showStatus(message.message);
        }
    });

    Promise.all([
        restoreCheckboxSettings().catch(function ignoreStorageError() {}),
        browser.tabs.query({ active: true, currentWindow: true })
    ])
        .then(function configureForTab(tabs) {
            var tab = tabs[1][0];

            if (!tab || !isShaderUrl(tab.url)) {
                pageState.textContent = 'Open a Shadertoy /view/ page first.';
                pageState.classList.add('error');
                return;
            }

            activeTab = tab;
            pageState.textContent = tab.title || tab.url;
            setRunning(false);
            restoreJobStatus();
        })
        .catch(function showTabError(error) {
            pageState.textContent = error.message || String(error);
            pageState.classList.add('error');
        });
})();
