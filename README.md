# Shadertoy Archive Exporter

A small Firefox-only extension that exports the active Shadertoy shader page to a ZIP archive. It does not add controls to Shadertoy or modify the site's editor UI; all controls are in the extension toolbar popup.

## Requirements

- Firefox 142 or newer.
- A live `https://www.shadertoy.com/view/...` page.

The saved HTML fixtures in the parent directory are useful references, but actual render captures require the live WebGL canvas.

## Install for development

1. Open `about:debugging#/runtime/this-firefox` in Firefox.
2. Click **Load Temporary Add-on…**.
3. Select this directory's `manifest.json`.
4. Open or reload a Shadertoy shader view page.
5. Click the extension toolbar button.

Temporary add-ons are removed when Firefox closes. For a persistent installation, build and sign the extension through Mozilla Add-ons.

## Export controls

- **Comments JSON** preserves comment bodies as the original BBCode returned by Shadertoy.
- **Visible page screenshot from top** is disabled by default. When enabled, it temporarily pauses the shader, scrolls to `(0, 0)`, captures the visible viewport once, and restores the original scroll/pause state.
- **Resolution** controls the exact drawing-buffer dimensions of timed shader PNGs.
- **Export — jump** renders one frame at each requested time. This is fast but does not reconstruct feedback-buffer history.
- **Export — simulate 60 FPS** renders every frame from zero through the final requested time. This is slower and is intended for feedback/multipass shaders.

The Comments JSON and page screenshot checkbox choices are remembered across popup openings, Shadertoy pages, and browser restarts.

Keep the Shadertoy tab active until the page screenshot has been taken. Shader rendering and archive creation continue in the background after the popup closes.

## ZIP layout

Every file is placed below a sanitized `<shader id> - <shader name>/` directory:

```text
MdVXzw - Squares Background v2/
  shader.json
  comments.json
  page.png
  source/
    00-image.glsl
  renders/
    t000.000s_854x480.png
    t001.000s_854x480.png
    t005.000s_854x480.png
```

All JSON is formatted with two-space indentation and a final newline. Each `shader.json` render pass contains `codeFile` instead of inline `code`, and the exact source text is stored in the referenced UTF-8 `.glsl` file.

This split-source JSON is intentionally not a native Shadertoy import file. To reconstruct one, load each `renderpass[].codeFile`, assign its text to `renderpass[].code`, delete `codeFile`, and then import the resulting JSON.

## Known limitations

- The extension uses Shadertoy's private runtime objects (`gShaderToy` and `mEffect`). A site update can require corresponding exporter changes.
- Resizing/resetting the renderer destroys feedback-buffer history. The extension restores time, resolution, pause state, and scroll position, but the live shader may restart its feedback state after export.
- Webcam, microphone, music, video, keyboard, mouse, and `iDate` behavior may not be completely reproducible.
- The custom ZIP writer uses uncompressed ZIP entries and does not support ZIP64. PNG data is already compressed, and normal shader archives are far below ZIP64 limits.

## Validation

Run:

```bash
node tests/archive.test.js
npx web-ext lint --source-dir . --self-hosted
```

The unit tests cover pretty JSON, split source files, comment preservation, filename sanitizing, and ZIP headers. Final WebGL validation must be performed manually in Firefox with live shaders.

## Privacy

All processing happens locally. The extension does not transmit analytics or exported data anywhere. It requests access only to Shadertoy, and it sends the same authenticated comment request that the open Shadertoy page uses. Exported archives may contain usernames, comments, private/unlisted shader data, and a screenshot of the logged-in page; handle them accordingly.
