/* global ExporterArchive */
(function initializeBackground() {
    'use strict';

    var activeJob = null;

    class CancelledError extends Error {
        constructor() {
            super('Export cancelled.');
            this.name = 'CancelledError';
        }
    }

    function errorMessage(error) {
        if (!error) {
            return 'Unknown error.';
        }

        if (typeof error === 'string') {
            return error;
        }

        return error.message || String(error);
    }

    function makeJobId() {
        return (
            Date.now().toString(36) +
            '-' +
            Math.random()
                .toString(36)
                .slice(2, 10)
        );
    }

    function assertNotCancelled(job) {
        if (job.cancelled) {
            throw new CancelledError();
        }
    }

    async function broadcastStatus(job, state, message) {
        job.state = state;
        job.message = message;

        var badgeText = '';
        var badgeColor = '#555555';

        if (state === 'running') {
            badgeText = '…';
            badgeColor = '#d66d16';
        } else if (state === 'complete') {
            badgeText = 'OK';
            badgeColor = '#2f8f46';
        } else if (state === 'error' || state === 'cancelled') {
            badgeText = '!';
            badgeColor = '#a43d3d';
        }

        await Promise.allSettled([
            browser.action.setBadgeBackgroundColor({ color: badgeColor }),
            browser.action.setBadgeText({ text: badgeText }),
            browser.runtime.sendMessage({
                type: 'exportStatus',
                jobId: job.id,
                state: state,
                message: message
            })
        ]);
    }

    async function executeMain(tabId, func, args) {
        var results = await browser.scripting.executeScript({
            target: { tabId: tabId },
            world: 'MAIN',
            func: func,
            args: args || []
        });
        var result = results && results[0];

        if (!result) {
            throw new Error('The Shadertoy page did not return a result.');
        }

        if (result.error) {
            throw new Error(errorMessage(result.error));
        }

        return result.result;
    }

    async function pageExtractShader(includeComments) {
        function sleep(milliseconds) {
            return new Promise(function resolveLater(resolve) {
                setTimeout(resolve, milliseconds);
            });
        }

        if (
            location.origin !== 'https://www.shadertoy.com' ||
            !/^\/view\/[A-Za-z0-9]+\/?$/.test(location.pathname)
        ) {
            throw new Error('This is not a Shadertoy shader view page.');
        }

        var deadline = Date.now() + 20000;

        while (
            (!window.gShaderToy ||
                !window.gShaderToy.mEffect ||
                !window.gShaderToy.mInfo) &&
            Date.now() < deadline
        ) {
            await sleep(100);
        }

        if (!window.gShaderToy || !window.gShaderToy.mInfo) {
            throw new Error('Timed out waiting for Shadertoy to load the shader.');
        }

        var shader = window.gShaderToy.Save();
        var id =
            (shader.info && shader.info.id) ||
            window.gShaderID ||
            location.pathname.split('/').filter(Boolean).pop();
        var output = {
            shader: JSON.parse(JSON.stringify(shader)),
            shaderId: String(id),
            shaderName:
                (shader.info && shader.info.name) ||
                document.getElementById('shaderTitle')?.textContent ||
                'Untitled',
            sourceUrl: location.href,
            comments: null,
            commentsError: null
        };

        if (includeComments) {
            try {
                var body = new URLSearchParams();
                body.set('s', output.shaderId);
                var response = await fetch('/comment', {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: {
                        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8'
                    },
                    body: body.toString()
                });

                if (!response.ok) {
                    throw new Error('Comment request returned HTTP ' + response.status + '.');
                }

                output.comments = await response.json();
            } catch (error) {
                output.commentsError = error.message || String(error);
            }
        }

        return output;
    }

    async function pagePrepareVisibleScreenshot(jobId) {
        function nextFrame() {
            return new Promise(function onNextFrame(resolve) {
                requestAnimationFrame(function frameArrived() {
                    resolve();
                });
            });
        }

        var toy = window.gShaderToy;

        if (!toy) {
            throw new Error('Shadertoy is not ready for a page screenshot.');
        }

        window.__shadertoyExporterPageStates =
            window.__shadertoyExporterPageStates || Object.create(null);

        var state = {
            scrollX: window.scrollX,
            scrollY: window.scrollY,
            wasPaused: Boolean(toy.mIsPaused),
            shaderTimeSeconds: Number(toy.mTf || 0) / 1000,
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
            devicePixelRatio: window.devicePixelRatio || 1
        };

        window.__shadertoyExporterPageStates[jobId] = state;

        if (!state.wasPaused) {
            toy.pauseTime(false);
        }

        window.scrollTo(0, 0);
        await nextFrame();
        await nextFrame();
        await new Promise(function settle(resolve) {
            setTimeout(resolve, 80);
        });

        state.actualScrollX = window.scrollX;
        state.actualScrollY = window.scrollY;

        if (state.actualScrollX !== 0 || state.actualScrollY !== 0) {
            throw new Error('The page could not be scrolled to the top.');
        }

        return state;
    }

    function pageRestoreVisibleScreenshot(jobId) {
        var states = window.__shadertoyExporterPageStates;
        var state = states && states[jobId];
        var toy = window.gShaderToy;

        if (!state) {
            return false;
        }

        window.scrollTo(state.scrollX, state.scrollY);

        if (toy && !state.wasPaused && toy.mIsPaused) {
            toy.pauseTime(false);
        }

        delete states[jobId];
        return true;
    }

    async function pageRenderShaderCaptures(jobId, renderOptions) {
        function sleep(milliseconds) {
            return new Promise(function resolveLater(resolve) {
                setTimeout(resolve, milliseconds);
            });
        }

        function nextFrame() {
            return new Promise(function onNextFrame(resolve) {
                requestAnimationFrame(function frameArrived() {
                    resolve();
                });
            });
        }

        function isCancelled() {
            return Boolean(
                window.__shadertoyExporterCancelled &&
                    window.__shadertoyExporterCancelled[jobId]
            );
        }

        function cancellationPoint() {
            if (isCancelled()) {
                throw new Error('__SHADERTOY_EXPORT_CANCELLED__');
            }
        }

        function mediaInputs(effect) {
            var media = [];

            effect.mPasses.forEach(function eachPass(pass) {
                pass.mInputs.forEach(function eachInput(input) {
                    if (!input) {
                        return;
                    }

                    var element = input.video || input.audio;

                    if (element && media.indexOf(element) === -1) {
                        media.push(element);
                    }
                });
            });

            return media;
        }

        function setMediaTime(media, seconds) {
            media.forEach(function seek(element) {
                try {
                    if (Number.isFinite(element.duration) && element.duration > 0) {
                        element.currentTime = Math.min(seconds, Math.max(0, element.duration - 0.001));
                    } else {
                        element.currentTime = Math.max(0, seconds);
                    }
                } catch (_ignore) {}
            });
        }

        function resetRenderer(toy, effect) {
            toy.mTOffset = 0;
            toy.mTf = 0;
            toy.mRestarted = true;
            toy.mForceFrame = false;

            try {
                effect.ResetTime();
            } catch (_ignore) {
                effect.mFrame = 0;
                effect.mPasses.forEach(function resetPass(pass) {
                    pass.mFrame = 0;
                });
            }

            effect.mFrame = 0;
            effect.mPasses.forEach(function resetPass(pass) {
                pass.mFrame = 0;
            });
        }

        function paintAt(toy, effect, original, seconds, frame) {
            var mouseOriX = Math.abs(original.mouseOriX);
            var mouseOriY = Math.abs(original.mouseOriY);

            if (!original.mouseIsDown) {
                mouseOriX = -mouseOriX;
            }

            if (!original.mouseSignalDown) {
                mouseOriY = -mouseOriY;
            }

            toy.mTf = seconds * 1000;
            toy.mTOffset = toy.mTf;
            toy.mRestarted = false;
            toy.mForceFrame = false;
            toy.mFpsFrame = frame;
            effect.mFrame = frame;
            effect.mPasses.forEach(function setPassFrame(pass) {
                pass.mFrame = frame;
            });
            effect.Paint(
                seconds,
                1 / 60,
                60,
                mouseOriX,
                mouseOriY,
                original.mousePosX,
                original.mousePosY,
                true
            );

            var timeElement = document.getElementById('myTime');

            if (timeElement) {
                timeElement.textContent = seconds.toFixed(2);
            }
        }

        function captureCanvas(canvas, effect) {
            if (effect.mGLContext && typeof effect.mGLContext.finish === 'function') {
                effect.mGLContext.finish();
            }

            return canvas.toDataURL('image/png');
        }

        if (
            location.origin !== 'https://www.shadertoy.com' ||
            !/^\/view\/[A-Za-z0-9]+\/?$/.test(location.pathname)
        ) {
            throw new Error('This is not a Shadertoy shader view page.');
        }

        var toy = window.gShaderToy;

        if (!toy || !toy.mEffect || !toy.mCanvas) {
            throw new Error('Shadertoy is not ready to render.');
        }

        var effect = toy.mEffect;
        var deadline = Date.now() + 20000;

        while (
            effect.mPasses.some(function passNotReady(pass) {
                return pass.mType !== 'common' && !pass.mProgram;
            }) &&
            Date.now() < deadline
        ) {
            cancellationPoint();
            await sleep(100);
        }

        if (
            effect.mPasses.some(function passNotReady(pass) {
                return pass.mType !== 'common' && !pass.mProgram;
            })
        ) {
            throw new Error('Timed out waiting for shader compilation.');
        }

        var canvas = toy.mCanvas;
        var width = renderOptions.resolution.mode === 'current'
            ? canvas.width
            : renderOptions.resolution.width;
        var height = renderOptions.resolution.mode === 'current'
            ? canvas.height
            : renderOptions.resolution.height;

        if (
            !Number.isInteger(width) ||
            !Number.isInteger(height) ||
            width < 1 ||
            height < 1 ||
            width > 8192 ||
            height > 8192 ||
            width * height > 16777216
        ) {
            throw new Error('Requested render resolution is too large.');
        }

        window.__shadertoyExporterCancelled =
            window.__shadertoyExporterCancelled || Object.create(null);
        if (!(jobId in window.__shadertoyExporterCancelled)) {
            window.__shadertoyExporterCancelled[jobId] = false;
        }
        window.__shadertoyExporterRenderResults =
            window.__shadertoyExporterRenderResults || Object.create(null);
        window.__shadertoyExporterRenderResults[jobId] = Object.create(null);

        var media = mediaInputs(effect);
        var original = {
            width: canvas.width,
            height: canvas.height,
            xres: effect.mXres,
            yres: effect.mYres,
            wasPaused: Boolean(toy.mIsPaused),
            timeMs: Number(toy.mTf || 0),
            mouseOriX: Number(toy.mMouseOriX || 0),
            mouseOriY: Number(toy.mMouseOriY || 0),
            mousePosX: Number(toy.mMousePosX || 0),
            mousePosY: Number(toy.mMousePosY || 0),
            mouseIsDown: Boolean(toy.mMouseIsDown),
            mouseSignalDown: Boolean(toy.mMouseSignalDown),
            mediaTimes: media.map(function currentTime(element) {
                return Number(element.currentTime || 0);
            })
        };
        var observerDetached = false;
        var captures = [];
        var warnings = [];

        effect.mPasses.forEach(function collectInputWarnings(pass) {
            pass.mInputs.forEach(function collectInput(input) {
                var type = input && input.mInfo && input.mInfo.mType;

                if (
                    (type === 'webcam' ||
                        type === 'mic' ||
                        type === 'music' ||
                        type === 'musicstream' ||
                        type === 'video') &&
                    warnings.indexOf('Live/media inputs may not be deterministic.') === -1
                ) {
                    warnings.push('Live/media inputs may not be deterministic.');
                }
            });
        });

        try {
            if (!original.wasPaused) {
                toy.pauseTime(false);
            }

            toy.mForceFrame = false;

            if (effect.mRO && typeof effect.mRO.unobserve === 'function') {
                effect.mRO.unobserve(canvas);
                observerDetached = true;
            }

            canvas.setAttribute('width', width);
            canvas.setAttribute('height', height);
            canvas.width = width;
            canvas.height = height;
            effect.mXres = width;
            effect.mYres = height;
            effect.ResizeBuffers(width, height);

            if (typeof toy.iSetResolution === 'function') {
                toy.iSetResolution(width, height);
            }

            resetRenderer(toy, effect);

            var sortedTimes = renderOptions.times.slice().sort(function ascending(left, right) {
                return left - right;
            });

            async function saveCapture(targetTime, actualTime, frame) {
                cancellationPoint();
                await nextFrame();
                cancellationPoint();
                var key = String(captures.length);
                window.__shadertoyExporterRenderResults[jobId][key] = captureCanvas(
                    canvas,
                    effect
                );
                captures.push({
                    key: key,
                    targetTimeSeconds: targetTime,
                    actualTimeSeconds: actualTime,
                    frame: frame,
                    width: width,
                    height: height
                });
            }

            if (renderOptions.mode === 'simulate') {
                var targetsByFrame = Object.create(null);
                var maximumFrame = 0;

                sortedTimes.forEach(function indexTarget(time) {
                    var frame = Math.round(time * 60);
                    maximumFrame = Math.max(maximumFrame, frame);
                    targetsByFrame[frame] = targetsByFrame[frame] || [];
                    targetsByFrame[frame].push(time);
                });

                for (var frame = 0; frame <= maximumFrame; frame += 1) {
                    cancellationPoint();
                    var seconds = frame / 60;
                    setMediaTime(media, seconds);
                    paintAt(toy, effect, original, seconds, frame);

                    if (targetsByFrame[frame]) {
                        for (
                            var targetIndex = 0;
                            targetIndex < targetsByFrame[frame].length;
                            targetIndex += 1
                        ) {
                            await saveCapture(
                                targetsByFrame[frame][targetIndex],
                                seconds,
                                frame
                            );
                        }
                    }

                    if (frame % 4 === 3 && frame < maximumFrame) {
                        await nextFrame();
                    }
                }
            } else {
                var renderedZero = false;

                if (sortedTimes[0] !== 0) {
                    setMediaTime(media, 0);
                    paintAt(toy, effect, original, 0, 0);
                    renderedZero = true;
                }

                for (var index = 0; index < sortedTimes.length; index += 1) {
                    cancellationPoint();
                    var targetTime = sortedTimes[index];
                    var targetFrame = Math.round(targetTime * 60);

                    if (!(renderedZero && targetTime === 0)) {
                        setMediaTime(media, targetTime);
                        paintAt(toy, effect, original, targetTime, targetFrame);
                    }

                    await saveCapture(targetTime, targetTime, targetFrame);
                    renderedZero = renderedZero || targetTime === 0;
                }
            }

            return {
                captures: captures,
                warnings: warnings,
                mode: renderOptions.mode,
                fps: 60,
                width: width,
                height: height
            };
        } finally {
            try {
                media.forEach(function restoreMediaTime(element, index) {
                    try {
                        element.currentTime = original.mediaTimes[index];
                    } catch (_ignore) {}
                });

                canvas.setAttribute('width', original.width);
                canvas.setAttribute('height', original.height);
                canvas.width = original.width;
                canvas.height = original.height;
                effect.mXres = original.xres;
                effect.mYres = original.yres;
                effect.ResizeBuffers(original.xres, original.yres);
                effect.mFrame = 0;
                effect.mPasses.forEach(function resetRestoredPass(pass) {
                    pass.mFrame = 0;
                });
                toy.mTf = original.timeMs;
                toy.mTOffset = original.timeMs;
                toy.mTo = typeof window.getRealTime === 'function'
                    ? window.getRealTime()
                    : performance.now();
                toy.mRestarted = true;
                toy.mFpsFrame = 0;
                toy.mForceFrame = true;

                if (typeof toy.iSetResolution === 'function') {
                    toy.iSetResolution(original.width, original.height);
                }

                if (observerDetached && effect.mRO) {
                    try {
                        effect.mRO.observe(canvas, {
                            box: ['device-pixel-content-box']
                        });
                    } catch (_ignore) {
                        try {
                            effect.mRO.observe(canvas);
                        } catch (_ignoreAgain) {}
                    }
                }

                if (!original.wasPaused && toy.mIsPaused) {
                    toy.pauseTime(false);
                }
            } catch (_restoreError) {}
        }
    }

    function pageTakeRenderCapture(jobId, key) {
        var jobs = window.__shadertoyExporterRenderResults;
        var captures = jobs && jobs[jobId];
        var result = captures && captures[key];

        if (captures) {
            delete captures[key];
        }

        return result || null;
    }

    function pageCleanupRenderJob(jobId) {
        if (window.__shadertoyExporterRenderResults) {
            delete window.__shadertoyExporterRenderResults[jobId];
        }

        if (window.__shadertoyExporterCancelled) {
            delete window.__shadertoyExporterCancelled[jobId];
        }

        return true;
    }

    function pageCancelRenderJob(jobId) {
        window.__shadertoyExporterCancelled =
            window.__shadertoyExporterCancelled || Object.create(null);
        window.__shadertoyExporterCancelled[jobId] = true;
        return true;
    }

    function dataUrlToBytes(dataUrl) {
        var match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(dataUrl || '');

        if (!match) {
            throw new Error('Invalid screenshot data URL.');
        }

        if (!match[2]) {
            return new TextEncoder().encode(decodeURIComponent(match[3]));
        }

        var binary = atob(match[3]);
        var bytes = new Uint8Array(binary.length);

        for (var index = 0; index < binary.length; index += 1) {
            bytes[index] = binary.charCodeAt(index);
        }

        return bytes;
    }

    function pngDimensions(bytes) {
        if (
            !(bytes instanceof Uint8Array) ||
            bytes.length < 24 ||
            bytes[0] !== 0x89 ||
            bytes[1] !== 0x50 ||
            bytes[2] !== 0x4e ||
            bytes[3] !== 0x47
        ) {
            throw new Error('Screenshot is not a valid PNG.');
        }

        var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

        return {
            width: view.getUint32(16, false),
            height: view.getUint32(20, false)
        };
    }

    function formatRenderFilename(capture) {
        var wholeSeconds = Math.floor(capture.targetTimeSeconds);
        var milliseconds = Math.round(
            (capture.targetTimeSeconds - wholeSeconds) * 1000
        );

        if (milliseconds === 1000) {
            wholeSeconds += 1;
            milliseconds = 0;
        }

        return (
            'renders/t' +
            String(wholeSeconds).padStart(3, '0') +
            '.' +
            String(milliseconds).padStart(3, '0') +
            's_' +
            capture.width +
            'x' +
            capture.height +
            '.png'
        );
    }

    async function ensureTargetTabActive(job) {
        var tabs = await browser.tabs.query({ active: true, windowId: job.windowId });

        if (!tabs[0] || tabs[0].id !== job.tabId) {
            throw new Error('Keep the Shadertoy tab active while the page screenshot is captured.');
        }
    }

    async function captureTopOfPage(job) {
        var metadata = null;

        try {
            metadata = await executeMain(job.tabId, pagePrepareVisibleScreenshot, [job.id]);
            assertNotCancelled(job);
            await ensureTargetTabActive(job);
            var dataUrl = await browser.tabs.captureVisibleTab(job.windowId, {
                format: 'png'
            });
            var bytes = dataUrlToBytes(dataUrl);
            var dimensions = pngDimensions(bytes);

            return {
                bytes: bytes,
                metadata: Object.assign({}, metadata, {
                    pngWidth: dimensions.width,
                    pngHeight: dimensions.height
                })
            };
        } finally {
            try {
                await executeMain(job.tabId, pageRestoreVisibleScreenshot, [job.id]);
            } catch (_ignore) {}
        }
    }

    async function downloadZip(blob, filename) {
        var objectUrl = URL.createObjectURL(blob);
        var downloadId;

        try {
            downloadId = await browser.downloads.download({
                url: objectUrl,
                filename: filename,
                saveAs: true,
                conflictAction: 'uniquify'
            });
        } catch (error) {
            URL.revokeObjectURL(objectUrl);
            throw error;
        }

        var cleanup = function cleanupDownload(delta) {
            if (
                delta.id === downloadId &&
                delta.state &&
                (delta.state.current === 'complete' || delta.state.current === 'interrupted')
            ) {
                browser.downloads.onChanged.removeListener(cleanup);
                URL.revokeObjectURL(objectUrl);
            }
        };

        browser.downloads.onChanged.addListener(cleanup);
        setTimeout(function fallbackCleanup() {
            browser.downloads.onChanged.removeListener(cleanup);
            URL.revokeObjectURL(objectUrl);
        }, 300000);

        return downloadId;
    }

    function validateOptions(options) {
        var value = options && typeof options === 'object' ? options : {};
        var times = Array.isArray(value.times) ? value.times.map(Number) : [];

        if (value.mode !== 'jump' && value.mode !== 'simulate') {
            throw new Error('Unknown render mode.');
        }

        if (
            times.length < 1 ||
            times.length > 12 ||
            times.some(function invalidTime(time) {
                return !Number.isFinite(time) || time < 0 || time > 120;
            })
        ) {
            throw new Error('Invalid render times.');
        }

        var resolution = value.resolution || {};

        if (resolution.mode !== 'current') {
            var width = Number(resolution.width);
            var height = Number(resolution.height);

            if (
                resolution.mode !== 'exact' ||
                !Number.isInteger(width) ||
                !Number.isInteger(height) ||
                width < 16 ||
                height < 16 ||
                width > 8192 ||
                height > 8192 ||
                width * height > 16777216
            ) {
                throw new Error('Invalid or excessively large render resolution.');
            }
        }

        return {
            mode: value.mode,
            times: Array.from(new Set(times)).sort(function ascending(left, right) {
                return left - right;
            }),
            resolution:
                resolution.mode === 'current'
                    ? { mode: 'current' }
                    : {
                          mode: 'exact',
                          width: Number(resolution.width),
                          height: Number(resolution.height)
                      },
            includeComments: Boolean(value.includeComments),
            includePageScreenshot: Boolean(value.includePageScreenshot)
        };
    }

    async function runExport(job) {
        var warnings = [];
        var files = [];
        var exportedAt = new Date();
        var renderMetadata = null;
        var extraction;
        var rootName;

        function addFile(relativePath, data) {
            files.push({
                path: rootName + '/' + relativePath,
                data: data
            });
        }

        try {
            await broadcastStatus(job, 'running', 'Reading shader and comments…');
            assertNotCancelled(job);
            extraction = await executeMain(job.tabId, pageExtractShader, [job.options.includeComments]);
            assertNotCancelled(job);

            if (!extraction || !extraction.shader) {
                throw new Error('Shadertoy returned no shader data.');
            }

            rootName =
                ExporterArchive.sanitizePathPart(extraction.shaderId, 40) +
                ' - ' +
                ExporterArchive.sanitizePathPart(extraction.shaderName, 100);

            var split = ExporterArchive.splitShaderSources(extraction.shader);
            addFile('shader.json', ExporterArchive.prettyJson(split.shader));
            split.sourceFiles.forEach(function addSource(sourceFile) {
                addFile(sourceFile.path, sourceFile.data);
            });

            if (job.options.includeComments) {
                if (extraction.commentsError) {
                    warnings.push('Comments were not exported: ' + extraction.commentsError);
                } else {
                    var normalizedComments = ExporterArchive.normalizeComments(extraction.comments);
                    warnings.push.apply(warnings, normalizedComments.warnings);

                    addFile(
                        'comments.json',
                        ExporterArchive.prettyJson({
                            schemaVersion: 1,
                            shaderId: extraction.shaderId,
                            sourceUrl: extraction.sourceUrl,
                            exportedAt: exportedAt.toISOString(),
                            comments: normalizedComments.comments,
                            sourceFields: normalizedComments.sourceFields,
                            warnings: normalizedComments.warnings
                        })
                    );
                }
            }

            if (job.options.includePageScreenshot) {
                await broadcastStatus(job, 'running', 'Capturing the visible page from the top…');
                assertNotCancelled(job);

                try {
                    var pageCapture = await captureTopOfPage(job);
                    addFile('page.png', pageCapture.bytes);
                } catch (error) {
                    if (job.cancelled) {
                        throw new CancelledError();
                    }

                    warnings.push('Page screenshot failed: ' + errorMessage(error));
                }
            }

            await broadcastStatus(
                job,
                'running',
                job.options.mode === 'simulate'
                    ? 'Simulating shader at 60 FPS…'
                    : 'Jumping to shader capture times…'
            );
            assertNotCancelled(job);

            try {
                renderMetadata = await executeMain(job.tabId, pageRenderShaderCaptures, [
                    job.id,
                    {
                        mode: job.options.mode,
                        times: job.options.times,
                        resolution: job.options.resolution
                    }
                ]);

                assertNotCancelled(job);

                for (var index = 0; index < renderMetadata.captures.length; index += 1) {
                    var capture = renderMetadata.captures[index];
                    await broadcastStatus(
                        job,
                        'running',
                        'Collecting render ' + (index + 1) + '/' + renderMetadata.captures.length + '…'
                    );
                    assertNotCancelled(job);
                    var imageDataUrl = await executeMain(job.tabId, pageTakeRenderCapture, [
                        job.id,
                        capture.key
                    ]);

                    if (!imageDataUrl) {
                        throw new Error('A rendered image was lost before it reached the archive.');
                    }

                    var imageBytes = dataUrlToBytes(imageDataUrl);
                    var imageDimensions = pngDimensions(imageBytes);

                    if (
                        imageDimensions.width !== capture.width ||
                        imageDimensions.height !== capture.height
                    ) {
                        throw new Error(
                            'Rendered PNG has unexpected dimensions ' +
                                imageDimensions.width +
                                'x' +
                                imageDimensions.height +
                                '.'
                        );
                    }

                    capture.path = formatRenderFilename(capture);
                    delete capture.key;
                    addFile(capture.path, imageBytes);
                }

                warnings.push.apply(warnings, renderMetadata.warnings || []);
            } catch (error) {
                if (
                    job.cancelled ||
                    errorMessage(error).indexOf('__SHADERTOY_EXPORT_CANCELLED__') !== -1
                ) {
                    throw new CancelledError();
                }

                warnings.push('Shader render capture failed: ' + errorMessage(error));
            } finally {
                try {
                    await executeMain(job.tabId, pageCleanupRenderJob, [job.id]);
                } catch (_ignore) {}
            }

            assertNotCancelled(job);
            await broadcastStatus(job, 'running', 'Building ZIP archive…');
            var zipBlob = ExporterArchive.createZipBlob(files, exportedAt);
            assertNotCancelled(job);
            await downloadZip(zipBlob, rootName + '.zip');

            await broadcastStatus(
                job,
                'complete',
                warnings.length
                    ? 'Archive ready with ' + warnings.length + ' warning(s).'
                    : 'Archive ready.'
            );
        } catch (error) {
            if (error instanceof CancelledError || job.cancelled) {
                await broadcastStatus(job, 'cancelled', 'Export cancelled.');
            } else {
                await broadcastStatus(job, 'error', errorMessage(error));
            }
        } finally {
            job.finishing = true;

            if (job.keepAlivePort) {
                try {
                    job.keepAlivePort.disconnect();
                } catch (_ignore) {}
            }

            if (activeJob === job) {
                activeJob = null;
            }

            setTimeout(function clearFinishedBadge() {
                browser.action.setBadgeText({ text: '' });
            }, 5000);
        }
    }

    browser.runtime.onMessage.addListener(function handleMessage(request) {
        if (!request || !request.type) {
            return undefined;
        }

        if (request.type === 'getExportStatus') {
            return Promise.resolve(
                activeJob
                    ? {
                          running: true,
                          jobId: activeJob.id,
                          state: activeJob.state,
                          message: activeJob.message
                      }
                    : { running: false }
            );
        }

        if (request.type === 'startExport') {
            return (async function startJob() {
                if (activeJob) {
                    return {
                        ok: false,
                        error: 'Another export is already running.'
                    };
                }

                try {
                    var tabId = Number(request.tabId);
                    var windowId = Number(request.windowId);
                    var options = validateOptions(request.options);
                    var tab = await browser.tabs.get(tabId);

                    if (
                        !tab.url ||
                        !/^https:\/\/www\.shadertoy\.com\/view\/[A-Za-z0-9]+\/?(?:[?#].*)?$/.test(
                            tab.url
                        )
                    ) {
                        throw new Error('Open a Shadertoy shader view page first.');
                    }

                    var job = {
                        id: makeJobId(),
                        tabId: tabId,
                        windowId: windowId,
                        options: options,
                        cancelled: false,
                        state: 'running',
                        message: 'Starting export…'
                    };

                    await browser.scripting.executeScript({
                        target: { tabId: tabId },
                        files: ['keepalive.js']
                    });
                    job.keepAlivePort = browser.tabs.connect(tabId, {
                        name: 'shadertoy-export-keepalive'
                    });
                    job.keepAlivePort.onDisconnect.addListener(function lostKeepalive() {
                        if (!job.finishing && activeJob === job) {
                            job.cancelled = true;
                        }
                    });

                    activeJob = job;
                    runExport(job);

                    return { ok: true, jobId: job.id };
                } catch (error) {
                    return { ok: false, error: errorMessage(error) };
                }
            })();
        }

        if (request.type === 'cancelExport') {
            return (async function cancelJob() {
                if (!activeJob || (request.jobId && request.jobId !== activeJob.id)) {
                    return { ok: false, error: 'No matching export is running.' };
                }

                activeJob.cancelled = true;

                try {
                    await executeMain(activeJob.tabId, pageCancelRenderJob, [activeJob.id]);
                } catch (_ignore) {}

                return { ok: true };
            })();
        }

        return undefined;
    });
})();
