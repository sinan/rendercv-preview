# Changelog

## 0.1.6

- Added a screenshot to the README.

## 0.1.5

- Renamed the PDF button to **Open PDF**, and it now copies the render to your
  Downloads folder before opening, instead of opening from a hidden temp directory.

## 0.1.4

- Added an **HD** toggle to the toolbar (on by default) so high-resolution
  rendering can be turned off if it feels sluggish.

## 0.1.3

- Preview images now render at 288 PPI for crisp text on Retina displays.
  Display size is unchanged; configurable via `rendercvPreview.previewPpi`.

## 0.1.2

- Zoom is now document-style: **100% means actual size**, independent of pane
  width, with **Fit** as a separate mode. Added a 100% button.
- Fixed zoom-in being clamped by the webview's default `img { max-width: 100% }`.

## 0.1.1

- Fixed the page image being capped at pane width, which blocked zooming in.

## 0.1.0

- Initial release: debounced live preview, in-place page updates, error pane,
  zoom controls, and temp-folder rendering that leaves `rendercv_output/` alone.
