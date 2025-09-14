import * as vscode from 'vscode';
import * as path from 'path';

/**
 * Main function executed when the extension is activated.
 */
export function activate(context: vscode.ExtensionContext) {
  // Create and register the provider for the view shown in the sidebar.
  // The view ID "combine-selected-open-files-view" must match package.json.
  const provider = new CombineFilesViewProvider(context.extensionUri);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      'combine-selected-open-files-view',
      provider
    )
  );
}

/**
 * Webview view provider for the "Combine Selected Open Files" view.
 * - Pushes live updates to the webview when tabs/documents change.
 * - Preserves user selection across re-renders and across view hide/show using webview state.
 * - Copies selected paths to clipboard using the latest state at click time.
 * - Combines current (latest) contents by reopening selected URIs on demand.
 */
class CombineFilesViewProvider implements vscode.WebviewViewProvider {
  private _view?: vscode.WebviewView;

  constructor(private readonly _extensionUri: vscode.Uri) {}

  /**
   * Called by VS Code each time the view is revealed.
   */
  public resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ) {
    this._view = webviewView;

    // Enable scripts in the Webview and allow access to local resources.
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this._extensionUri],
    };

    // Set the HTML content that the Webview will display.
    webviewView.webview.html = this._getWebviewContent(webviewView.webview);

    // Debounced refresher to avoid spamming the webview on bursty events.
    let refreshTimer: NodeJS.Timeout | undefined;
    const scheduleRefresh = () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        void postOpenFiles();
      }, 200);
    };

    // Helper: fetch open files and post to the webview.
    const postOpenFiles = async () => {
      if (!this._view) return;
      const files = await getOpenFiles();
      this._view.webview.postMessage({ command: 'updateFiles', files });
    };

    // Initial load.
    void postOpenFiles();

    // Live updates: react to tab/document lifecycle changes.
    const disposables: vscode.Disposable[] = [];

    // Tabs opened/closed/moved/changed.
    disposables.push(
      vscode.window.tabGroups.onDidChangeTabs(() => scheduleRefresh())
    );

    // Documents opened/closed/saved.
    disposables.push(
      vscode.workspace.onDidOpenTextDocument(() => scheduleRefresh()),
      vscode.workspace.onDidCloseTextDocument(() => scheduleRefresh()),
      vscode.workspace.onDidSaveTextDocument(() => scheduleRefresh())
    );

    // File system renames (keep displayed paths fresh).
    disposables.push(
      vscode.workspace.onDidRenameFiles(() => scheduleRefresh())
    );

    // Optional: when the active editor changes, refresh the list too.
    disposables.push(
      vscode.window.onDidChangeActiveTextEditor(() => scheduleRefresh())
    );

    // Ensure we dispose listeners when the view is destroyed.
    webviewView.onDidDispose(() => {
      for (const d of disposables) d.dispose();
    });

    // Listen for messages from the Webview UI (JavaScript).
    webviewView.webview.onDidReceiveMessage(async (message) => {
      switch (message.command) {
        // Webview explicitly asks for the files (also used at first paint).
        case 'getFiles': {
          await postOpenFiles();
          return;
        }

        // Combine: open each URI *now* to read the latest text.
        case 'generateFile': {
          try {
            const uris: string[] | undefined = message.uris;
            let combined = '';

            if (Array.isArray(uris) && uris.length > 0) {
              const parts: string[] = [];
              for (const uriStr of uris) {
                const uri = vscode.Uri.parse(uriStr);
                try {
                  const doc = await vscode.workspace.openTextDocument(uri);
                  const rel =
                    uri.scheme === 'untitled'
                      ? '(Untitled)'
                      : vscode.workspace.asRelativePath(uri.fsPath || uri.path);
                  parts.push(`// ===== File: ${rel} =====\n\n${doc.getText()}`);
                } catch (e) {
                  console.error(`Failed to read: ${uriStr}`, e);
                  parts.push(`// ===== File: (unreadable) ${uriStr} =====\n\n`);
                }
              }
              combined = parts.join('\n\n');
            } else if (typeof message.text === 'string') {
              // Back-compat fallback if the webview sends raw text.
              combined = message.text;
            } else {
              vscode.window.showWarningMessage('No files selected to combine.');
              return;
            }

            const newDocument = await vscode.workspace.openTextDocument({
              content: combined,
              language: 'text', // plain text
            });

            await vscode.window.showTextDocument(newDocument);
          } catch (e) {
            console.error('Failed to create/show the combined document', e);
            vscode.window.showErrorMessage('Failed to create the combined document.');
          }
          return;
        }

        // Copy the selected file paths to the clipboard using URIs provided by the webview.
        case 'copyPaths': {
          try {
            const uris: string[] = Array.isArray(message.uris) ? message.uris : [];
            const paths: string[] = [];

            for (const uriStr of uris) {
              const uri = vscode.Uri.parse(uriStr);

              // Try opening to reflect the current state; ignore errors and still derive a path.
              try {
                await vscode.workspace.openTextDocument(uri);
              } catch {
                // If the URI became invalid due to a just-happened rename, fall back gracefully.
              }

              const rel =
                uri.scheme === 'untitled'
                  ? '(Untitled)'
                  : vscode.workspace.asRelativePath(uri.fsPath || uri.path);

              paths.push(rel);
            }

            await vscode.env.clipboard.writeText(paths.join('\n'));
            vscode.window.showInformationMessage('Copied selected paths to clipboard.');
          } catch (e) {
            console.error('Failed to copy paths to clipboard', e);
            vscode.window.showErrorMessage('Failed to copy paths to clipboard.');
          }
          return;
        }
      }
    });
  }

  /**
   * Build Webview HTML content.
   */
  private _getWebviewContent(webview: vscode.Webview): string {
    // Note: This is plain HTML/JS executed inside the webview sandbox.
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta
    http-equiv="Content-Security-Policy"
    content="default-src 'none'; img-src \${webview.cspSource} https:; script-src 'unsafe-inline' \${webview.cspSource}; style-src 'unsafe-inline' \${webview.cspSource};"
  />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Combine Selected Open Files</title>
  <style>
    body {
      font-family: var(--vscode-font-family);
      background-color: var(--vscode-editor-background);
      color: var(--vscode-editor-foreground);
      padding: 1rem;
    }

    h1 {
      font-size: 1.2rem;
      margin: 0 0 0.75rem 0;
    }

    /* Each row is a label so any click toggles the checkbox */
    .file-item {
      display: flex;
      align-items: flex-start;
      gap: 0.5rem;
      padding: 0.4rem 0.25rem;
      border-radius: 2px;
      width: 100%;
      cursor: pointer;
      user-select: none;
    }
    .file-item:hover {
      background-color: var(--vscode-list-hoverBackground);
    }
    .file-item input[type="checkbox"] {
      margin-top: 0.2rem;
      flex: 0 0 auto;
    }
    .file-text {
      flex: 1 1 auto;
      min-width: 0; /* allow text to wrap properly */
    }
    .file-name {
      display: block;
      overflow-wrap: anywhere;
    }
    .file-path {
      display: block;
      font-size: 0.8em;
      color: var(--vscode-descriptionForeground);
      overflow-wrap: anywhere;
    }

    button {
      background-color: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border: 1px solid var(--vscode-button-border, transparent);
      padding: 0.5rem 1rem;
      margin-top: 1rem;
      cursor: pointer;
      border-radius: 2px;
      width: 100%;
    }
    button:hover {
      background-color: var(--vscode-button-hoverBackground);
    }
    button:disabled {
      opacity: 0.6;
      filter: grayscale(0.3);
      cursor: not-allowed;
      pointer-events: none;
    }
    button:disabled:hover {
      background-color: var(--vscode-button-background);
    }

    .selection-controls {
      display: flex;
      gap: 1rem;
      margin-top: 0.5rem;
      margin-bottom: 0.5rem;
    }
    .link-button {
      background: none;
      border: none;
      color: var(--vscode-textLink-foreground); /* Base color */
      cursor: pointer;
      padding: 0;
      font-size: 0.9em;
      text-decoration: none; /* No underline by default */
    }

    .hidden {
      display: none !important;
    }
  </style>
</head>
<body>
  <h1>Combine Selected Open Files</h1>

  <div class="selection-controls">
    <button id="select-all-button" class="link-button" type="button">Select All</button>
    <button id="unselect-all-button" class="link-button" type="button">Unselect All</button>
  </div>

  <div id="file-list" class="file-list">
    <p id="loading">Loading open files...</p>
  </div>

  <button id="combine-button" class="hidden" type="button" disabled>Combine & Generate File</button>
  <button id="copy-paths-button" class="hidden" type="button" style="margin-top: 0.5rem;" disabled>Copy Selected Paths</button>

  <script>
    // Acquire the VS Code API for messaging between Webview and extension host.
    const vscode = acquireVsCodeApi();

    // --- Persistent selection across hide/show using webview state ---
    // We'll store an array of selected URIs in the webview state.
    const savedState = vscode.getState() || {};
    const savedSelectedUris = Array.isArray(savedState.selectedUris) ? savedState.selectedUris : [];

    // Cache DOM references.
    const fileListDiv = document.getElementById('file-list');
    const combineButton = document.getElementById('combine-button');
    const copyPathsButton = document.getElementById('copy-paths-button');
    const loadingMessage = document.getElementById('loading');
    const selectAllButton = document.getElementById('select-all-button');
    const unselectAllButton = document.getElementById('unselect-all-button');

    let fileData = [];
    // Persist selection by URI across refreshes. Default is "unchecked".
    let selectionState = new Map(); // Map<string /*uri*/, boolean>

    // Initialize selection state from saved URIs.
    for (const uri of savedSelectedUris) {
      selectionState.set(uri, true);
    }

    // Save current selection to webview state (persist across view hide/show).
    function persistSelection() {
      const selectedUris = [];
      for (const [uri, checked] of selectionState.entries()) {
        if (checked) selectedUris.push(uri);
      }
      vscode.setState({ selectedUris });
    }

    // Reconcile selection state whenever the file list changes:
    // - Keep previous selection for URIs that still exist.
    // - Initialize new URIs as "false" (unchecked).
    function reconcileSelectionState(files) {
      const existingUris = new Set(files.map(f => f.uri));
      const next = new Map();
      // Keep only URIs that still exist.
      for (const [uri, checked] of selectionState.entries()) {
        if (existingUris.has(uri)) next.set(uri, checked === true);
      }
      // Ensure all current files have an entry (default false).
      for (const f of files) {
        if (!next.has(f.uri)) next.set(f.uri, false);
      }
      selectionState = next;
      persistSelection();
    }

    // Retrieve selected URIs based on state (not the DOM).
    function getSelectedUris() {
      return fileData.filter(f => selectionState.get(f.uri) === true).map(f => f.uri);
    }

    // Update the enabled/disabled state of action buttons based on selection.
    function updateButtonsState() {
      const hasSelection = getSelectedUris().length > 0;
      combineButton.disabled = !hasSelection;
      copyPathsButton.disabled = !hasSelection;
    }

    // Handle messages from the extension host (TypeScript).
    window.addEventListener('message', (event) => {
      const message = event.data;
      if (message.command === 'updateFiles') {
        fileData = message.files;
        reconcileSelectionState(fileData);
        renderFileList();
      }
    });

    // Render the list of open files as rows where each row is a <label> that wraps the checkbox and text.
    function renderFileList() {
      if (!fileData || fileData.length === 0) {
        loadingMessage.textContent = 'No text files are open.';
        combineButton.classList.add('hidden');
        copyPathsButton.classList.add('hidden');
        document.querySelector('.selection-controls').style.display = 'none';
        return;
      }

      document.querySelector('.selection-controls').style.display = 'flex';
      fileListDiv.innerHTML = '';

      fileData.forEach((file, index) => {
        // <label class="file-item">
        const row = document.createElement('label');
        row.className = 'file-item';

        // <input type="checkbox" id="file-\${index}" data-index="\${index}">
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.id = \`file-\${index}\`;
        checkbox.dataset.index = String(index);
        checkbox.dataset.uri = file.uri;
        // Restore from state (default false).
        checkbox.checked = selectionState.get(file.uri) === true;

        // <span class="file-text"> ... </span>
        const textWrap = document.createElement('span');
        textWrap.className = 'file-text';

        const nameSpan = document.createElement('span');
        nameSpan.className = 'file-name';
        nameSpan.textContent = file.name;

        const pathSpan = document.createElement('span');
        pathSpan.className = 'file-path';
        pathSpan.textContent = file.path;

        textWrap.appendChild(nameSpan);
        textWrap.appendChild(pathSpan);

        row.appendChild(checkbox);
        row.appendChild(textWrap);

        fileListDiv.appendChild(row);
      });

      loadingMessage.style.display = 'none';
      combineButton.classList.remove('hidden');
      copyPathsButton.classList.remove('hidden');
      updateButtonsState();
    }

    // Listen for checkbox state changes to update button states and persist selection.
    fileListDiv.addEventListener('change', (e) => {
      const t = e.target;
      if (t && t.matches && t.matches('input[type="checkbox"]')) {
        const uri = t.dataset.uri;
        if (uri) selectionState.set(uri, t.checked);
        persistSelection();
        updateButtonsState();
      }
    });

    // Select all checkboxes (and persist state).
    selectAllButton.addEventListener('click', () => {
      const checkboxes = document.querySelectorAll('#file-list input[type="checkbox"]');
      checkboxes.forEach((checkbox) => {
        checkbox.checked = true;
        const uri = checkbox.dataset.uri;
        if (uri) selectionState.set(uri, true);
      });
      persistSelection();
      updateButtonsState();
    });

    // Unselect all checkboxes (and persist state).
    unselectAllButton.addEventListener('click', () => {
      const checkboxes = document.querySelectorAll('#file-list input[type="checkbox"]');
      checkboxes.forEach((checkbox) => {
        checkbox.checked = false;
        const uri = checkbox.dataset.uri;
        if (uri) selectionState.set(uri, false);
      });
      persistSelection();
      updateButtonsState();
    });

    // Combine selected files: send URIs to the extension to fetch latest content.
    combineButton.addEventListener('click', () => {
      const uris = getSelectedUris();
      if (uris.length === 0) return;
      vscode.postMessage({
        command: 'generateFile',
        uris
      });
    });

    // Copy selected file paths (newline-separated) to the clipboard via the extension host (fresh at click time).
    copyPathsButton.addEventListener('click', () => {
      const uris = getSelectedUris();
      if (uris.length === 0) return;
      vscode.postMessage({
        command: 'copyPaths',
        uris
      });
    });

    // Initial request to populate the list.
    vscode.postMessage({ command: 'getFiles' });
  </script>
</body>
</html>`;
  }
}

/**
 * Async function to retrieve information about currently opened text files.
 * Returns name, relative path, and URI string. (No file contents here.)
 */
async function getOpenFiles(): Promise<{ name: string; path: string; uri: string }[]> {
  // Collect all tabs across all tab groups.
  const tabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs);

  // Map each tab to a file descriptor if it's a text tab.
  const filePromises = tabs.map(async (tab) => {
    if (tab.input instanceof vscode.TabInputText) {
      const uri = tab.input.uri;
      try {
        // Untitled（未保存）ドキュメントは無視する
        if (uri.scheme === 'untitled') {
          return null;
        }
        // Best-effort readable path for display; support untitled as well.
        const rel =
          uri.scheme === 'untitled'
            ? '(Untitled)'
            : vscode.workspace.asRelativePath(uri.fsPath || uri.path);

        return {
          name: path.basename(uri.fsPath || uri.path),
          path: rel,
          uri: uri.toString(),
        };
      } catch (e) {
        console.error(`Could not read file: ${uri.toString()}`, e);
        return null;
      }
    }
    return null;
  });

  const files = await Promise.all(filePromises);
  // Filter out files that couldn't be read (null).
  return files.filter((f): f is { name: string; path: string; uri: string } => f !== null);
}

/**
 * Called when the extension is deactivated (no-op for now).
 */
export function deactivate() {}
