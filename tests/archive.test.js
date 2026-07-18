'use strict';

const assert = require('node:assert/strict');

require('../lib/archive.js');

const archive = global.ExporterArchive;

function testPrettyJson() {
    assert.equal(archive.prettyJson({ a: 1 }), '{\n  "a": 1\n}\n');
}

function testFilenameSanitizing() {
    assert.equal(archive.sanitizePathPart('  A/B:*?  '), 'A-B---');
    assert.equal(archive.sanitizePathPart('CON'), '_CON');
    assert.equal(archive.sanitizePathPart('...'), 'untitled');
}

function testSplitShaderSources() {
    const original = {
        ver: '0.1',
        renderpass: [
            {
                type: 'image',
                name: 'Image',
                code: 'line 1\nline 2',
                inputs: [],
                outputs: []
            },
            {
                type: 'buffer',
                name: 'Buffer A',
                code: '',
                inputs: [],
                outputs: []
            }
        ]
    };
    const result = archive.splitShaderSources(original);

    assert.equal(original.renderpass[0].code, 'line 1\nline 2');
    assert.equal(result.shader.renderpass[0].code, undefined);
    assert.equal(result.shader.renderpass[0].codeFile, 'source/00-image.glsl');
    assert.equal(result.shader.renderpass[1].codeFile, 'source/01-buffer-a.glsl');
    assert.deepEqual(result.sourceFiles, [
        { path: 'source/00-image.glsl', data: 'line 1\nline 2' },
        { path: 'source/01-buffer-a.glsl', data: '' }
    ]);
}

function testComments() {
    const result = archive.normalizeComments({
        id: ['c1'],
        username: ['user/name'],
        userpicture: ['/img/profile.jpg'],
        date: [1],
        text: ['[b]hello[/b] <script>'],
        hidden: [1],
        future: ['preserved'],
        result: 1
    });

    assert.equal(result.comments.length, 1);
    assert.equal(result.comments[0].id, 'c1');
    assert.equal(result.comments[0].bbcode, '[b]hello[/b] <script>');
    assert.equal(result.comments[0].hidden, true);
    assert.equal(result.comments[0].sourceFields.future, 'preserved');
    assert.equal(result.sourceFields.result, 1);
    assert.match(result.comments[0].userUrl, /user%2Fname$/);
}

function testZip() {
    const bytes = archive.createZipBytes(
        [
            { path: 'Shader/source/image.glsl', data: 'void main() {}' },
            { path: 'Shader/shader.json', data: '{}\n' }
        ],
        new Date('2026-01-02T03:04:06Z')
    );
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    assert.equal(view.getUint32(0, true), 0x04034b50);
    assert.equal(view.getUint32(bytes.length - 22, true), 0x06054b50);
    assert.equal(view.getUint16(bytes.length - 12, true), 2);
    assert.throws(
        () => archive.createZipBytes([{ path: '../escape', data: '' }]),
        /Unsafe ZIP path/
    );
}

testPrettyJson();
testFilenameSanitizing();
testSplitShaderSources();
testComments();
testZip();

console.log('archive tests passed');
