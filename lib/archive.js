(function exposeArchiveHelpers(global) {
    'use strict';

    var textEncoder = new TextEncoder();
    var crcTable = null;

    function prettyJson(value) {
        return JSON.stringify(value, null, 2) + '\n';
    }

    function sanitizePathPart(value, maxLength) {
        var result = String(value === undefined || value === null ? '' : value)
            .replace(/[\u0000-\u001f<>:"/\\|?*]/g, '-')
            .replace(/\s+/g, ' ')
            .trim()
            .replace(/[. ]+$/g, '');

        if (!result) {
            result = 'untitled';
        }

        if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(result)) {
            result = '_' + result;
        }

        return result.slice(0, maxLength || 120).replace(/[. ]+$/g, '') || 'untitled';
    }

    function slug(value) {
        var result = String(value || 'pass')
            .normalize('NFKD')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '');

        return result || 'pass';
    }

    function cloneJson(value) {
        return JSON.parse(JSON.stringify(value));
    }

    function splitShaderSources(shader) {
        var splitShader = cloneJson(shader);
        var sourceFiles = [];
        var passes = Array.isArray(splitShader.renderpass)
            ? splitShader.renderpass
            : [];

        passes.forEach(function splitPass(pass, index) {
            var code = typeof pass.code === 'string' ? pass.code : '';
            var label = pass.name || pass.type || 'pass';
            var filename =
                'source/' + String(index).padStart(2, '0') + '-' + slug(label) + '.glsl';

            delete pass.code;
            pass.codeFile = filename;
            sourceFiles.push({
                path: filename,
                data: code
            });
        });

        return {
            shader: splitShader,
            sourceFiles: sourceFiles
        };
    }

    function absoluteShadertoyUrl(path) {
        if (!path) {
            return null;
        }

        try {
            return new URL(String(path), 'https://www.shadertoy.com/').href;
        } catch (_ignore) {
            return null;
        }
    }

    function isoFromUnixSeconds(value) {
        var seconds = Number(value);

        if (!Number.isFinite(seconds) || seconds <= 0) {
            return null;
        }

        try {
            return new Date(seconds * 1000).toISOString();
        } catch (_ignore) {
            return null;
        }
    }

    function normalizeComments(raw) {
        var response = raw && typeof raw === 'object' ? raw : {};
        var knownFields = [
            'id',
            'username',
            'userpicture',
            'date',
            'text',
            'hidden'
        ];
        var count = knownFields.reduce(function largestLength(maximum, key) {
            return Math.max(
                maximum,
                Array.isArray(response[key]) ? response[key].length : 0
            );
        }, 0);
        var warnings = [];
        var rootFields = {};
        var extraArrayFields = [];

        knownFields.forEach(function validateKnownField(key) {
            if (!Array.isArray(response[key])) {
                if (count > 0) {
                    warnings.push('Comment response field "' + key + '" is missing.');
                }
            } else if (response[key].length !== count) {
                warnings.push(
                    'Comment response field "' +
                        key +
                        '" has ' +
                        response[key].length +
                        ' entries; expected ' +
                        count +
                        '.'
                );
            }
        });

        Object.keys(response).forEach(function classifyField(key) {
            if (knownFields.indexOf(key) !== -1) {
                return;
            }

            if (Array.isArray(response[key])) {
                extraArrayFields.push(key);
            } else {
                rootFields[key] = response[key];
            }
        });

        var comments = [];

        for (var index = 0; index < count; index += 1) {
            var username = Array.isArray(response.username)
                ? response.username[index]
                : null;
            var dateUnix = Array.isArray(response.date)
                ? Number(response.date[index]) || 0
                : 0;
            var sourceFields = {};

            extraArrayFields.forEach(function copyExtraField(key) {
                sourceFields[key] = response[key][index];
            });

            comments.push({
                id: Array.isArray(response.id) ? response.id[index] : null,
                username: username === undefined ? null : username,
                userUrl:
                    username === undefined || username === null
                        ? null
                        : absoluteShadertoyUrl('/user/' + encodeURIComponent(String(username))),
                avatarUrl: Array.isArray(response.userpicture)
                    ? absoluteShadertoyUrl(response.userpicture[index])
                    : null,
                dateUnix: dateUnix || null,
                dateIso: isoFromUnixSeconds(dateUnix),
                hidden: Array.isArray(response.hidden)
                    ? Number(response.hidden[index]) === 1
                    : false,
                bbcode: Array.isArray(response.text)
                    ? String(response.text[index] === undefined ? '' : response.text[index])
                    : '',
                sourceFields: sourceFields
            });
        }

        return {
            comments: comments,
            sourceFields: rootFields,
            warnings: warnings
        };
    }

    function buildCrcTable() {
        var table = new Uint32Array(256);

        for (var index = 0; index < 256; index += 1) {
            var value = index;

            for (var bit = 0; bit < 8; bit += 1) {
                value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
            }

            table[index] = value >>> 0;
        }

        return table;
    }

    function crc32(bytes) {
        if (!crcTable) {
            crcTable = buildCrcTable();
        }

        var crc = 0xffffffff;

        for (var index = 0; index < bytes.length; index += 1) {
            crc = crcTable[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
        }

        return (crc ^ 0xffffffff) >>> 0;
    }

    function toBytes(data) {
        if (typeof data === 'string') {
            return textEncoder.encode(data);
        }

        if (data instanceof Uint8Array) {
            return data;
        }

        if (data instanceof ArrayBuffer) {
            return new Uint8Array(data);
        }

        if (ArrayBuffer.isView(data)) {
            return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        }

        throw new TypeError('ZIP file data must be a string, ArrayBuffer, or typed array.');
    }

    function validateZipPath(path) {
        var value = String(path || '').replace(/\\/g, '/');

        if (!value || value.charAt(0) === '/' || value.split('/').indexOf('..') !== -1) {
            throw new Error('Unsafe ZIP path: ' + value);
        }

        return value;
    }

    function dosDateTime(date) {
        var value = date instanceof Date ? date : new Date();
        var year = Math.max(1980, Math.min(2107, value.getFullYear()));

        return {
            time:
                (value.getHours() << 11) |
                (value.getMinutes() << 5) |
                Math.floor(value.getSeconds() / 2),
            date:
                ((year - 1980) << 9) |
                ((value.getMonth() + 1) << 5) |
                value.getDate()
        };
    }

    function writeUint16(view, offset, value) {
        view.setUint16(offset, value, true);
    }

    function writeUint32(view, offset, value) {
        view.setUint32(offset, value >>> 0, true);
    }

    function createZipBytes(files, modifiedAt) {
        if (!Array.isArray(files) || files.length === 0) {
            throw new Error('Cannot create an empty ZIP archive.');
        }

        if (files.length > 65535) {
            throw new Error('ZIP64 is not supported.');
        }

        var stamp = dosDateTime(modifiedAt);
        var records = [];
        var localSize = 0;

        files.forEach(function prepareRecord(file) {
            var path = validateZipPath(file.path);
            var name = textEncoder.encode(path);
            var data = toBytes(file.data);

            if (name.length > 65535 || data.length > 0xffffffff) {
                throw new Error('ZIP64 is not supported for file: ' + path);
            }

            var record = {
                path: path,
                name: name,
                data: data,
                crc: crc32(data),
                offset: localSize
            };

            records.push(record);
            localSize += 30 + name.length + data.length;
        });

        var centralSize = records.reduce(function sumCentral(total, record) {
            return total + 46 + record.name.length;
        }, 0);
        var output = new Uint8Array(localSize + centralSize + 22);
        var view = new DataView(output.buffer);
        var offset = 0;
        var utf8Flag = 0x0800;

        records.forEach(function writeLocal(record) {
            writeUint32(view, offset, 0x04034b50);
            writeUint16(view, offset + 4, 20);
            writeUint16(view, offset + 6, utf8Flag);
            writeUint16(view, offset + 8, 0);
            writeUint16(view, offset + 10, stamp.time);
            writeUint16(view, offset + 12, stamp.date);
            writeUint32(view, offset + 14, record.crc);
            writeUint32(view, offset + 18, record.data.length);
            writeUint32(view, offset + 22, record.data.length);
            writeUint16(view, offset + 26, record.name.length);
            writeUint16(view, offset + 28, 0);
            output.set(record.name, offset + 30);
            output.set(record.data, offset + 30 + record.name.length);
            offset += 30 + record.name.length + record.data.length;
        });

        var centralOffset = offset;

        records.forEach(function writeCentral(record) {
            writeUint32(view, offset, 0x02014b50);
            writeUint16(view, offset + 4, 20);
            writeUint16(view, offset + 6, 20);
            writeUint16(view, offset + 8, utf8Flag);
            writeUint16(view, offset + 10, 0);
            writeUint16(view, offset + 12, stamp.time);
            writeUint16(view, offset + 14, stamp.date);
            writeUint32(view, offset + 16, record.crc);
            writeUint32(view, offset + 20, record.data.length);
            writeUint32(view, offset + 24, record.data.length);
            writeUint16(view, offset + 28, record.name.length);
            writeUint16(view, offset + 30, 0);
            writeUint16(view, offset + 32, 0);
            writeUint16(view, offset + 34, 0);
            writeUint16(view, offset + 36, 0);
            writeUint32(view, offset + 38, 0);
            writeUint32(view, offset + 42, record.offset);
            output.set(record.name, offset + 46);
            offset += 46 + record.name.length;
        });

        writeUint32(view, offset, 0x06054b50);
        writeUint16(view, offset + 4, 0);
        writeUint16(view, offset + 6, 0);
        writeUint16(view, offset + 8, records.length);
        writeUint16(view, offset + 10, records.length);
        writeUint32(view, offset + 12, centralSize);
        writeUint32(view, offset + 16, centralOffset);
        writeUint16(view, offset + 20, 0);

        return output;
    }

    function createZipBlob(files, modifiedAt) {
        return new Blob([createZipBytes(files, modifiedAt)], {
            type: 'application/zip'
        });
    }

    global.ExporterArchive = {
        prettyJson: prettyJson,
        sanitizePathPart: sanitizePathPart,
        splitShaderSources: splitShaderSources,
        normalizeComments: normalizeComments,
        createZipBytes: createZipBytes,
        createZipBlob: createZipBlob,
        crc32: crc32
    };
})(globalThis);
