(function initializeExportKeepalive() {
    'use strict';

    if (globalThis.__shadertoyExporterKeepaliveInstalled) {
        return;
    }

    globalThis.__shadertoyExporterKeepaliveInstalled = true;
    var ports = new Set();

    browser.runtime.onConnect.addListener(function retainExportPort(port) {
        if (port.name !== 'shadertoy-export-keepalive') {
            return;
        }

        ports.add(port);
        port.onDisconnect.addListener(function releaseExportPort() {
            ports.delete(port);
        });
    });
})();
