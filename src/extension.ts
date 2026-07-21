import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const panels = new Map<string, PreviewPanel>();

/**
 * Compiles the .typ file RenderCV produced into PNGs at a chosen PPI, using the
 * typst + rendercv_fonts packages from RenderCV's own Python environment. Mirrors
 * rendercv's internal compiler setup (fonts, bundled typst package) without
 * importing rendercv itself, which keeps startup fast.
 */
const HIRES_SCRIPT = `
import sys, pathlib, shutil, tempfile, importlib.util
import typst, rendercv_fonts

typ = pathlib.Path(sys.argv[1])
outdir = pathlib.Path(sys.argv[2])
ppi = float(sys.argv[3])

spec = importlib.util.find_spec('rendercv')
bundled = pathlib.Path(spec.submodule_search_locations[0]) / 'renderer' / 'rendercv_typst'
version = None
for line in (bundled / 'typst.toml').read_text(encoding='utf-8').splitlines():
    s = line.strip()
    if s.startswith('version'):
        version = s.split('=', 1)[1].strip().strip('"')
        break
tmp = pathlib.Path(tempfile.mkdtemp(prefix='rendercv-preview-pkg-'))
try:
    pkgdir = tmp / 'preview' / 'rendercv' / version
    pkgdir.mkdir(parents=True)
    shutil.copy2(bundled / 'typst.toml', pkgdir / 'typst.toml')
    shutil.copy2(bundled / 'lib.typ', pkgdir / 'lib.typ')

    for old in outdir.glob('hires_*.png'):
        old.unlink()

    compiler = typst.Compiler(
        root=typ.parent,
        font_paths=list(rendercv_fonts.paths_to_font_folders),
        package_path=tmp,
    )
    result = compiler.compile(input=typ, format='png', ppi=ppi)
    if not isinstance(result, list):
        result = [result]
    for i, page_bytes in enumerate(result, 1):
        (outdir / f'hires_{i}.png').write_bytes(page_bytes)
finally:
    shutil.rmtree(tmp, ignore_errors=True)
`;

export function activate(context: vscode.ExtensionContext) {
  context.subscriptions.push(
    vscode.commands.registerCommand('rendercvPreview.open', () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.languageId !== 'yaml') {
        vscode.window.showErrorMessage('RenderCV Preview: focus a RenderCV YAML file first.');
        return;
      }
      const key = editor.document.uri.toString();
      const existing = panels.get(key);
      if (existing) {
        existing.reveal();
      } else {
        panels.set(key, new PreviewPanel(editor.document, () => panels.delete(key)));
      }
    }),

    vscode.workspace.onDidChangeTextDocument((e) => {
      const panel = panels.get(e.document.uri.toString());
      if (panel && panel.renderOn() === 'type') {
        panel.scheduleRender();
      }
    }),

    vscode.workspace.onDidSaveTextDocument((doc) => {
      panels.get(doc.uri.toString())?.scheduleRender(0);
    }),

    vscode.workspace.onDidCloseTextDocument((doc) => {
      panels.get(doc.uri.toString())?.dispose();
    })
  );
}

export function deactivate() {
  for (const panel of [...panels.values()]) {
    panel.dispose();
  }
}

class PreviewPanel {
  private readonly panel: vscode.WebviewPanel;
  private readonly outDir: string;
  private debounceTimer: NodeJS.Timeout | undefined;
  private rendering = false;
  private renderQueued = false;
  private disposed = false;
  private lastPdf: string | undefined;
  private hiresDisabled = false;
  private hdEnabled = true;

  constructor(
    private readonly doc: vscode.TextDocument,
    private readonly onDispose: () => void
  ) {
    this.outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rendercv-preview-'));

    this.panel = vscode.window.createWebviewPanel(
      'rendercvPreview',
      `Preview ${path.basename(doc.fileName)}`,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.file(this.outDir)],
      }
    );
    this.panel.webview.html = this.html();
    this.panel.onDidDispose(() => this.dispose());
    this.panel.webview.onDidReceiveMessage((msg) => {
      if (msg?.command === 'openPdf' && this.lastPdf && fs.existsSync(this.lastPdf)) {
        const target = this.exportPdf(this.lastPdf);
        vscode.window.setStatusBarMessage(
          `RenderCV: saved ${path.basename(target)} to ${path.dirname(target)}`,
          4000
        );
        vscode.env.openExternal(vscode.Uri.file(target));
      } else if (msg?.command === 'setHd' && typeof msg.value === 'boolean') {
        if (msg.value !== this.hdEnabled) {
          this.hdEnabled = msg.value;
          this.scheduleRender(0);
        }
      }
    });

    this.scheduleRender(0);
  }

  reveal() {
    this.panel.reveal(undefined, true);
  }

  renderOn(): string {
    return vscode.workspace
      .getConfiguration('rendercvPreview')
      .get<string>('renderOn', 'type');
  }

  scheduleRender(delayMs?: number) {
    if (this.disposed) {
      return;
    }
    const delay =
      delayMs ??
      vscode.workspace
        .getConfiguration('rendercvPreview')
        .get<number>('debounceMs', 400);
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => void this.render(), delay);
  }

  private resolveRendercv(): string {
    const configured = vscode.workspace
      .getConfiguration('rendercvPreview')
      .get<string>('rendercvPath', 'rendercv');
    if (configured !== 'rendercv') {
      return configured;
    }
    for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
      const candidate = path.join(dir, 'rendercv');
      if (dir && fs.existsSync(candidate)) {
        return candidate;
      }
    }
    // The GUI-launched VS Code often lacks ~/.local/bin in PATH.
    const fallback = path.join(os.homedir(), '.local', 'bin', 'rendercv');
    return fs.existsSync(fallback) ? fallback : configured;
  }

  /** RenderCV's venv Python, resolved from the CLI entry script's shebang. */
  private venvPython(): string | undefined {
    try {
      const real = fs.realpathSync(this.resolveRendercv());
      const firstLine = fs.readFileSync(real, 'utf8').split('\n', 1)[0];
      if (firstLine.startsWith('#!')) {
        const python = firstLine.slice(2).trim();
        if (fs.existsSync(python)) {
          return python;
        }
      }
    } catch {
      /* fall through */
    }
    return undefined;
  }

  private compileHiresPngs(typFile: string, ppi: number): Promise<boolean> {
    const python = this.venvPython();
    if (!python) {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      cp.execFile(
        python,
        ['-c', HIRES_SCRIPT, typFile, this.outDir, String(ppi)],
        { timeout: 30_000 },
        (err) => resolve(!err)
      );
    });
  }

  private async render(): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (this.rendering) {
      this.renderQueued = true;
      return;
    }
    this.rendering = true;
    this.post({ type: 'status', kind: 'busy', text: 'Rendering…' });

    const docDir = path.dirname(this.doc.fileName);
    // The temp input lives next to the real file so relative paths (photo, etc.) resolve.
    const tempInput = path.join(docDir, `.rendercv-preview-${process.pid}.yaml`);
    const started = Date.now();

    try {
      fs.writeFileSync(tempInput, this.doc.getText());
      const result = await this.spawnRender(tempInput, docDir);

      if (result.code === 0) {
        // Try a sharper compile of the .typ RenderCV just produced; fall back
        // to RenderCV's own 144 PPI PNGs if anything about it fails.
        const typFile = fs.readdirSync(this.outDir).find((f) => f.endsWith('.typ'));
        const previewPpi = vscode.workspace
          .getConfiguration('rendercvPreview')
          .get<number>('previewPpi', 288);
        let ppiUsed = 144;
        if (this.hdEnabled && !this.hiresDisabled && typFile && previewPpi > 144) {
          if (await this.compileHiresPngs(path.join(this.outDir, typFile), previewPpi)) {
            ppiUsed = previewPpi;
          } else {
            this.hiresDisabled = true;
            this.post({ type: 'hdUnavailable' });
          }
        }

        const files = fs.readdirSync(this.outDir);
        const pageFiles = files
          .filter((f) =>
            ppiUsed > 144
              ? f.startsWith('hires_') && f.endsWith('.png')
              : !f.startsWith('hires_') && f.endsWith('.png')
          )
          .sort((a, b) =>
            a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
          );
        const pages = pageFiles.map(
          (f) =>
            this.panel.webview
              .asWebviewUri(vscode.Uri.file(path.join(this.outDir, f)))
              .toString() + `?v=${started}`
        );
        const cssPageWidth = pageFiles.length
          ? this.actualSizeCssWidth(path.join(this.outDir, pageFiles[0]), ppiUsed)
          : undefined;
        this.lastPdf = files
          .filter((f) => f.endsWith('.pdf'))
          .map((f) => path.join(this.outDir, f))[0];
        const elapsed = Date.now() - started;
        this.post({ type: 'pages', pages, cssPageWidth });
        this.post({
          type: 'status',
          kind: 'ok',
          text: `${pages.length} page${pages.length === 1 ? '' : 's'} · ${elapsed} ms · ${new Date().toLocaleTimeString()}`,
        });
      } else {
        this.post({ type: 'error', text: result.output || `rendercv exited with code ${result.code}` });
        this.post({ type: 'status', kind: 'error', text: 'Render failed' });
      }
    } catch (err: unknown) {
      const e = err as NodeJS.ErrnoException;
      const text =
        e.code === 'ENOENT'
          ? `Could not find the rendercv executable ('${this.resolveRendercv()}').\n\nInstall it (e.g. 'uv tool install rendercv') or point the\n'rendercvPreview.rendercvPath' setting at the binary.`
          : String(err);
      this.post({ type: 'error', text });
      this.post({ type: 'status', kind: 'error', text: 'Render failed' });
    } finally {
      try {
        fs.unlinkSync(tempInput);
      } catch {
        /* already gone */
      }
      this.rendering = false;
      if (this.renderQueued) {
        this.renderQueued = false;
        this.scheduleRender(0);
      }
    }
  }

  private spawnRender(
    inputFile: string,
    cwd: string
  ): Promise<{ code: number | null; output: string }> {
    return new Promise((resolve, reject) => {
      const child = cp.spawn(
        this.resolveRendercv(),
        ['render', inputFile, '-o', this.outDir, '-nomd', '-nohtml'],
        { cwd, env: { ...process.env, NO_COLOR: '1' } }
      );
      let output = '';
      child.stdout.on('data', (d) => (output += d));
      child.stderr.on('data', (d) => (output += d));
      const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000);
      child.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timeout);
        // Strip ANSI escapes so the error pane shows plain text.
        resolve({ code, output: output.replace(/\x1b\[[0-9;]*m/g, '') });
      });
    });
  }

  /**
   * CSS width at which the page shows at actual document size: CSS defines
   * 96 px per inch, so actual size = pixelWidth / ppi * 96. Typst (and hence
   * RenderCV's own PNGs) default to 144 PPI with no pHYs metadata.
   */
  private actualSizeCssWidth(pngPath: string, ppi: number): number | undefined {
    try {
      const fd = fs.openSync(pngPath, 'r');
      const header = Buffer.alloc(24);
      fs.readSync(fd, header, 0, 24, 0);
      fs.closeSync(fd);
      const pixelWidth = header.readUInt32BE(16); // IHDR width field
      return Math.round((pixelWidth / ppi) * 96);
    } catch {
      return undefined;
    }
  }

  /**
   * Copy the freshly rendered PDF out of the hidden temp dir into the user's
   * Downloads folder so the opened file has a findable, stable home. Repeated
   * clicks overwrite the same file, keeping it the latest render. Falls back
   * to opening in place if no Downloads folder exists.
   */
  private exportPdf(pdfPath: string): string {
    const downloads = path.join(os.homedir(), 'Downloads');
    if (!fs.existsSync(downloads)) {
      return pdfPath;
    }
    const target = path.join(downloads, path.basename(pdfPath));
    try {
      fs.copyFileSync(pdfPath, target);
      return target;
    } catch {
      return pdfPath;
    }
  }

  private post(message: unknown) {
    if (!this.disposed) {
      void this.panel.webview.postMessage(message);
    }
  }

  dispose() {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.onDispose();
    this.panel.dispose();
    fs.rm(this.outDir, { recursive: true, force: true }, () => undefined);
  }

  private html(): string {
    const nonce = Math.random().toString(36).slice(2);
    const csp = this.panel.webview.cspSource;
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; img-src ${csp}; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  body {
    margin: 0; padding: 0;
    background: var(--vscode-editor-background);
    color: var(--vscode-foreground);
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
  }
  #toolbar {
    position: sticky; top: 0; z-index: 2;
    display: flex; align-items: center; gap: 0.6em;
    padding: 0.4em 0.8em;
    background: var(--vscode-editorWidget-background);
    border-bottom: 1px solid var(--vscode-editorWidget-border, transparent);
  }
  #status { flex: 1; opacity: 0.75; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #status.error { color: var(--vscode-errorForeground); opacity: 1; }
  button {
    font: inherit; color: var(--vscode-button-secondaryForeground);
    background: var(--vscode-button-secondaryBackground);
    border: none; border-radius: 3px; padding: 0.2em 0.7em; cursor: pointer;
  }
  button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  button:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
  #hd.on {
    color: var(--vscode-button-foreground);
    background: var(--vscode-button-background);
  }
  #hd.on:hover { background: var(--vscode-button-hoverBackground); }
  #hd.unavailable { opacity: 0.4; pointer-events: none; }
  #zoom-label { min-width: 3.5em; text-align: center; opacity: 0.75; }
  #pages { padding: 1em; overflow-x: auto; }
  #pages.stale { opacity: 0.45; }
  .page {
    display: block;
    width: var(--page-width, 100%);
    /* VS Code's webview default stylesheet sets img { max-width/max-height: 100% } — undo it. */
    max-width: none;
    max-height: none;
    margin: 0 auto 1em;
    background: #fff;
    box-shadow: 0 2px 12px rgba(0,0,0,0.35);
  }
  #error {
    display: none;
    margin: 1em; padding: 0.8em 1em;
    background: var(--vscode-inputValidation-errorBackground, #5a1d1d);
    border: 1px solid var(--vscode-inputValidation-errorBorder, #be1100);
    border-radius: 4px;
    white-space: pre-wrap;
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 0.9em;
    overflow-x: auto;
  }
  #empty { padding: 3em 1em; text-align: center; opacity: 0.6; }
</style>
</head>
<body>
  <div id="toolbar">
    <span id="status">Starting…</span>
    <button id="zoom-out" title="Zoom out">−</button>
    <span id="zoom-label">Fit</span>
    <button id="zoom-in" title="Zoom in">+</button>
    <button id="zoom-fit" title="Fit pane width">Fit</button>
    <button id="zoom-actual" title="Actual size">100%</button>
    <button id="hd" title="High-resolution preview — turn off if rendering feels sluggish">HD</button>
    <button id="open-pdf" title="Copy the rendered PDF to your Downloads folder and open it">Open PDF</button>
  </div>
  <div id="error"></div>
  <div id="empty">Waiting for the first render…</div>
  <div id="pages"></div>
  <script nonce="${nonce}">
    const vscodeApi = acquireVsCodeApi();
    const statusEl = document.getElementById('status');
    const errorEl = document.getElementById('error');
    const emptyEl = document.getElementById('empty');
    const pagesEl = document.getElementById('pages');
    const zoomLabel = document.getElementById('zoom-label');
    // Zoom model: 'fit' tracks the pane width; 'fixed' is an absolute page width in
    // CSS px, where 100% = actual document size (PNG is 144 PPI, screen is 96 px/in).
    const state = Object.assign(
      { mode: 'fit', zoom: 100, cssPageWidth: 816, hd: true },
      vscodeApi.getState() || {}
    );
    const hdButton = document.getElementById('hd');

    function applyHd() {
      hdButton.classList.toggle('on', state.hd);
      hdButton.setAttribute('aria-pressed', String(state.hd));
    }

    function fitPct() {
      const cs = getComputedStyle(pagesEl);
      const avail = pagesEl.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      return avail > 0 ? (avail / state.cssPageWidth) * 100 : 100;
    }
    function applyZoom() {
      if (state.mode === 'fit') {
        pagesEl.style.setProperty('--page-width', '100%');
        zoomLabel.textContent = 'Fit';
      } else {
        pagesEl.style.setProperty('--page-width', (state.cssPageWidth * state.zoom / 100) + 'px');
        zoomLabel.textContent = Math.round(state.zoom) + '%';
      }
      vscodeApi.setState(state);
    }
    function step(delta) {
      // Stepping out of fit mode starts from the currently displayed scale.
      const current = state.mode === 'fit' ? fitPct() : state.zoom;
      state.zoom = Math.min(400, Math.max(20, Math.round((current + delta) / 10) * 10));
      state.mode = 'fixed';
      applyZoom();
    }
    document.getElementById('zoom-in').addEventListener('click', () => step(10));
    document.getElementById('zoom-out').addEventListener('click', () => step(-10));
    document.getElementById('zoom-fit').addEventListener('click', () => { state.mode = 'fit'; applyZoom(); });
    document.getElementById('zoom-actual').addEventListener('click', () => { state.mode = 'fixed'; state.zoom = 100; applyZoom(); });
    document.getElementById('open-pdf').addEventListener('click', () => vscodeApi.postMessage({ command: 'openPdf' }));
    hdButton.addEventListener('click', () => {
      state.hd = !state.hd;
      applyHd();
      vscodeApi.setState(state);
      vscodeApi.postMessage({ command: 'setHd', value: state.hd });
    });
    applyZoom();
    applyHd();
    // Sync the extension with the (possibly restored) toggle state.
    vscodeApi.postMessage({ command: 'setHd', value: state.hd });

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (msg.type === 'status') {
        statusEl.textContent = msg.text;
        statusEl.className = msg.kind === 'error' ? 'error' : '';
        if (msg.kind === 'busy') pagesEl.classList.add('stale');
        if (msg.kind === 'ok') pagesEl.classList.remove('stale');
      } else if (msg.type === 'pages') {
        emptyEl.style.display = 'none';
        errorEl.style.display = 'none';
        pagesEl.classList.remove('stale');
        if (msg.cssPageWidth) { state.cssPageWidth = msg.cssPageWidth; applyZoom(); }
        // Reuse <img> nodes when the page count is unchanged so scroll position survives.
        const existing = pagesEl.querySelectorAll('img.page');
        if (existing.length === msg.pages.length) {
          msg.pages.forEach((src, i) => { existing[i].src = src; });
        } else {
          pagesEl.textContent = '';
          for (const src of msg.pages) {
            const img = document.createElement('img');
            img.className = 'page';
            img.src = src;
            img.alt = 'Rendered CV page';
            pagesEl.appendChild(img);
          }
        }
      } else if (msg.type === 'hdUnavailable') {
        hdButton.classList.add('unavailable');
        hdButton.classList.remove('on');
        hdButton.title = 'High-resolution preview unavailable (could not reach RenderCV\\'s typst compiler)';
      } else if (msg.type === 'error') {
        emptyEl.style.display = 'none';
        errorEl.textContent = msg.text;
        errorEl.style.display = 'block';
        pagesEl.classList.add('stale');
      }
    });
  </script>
</body>
</html>`;
  }
}
