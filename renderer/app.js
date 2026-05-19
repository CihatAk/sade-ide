'use strict';
/* ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   SADE IDE — Renderer / App Logic
   ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ */

const { ipcRenderer } = require('electron');
const path            = require('path');
const fs              = require('fs');

// ─── State ────────────────────────────────────────────────────────────────────
let editor        = null;    // Monaco editor instance
let diffEditor    = null;    // Monaco diff editor instance
let isSplitView   = false;
let monacoReady   = false;
let projectRoot   = null;
let openTabs      = [];      // [{path, model, viewState, dirty}]
let activeTab     = null;    // path string
let expandedDirs  = new Set();
let recentFiles   = JSON.parse(localStorage.getItem('recent') || '[]');
let panelVisible  = true;
let sidebarPanel  = 'explorer';
let isRunning     = false;
let termHistory   = [];
let termHistIdx   = -1;
let diagnostics  = {};
let breakpoints   = new Map(); // filePath -> Set<lineNumber>
let debugSession  = null;
let lspProcess    = null;
let lspClient     = null;
let lspConnected  = false;
let workspace     = null;     // Workspace configuration
let projects      = [];       // List of projects in workspace

// ─── IPC helpers ─────────────────────────────────────────────────────────────
const ipc = {
  readDir    : d  => ipcRenderer.invoke('fs-readdir', d),
  readFile   : f  => ipcRenderer.invoke('fs-read', f),
  writeFile  : (f,c) => ipcRenderer.invoke('fs-write', f, c),
  createFile : f  => ipcRenderer.invoke('fs-create', f),
  mkdir      : d  => ipcRenderer.invoke('fs-mkdir', d),
  deleteFile : f  => ipcRenderer.invoke('fs-delete', f),
  rename     : (o,n)=> ipcRenderer.invoke('fs-rename', o, n),
  exists     : f  => ipcRenderer.invoke('fs-exists', f),
  openFile   : ()  => ipcRenderer.invoke('dialog-open-file'),
  saveDialog : n  => ipcRenderer.invoke('dialog-save-file', n),
  openFolder : ()  => ipcRenderer.invoke('dialog-open-folder'),
  confirm    : (m,d)=> ipcRenderer.invoke('dialog-confirm', m, d),
  info       : ()  => ipcRenderer.invoke('get-info'),
  spawnLSP   : (exe, args) => ipcRenderer.invoke('spawn-lsp', exe, args),
  killLSP    : () => ipcRenderer.send('kill-lsp'),
  gitStatus  : p  => ipcRenderer.invoke('git-status', p),
  gitCommit  : (p,m)=> ipcRenderer.invoke('git-commit', p, m),
  gitBranches: p  => ipcRenderer.invoke('git-branches', p),
  gitCheckout: (p,b)=> ipcRenderer.invoke('git-checkout', p, b),
  gitCreateBranch: (p,b)=> ipcRenderer.invoke('git-create-branch', p, b),
  gitDiff    : (p,f)=> ipcRenderer.invoke('git-diff', p, f),
  gitPull    : p  => ipcRenderer.invoke('git-pull', p),
  gitPush    : p  => ipcRenderer.invoke('git-push', p),
  runTask    : (n,c,d)=> ipcRenderer.invoke('run-task', n, c, d),
  loadTasks  : p  => ipcRenderer.invoke('load-tasks', p),
  runTests   : (f,c)=> ipcRenderer.invoke('run-tests', f, c),
  discoverTests: p => ipcRenderer.invoke('discover-tests', p),
  profileRun : (f,c)=> ipcRenderer.invoke('profile-run', f, c),
  debugStart : exe => ipcRenderer.invoke('debug-start', exe),
  debugBreakpoint: (file, line) => ipcRenderer.invoke('debug-breakpoint', file, line),
  debugBreakpointDelete: id => ipcRenderer.invoke('debug-breakpoint-delete', id),
  debugContinue: () => ipcRenderer.invoke('debug-continue'),
  debugStep: () => ipcRenderer.invoke('debug-step'),
  debugStepIn: () => ipcRenderer.invoke('debug-step-in'),
  debugStepOut: () => ipcRenderer.invoke('debug-step-out'),
  debugVariables: () => ipcRenderer.invoke('debug-variables'),
  debugEvaluate: expr => ipcRenderer.invoke('debug-evaluate', expr),
  debugStop: () => ipcRenderer.send('debug-stop'),
};

// ─── LSP Client ───────────────────────────────────────────────────────────────
let lspRequestId = 0;
const lspRequestHandlers = new Map();

function sendLSPRequest(method, params) {
  return new Promise((resolve, reject) => {
    const id = ++lspRequestId;
    const request = {
      jsonrpc: '2.0',
      id: id,
      method: method,
      params: params
    };

    lspRequestHandlers.set(id, { resolve, reject });

    const content = `Content-Length: ${JSON.stringify(request).length}\r\n\r\n${JSON.stringify(request)}`;
    ipcRenderer.send('lsp-stdin', content);

    // Timeout after 10 seconds, but don't fail on initialize
    setTimeout(() => {
      if (lspRequestHandlers.has(id)) {
        lspRequestHandlers.delete(id);
        if (method === 'initialize') {
          // For initialize, resolve with a default response instead of rejecting
          resolve({ result: { capabilities: {} } });
        } else {
          reject(new Error(`LSP request timeout: ${method}`));
        }
      }
    }, 10000);
  });
}

function handleLSPResponse(data) {
  try {
    // Parse JSON-RPC messages (may be multiple in one chunk)
    const messages = data.split('\r\n\r\n').filter(m => m.trim());
    for (const msg of messages) {
      const lines = msg.split('\r\n');
      let jsonStr = '';
      let foundContent = false;
      for (const line of lines) {
        if (foundContent) jsonStr += line;
        if (line.startsWith('Content-Length:')) foundContent = true;
        if (line === '' && foundContent) break;
      }
      if (jsonStr) {
        const response = JSON.parse(jsonStr);
        if (response.id && lspRequestHandlers.has(response.id)) {
          const handler = lspRequestHandlers.get(response.id);
          lspRequestHandlers.delete(response.id);
          if (response.error) {
            handler.reject(response.error);
          } else {
            handler.resolve(response.result);
          }
        } else if (response.method) {
          // Handle LSP notifications
          handleLSPNotification(response);
        }
      }
    }
  } catch (e) {
    console.error('Failed to parse LSP response:', e);
  }
}

function handleLSPNotification(notification) {
  if (notification.method === 'textDocument/publishDiagnostics') {
    const params = notification.params;
    const uri = params.uri;
    const diag = params.diagnostics;
    diagnostics[uri] = diag;
    updateDiagnosticsMarkers(uri);
  }
}

function updateDiagnosticsMarkers(uri) {
  if (!editor || !activeTab) return;
  const tab = openTabs.find(t => t.path === activeTab);
  if (!tab) return;

  const model = tab.model;
  const fileUri = `file:///${activeTab.replace(/\\/g, '/')}`;
  const diags = diagnostics[fileUri] || [];

  monaco.editor.setModelMarkers(model, 'sade', diags.map(d => ({
    severity: convertLSPSeverity(d.severity),
    message: d.message,
    startLineNumber: d.range.start.line + 1,
    startColumn: d.range.start.character + 1,
    endLineNumber: d.range.end.line + 1,
    endColumn: d.range.end.character + 1,
    code: d.code
  })));

  // Update status bar error count
  const errors = diags.filter(d => d.severity === 1).length;
  const warnings = diags.filter(d => d.severity === 2).length;
  document.getElementById('sb-err-count').textContent = errors;
  document.getElementById('sb-warn-count').textContent = warnings;
}

function convertLSPSeverity(severity) {
  switch (severity) {
    case 1: return monaco.MarkerSeverity.Error;
    case 2: return monaco.MarkerSeverity.Warning;
    case 3: return monaco.MarkerSeverity.Info;
    case 4: return monaco.MarkerSeverity.Hint;
    default: return monaco.MarkerSeverity.Info;
  }
}

function convertLSPCompletionKind(kind) {
  const kindMap = {
    'text': monaco.languages.CompletionItemKind.Text,
    'method': monaco.languages.CompletionItemKind.Method,
    'function': monaco.languages.CompletionItemKind.Function,
    'constructor': monaco.languages.CompletionItemKind.Constructor,
    'field': monaco.languages.CompletionItemKind.Field,
    'variable': monaco.languages.CompletionItemKind.Variable,
    'class': monaco.languages.CompletionItemKind.Class,
    'interface': monaco.languages.CompletionItemKind.Interface,
    'module': monaco.languages.CompletionItemKind.Module,
    'property': monaco.languages.CompletionItemKind.Property,
    'unit': monaco.languages.CompletionItemKind.Unit,
    'value': monaco.languages.CompletionItemKind.Value,
    'enum': monaco.languages.CompletionItemKind.Enum,
    'keyword': monaco.languages.CompletionItemKind.Keyword,
    'snippet': monaco.languages.CompletionItemKind.Snippet,
    'color': monaco.languages.CompletionItemKind.Color,
    'file': monaco.languages.CompletionItemKind.File,
    'reference': monaco.languages.CompletionItemKind.Reference,
    'folder': monaco.languages.CompletionItemKind.Folder,
    'enumMember': monaco.languages.CompletionItemKind.EnumMember,
    'constant': monaco.languages.CompletionItemKind.Constant,
    'struct': monaco.languages.CompletionItemKind.Struct,
    'event': monaco.languages.CompletionItemKind.Event,
    'operator': monaco.languages.CompletionItemKind.Operator,
    'typeParameter': monaco.languages.CompletionItemKind.TypeParameter
  };
  return kindMap[kind] || monaco.languages.CompletionItemKind.Text;
}

async function startLSP() {
  const info = await ipc.info();
  const lspExe = path.join(info.sadeRoot, 'sade_lsp.exe');

  const result = await ipc.spawnLSP(lspExe, ['--stdio']);
  if (result.success) {
    lspConnected = true;
    document.getElementById('sb-lsp-dot').classList.remove('offline');
    appendTerminal(`LSP Server started (PID: ${result.pid})\n`, 'info');

    // Initialize LSP
    await sendLSPRequest('initialize', {
      processId: process.pid,
      rootUri: `file:///${info.sadeRoot.replace(/\\/g, '/')}`,
      capabilities: {
        textDocument: {
          hover: { dynamicRegistration: true },
          completion: { dynamicRegistration: true },
          diagnostics: { dynamicRegistration: true }
        }
      }
    });

    // Send initialized notification
    await sendLSPRequest('initialized', {});
  } else {
    appendTerminal(`LSP Server failed to start: ${result.error}\n`, 'err');
    document.getElementById('sb-lsp-dot').classList.add('offline');
  }
}

async function openDocumentInLSP(filePath) {
  if (!lspConnected) return;
  
  const content = await ipc.readFile(filePath);
  if (!content.ok) return;

  await sendLSPRequest('textDocument/didOpen', {
    textDocument: {
      uri: `file:///${filePath.replace(/\\/g, '/')}`,
      languageId: 'sade',
      version: 1,
      text: content.content
    }
  });
}

async function changeDocumentInLSP(filePath, content) {
  if (!lspConnected) return;

  await sendLSPRequest('textDocument/didChange', {
    textDocument: {
      uri: `file:///${filePath.replace(/\\/g, '/')}`,
      version: 2
    },
    contentChanges: [{ text: content }]
  });
}

// LSP IPC listeners
ipcRenderer.on('lsp-stdout', (_, data) => handleLSPResponse(data));
ipcRenderer.on('lsp-stderr', (_, data) => appendTerminal(`LSP stderr: ${data}`, 'err'));
ipcRenderer.on('lsp-exit', (_, code) => {
  lspConnected = false;
  document.getElementById('sb-lsp-dot').classList.add('offline');
  appendTerminal(`LSP Server exited (${code})\n`, code === 0 ? 'info' : 'err');
});
ipcRenderer.on('lsp-error', (_, error) => {
  lspConnected = false;
  document.getElementById('sb-lsp-dot').classList.add('offline');
  appendTerminal(`LSP Server error: ${error}\n`, 'err');
});

// ─── Monaco init ─────────────────────────────────────────────────────────────
function initMonaco() {
  // Register Sade language
  monaco.languages.register({ id: 'sade', extensions: ['.sade', '.sd'], aliases: ['Sade'] });

  monaco.languages.setMonarchTokensProvider('sade', {
    keywords: ['fn','if','else','elif','while','for','in','to','step','do','switch','case','default',
               'return','break','continue','true','false','nil','not','and','or','import','export',
               'from','as','let','const','var','match','when','try','catch','finally','throw',
               'async','await','yield','with','super','this','static','public','private',
               'protected','interface','implements','type','enum','struct','union','new',
               'delete','typeof','instanceof','class','extends','function','actor','spawn',
               'send','receive','macro','atomic','immutable','module','namespace','result',
               'ok','error','unique','shared','dependent','linear'],
    builtins: ['print','input','len','push','pop','type','range','keys','upper',
               'lower','trim','contains','split','join','str','num','int','floor',
               'ceil','round','abs','sqrt','max','min','map','filter','forEach',
               'reflect','cast','immutable_array','immutable_set','curry','dependent_type',
               'linear_consume','memoize','lazy','force'],

    tokenizer: {
      root: [
        [/\/\/.*$/,       'comment'],
        [/\/\*/, { token:'comment', next:'@comment' }],
        [/"(?:[^"\\]|\\.)*"/,  'string'],
        [/'(?:[^'\\]|\\.)*'/,  'string'],
        [/\b(fn)\s+([a-zA-Z_]\w*)/, ['keyword','function']],
        [/[a-zA-Z_]\w*/,  {
          cases: {
            '@keywords': 'keyword',
            '@builtins': 'type',
            '@default':  'identifier'
          }
        }],
        [/\d+(\.\d+)?([eE][+-]?\d+)?/, 'number'],
        [/[+\-*/%=<>!&|^~?:]+/,        'operator'],
        [/[{}()\[\]]/,                  'delimiter.bracket'],
        [/[,;]/,                        'delimiter'],
      ],
      comment: [
        [/[^/*]+/, 'comment'],
        [/\*\//,   { token:'comment', next:'@pop' }],
        [/[/*]/,   'comment'],
      ],
    }
  });

  monaco.languages.setLanguageConfiguration('sade', {
    comments: { lineComment: '//', blockComment: ['/*','*/'] },
    brackets: [['{','}'],['[',']'],['(',')']],
    autoClosingPairs: [
      {open:'{',close:'}'},
      {open:'[',close:']'},
      {open:'(',close:')'},
      {open:'"',close:'"'},
      {open:"'",close:"'"},
    ],
    surroundingPairs: [
      {open:'{',close:'}'},
      {open:'[',close:']'},
      {open:'(',close:')'},
      {open:'"',close:'"'},
    ],
    indentationRules: {
      increaseIndentPattern: /^.*\{[^}]*$/,
      decreaseIndentPattern: /^.*\}.*$/,
    }
  });

  // VS Code Dark+ theme
  monaco.editor.defineTheme('sade-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: 'comment',    foreground: '6a9955' },
      { token: 'keyword',    foreground: '569cd6', fontStyle: 'bold' },
      { token: 'string',     foreground: 'ce9178' },
      { token: 'number',     foreground: 'b5cea8' },
      { token: 'type',       foreground: '4ec9b0' },
      { token: 'function',   foreground: 'dcdcaa' },
      { token: 'identifier', foreground: '9cdcfe' },
      { token: 'operator',   foreground: 'd4d4d4' },
      { token: 'delimiter',  foreground: 'd4d4d4' },
    ],
    colors: {
      'editor.background':          '#1e1e1e',
      'editor.foreground':          '#d4d4d4',
      'editorLineNumber.foreground':'#858585',
      'editorLineNumber.activeForeground':'#c6c6c6',
      'editor.selectionBackground': '#264f78',
      'editor.inactiveSelectionBackground':'#3a3d41',
      'editor.lineHighlightBackground':'#2a2d2e',
      'editorCursor.foreground':    '#aeafad',
      'editor.findMatchBackground': '#515c6a',
      'editor.findMatchHighlightBackground':'#ea5c0055',
      'editorWidget.background':    '#252526',
      'editorSuggestWidget.background':'#252526',
      'editorSuggestWidget.border': '#454545',
      'editorSuggestWidget.selectedBackground':'#094771',
    }
  });

  // Create editor
  const container = document.getElementById('monaco-container');
  editor = monaco.editor.create(container, {
    theme:                 'sade-dark',
    language:              'sade',
    fontSize:              14,
    fontFamily:            '"Cascadia Code", "Fira Code", Consolas, "Courier New", monospace',
    fontLigatures:         true,
    lineNumbers:           'on',
    minimap:               { enabled: true },
    scrollBeyondLastLine:  false,
    renderLineHighlight:   'all',
    cursorBlinking:        'blink',
    cursorStyle:           'line',
    automaticLayout:       true,
    tabSize:               4,
    insertSpaces:          true,
    wordWrap:              'off',
    smoothScrolling:       true,
    mouseWheelZoom:        true,
    formatOnPaste:         true,
    formatOnType:          false,
    readOnly:              false,
    domReadOnly:           false,
    scrollbar: {
      verticalScrollbarSize:   8,
      horizontalScrollbarSize: 8,
    },
    bracketPairColorization: { enabled: true },
    guides: { bracketPairs: true, indentation: true },
    suggest: { showWords: true },
    quickSuggestions: true,
    parameterHints: { enabled: true },
    multiCursorModifier: 'altKey',
    multiCursorPaste: 'spread',
    selectionHighlight: true,
    occurrencesHighlight: true,
    codeLens: false,
    lightbulb: { enabled: true },
    contextmenu: true,
    quickSuggestions: true,
    suggestOnTriggerCharacters: true,
    acceptSuggestionOnEnter: 'on',
    tabCompletion: 'on',
    formatOnPaste: true,
    formatOnType: true,
    autoClosingBrackets: 'always',
    autoClosingQuotes: 'always',
    autoSurround: 'languageDefined',
  });

  // Status bar: cursor position
  editor.onDidChangeCursorPosition(e => {
    const p = e.position;
    document.getElementById('sb-position').textContent =
      `Ln ${p.lineNumber}, Col ${p.column}`;
  });

  // Dirty tracking
  editor.onDidChangeModelContent(() => {
    if (!activeTab) return;
    const tab = openTabs.find(t => t.path === activeTab);
    if (tab && !tab.dirty) {
      tab.dirty = true;
      renderTabs();
    }
    // Notify LSP of document change
    if (tab) changeDocumentInLSP(activeTab, tab.model.getValue());
  });

  // Save shortcut already registered via keydown, but also via Monaco command
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => saveFile());
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyN, () => newFile());
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyW, () => closeTab(activeTab));
  editor.addCommand(monaco.KeyCode.F5, () => runCode(false));
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.F5, () => runCode(true));

  // Breakpoint toggle (F9)
  editor.addCommand(monaco.KeyCode.F9, () => toggleBreakpoint());

  // Refactoring shortcuts
  editor.addCommand(monaco.KeyCode.F2, () => {
    editor.trigger('', 'editor.action.rename', null);
  });
  editor.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF, () => {
    editor.trigger('', 'editor.action.formatDocument', null);
  });

  // LSP-powered completion provider
  monaco.languages.registerCompletionItemProvider('sade', {
    async provideCompletionItems(model, position, context, token) {
      if (!lspConnected) return { suggestions: [] };

      try {
        const response = await sendLSPRequest('textDocument/completion', {
          textDocument: {
            uri: `file:///${activeTab.replace(/\\/g, '/')}`
          },
          position: {
            line: position.lineNumber - 1,
            character: position.column - 1
          },
          context: {
            triggerKind: context.triggerKind,
            triggerCharacter: context.triggerCharacter
          }
        });

        if (response && response.result && response.result.items) {
          const suggestions = response.result.items.map(item => ({
            label: item.label,
            kind: convertLSPCompletionKind(item.kind),
            detail: item.detail || '',
            documentation: item.documentation || '',
            insertText: item.label,
            sortText: item.sortText || item.label
          }));
          return { suggestions };
        }
      } catch (e) {
        console.error('LSP completion error:', e);
      }

      return { suggestions: [] };
    }
  });

  monacoReady = true;
}

function setupEditorEventHandlers(ed) {
  ed.onDidChangeModelContent(() => {
    if (!activeTab) return;
    const tab = openTabs.find(t => t.path === activeTab);
    if (tab && !tab.dirty) {
      tab.dirty = true;
      renderTabs();
    }
    // Notify LSP of document change
    if (tab) changeDocumentInLSP(activeTab, tab.model.getValue());
  });

  ed.onDidChangeCursorPosition(e => {
    const p = e.position;
    document.getElementById('sb-position').textContent =
      `Ln ${p.lineNumber}, Col ${p.column}`;
  });

  ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => saveFile());
  ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyN, () => newFile());
  ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyW, () => closeTab(activeTab));
  ed.addCommand(monaco.KeyCode.F5, () => runCode(false));
  ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.F5, () => runCode(true));
  ed.addCommand(monaco.KeyCode.F9, () => toggleBreakpoint());
}

// ─── Debugging ─────────────────────────────────────────────────────────────────
function toggleBreakpoint() {
  if (!editor || !activeTab) return;
  const line = editor.getPosition().lineNumber;

  if (!breakpoints.has(activeTab)) {
    breakpoints.set(activeTab, new Set());
  }

  const bpSet = breakpoints.get(activeTab);
  if (bpSet.has(line)) {
    bpSet.delete(line);
  } else {
    bpSet.add(line);
  }

  updateBreakpointDecorations();
}

function updateBreakpointDecorations() {
  if (!editor || !activeTab) return;

  const bpSet = breakpoints.get(activeTab);
  const decorations = [];

  if (bpSet) {
    bpSet.forEach(line => {
      decorations.push({
        range: new monaco.Range(line, 1, line, 1),
        options: {
          isWholeLine: true,
          className: 'breakpoint-line',
          glyphMarginClassName: 'breakpoint-glyph',
          minimap: {
            color: '#f14c4c',
            position: monaco.editor.MinimapPosition.Inline
          }
        }
      });
    });
  }

  editor.deltaDecorations([], decorations);
}

// ─── File helpers ─────────────────────────────────────────────────────────────
function fileIcon(name) {
  const ext = path.extname(name).toLowerCase();
  const map = {
    '.sade':'.sade file 📄',
    '.c':'🔵', '.h':'🟦', '.cpp':'🔷', '.js':'🟡', '.ts':'🔷',
    '.py':'🐍', '.rs':'🦀', '.go':'🐹', '.json':'📋', '.md':'📝',
    '.txt':'📄', '.html':'🌐', '.css':'🎨', '.xml':'📑', '.yml':'⚙️',
    '.yaml':'⚙️', '.toml':'⚙️', '.sh':'⚙️', '.bat':'⚙️',
    '.png':'🖼️', '.jpg':'🖼️', '.gif':'🖼️', '.svg':'🖼️',
    '.exe':'⚡', '.dll':'🔧', '.zip':'📦', '.tar':'📦',
    '.gitignore':'📛', '.env':'🔑',
  };
  return map[ext] || (ext ? '📄' : '📄');
}

function folderIcon(open) { return open ? '📂' : '📁'; }

function languageOf(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const m = { '.sade':'sade','.sd':'sade','.c':'c','.h':'c','.cpp':'cpp','.js':'javascript',
              '.ts':'typescript','.py':'python','.rs':'rust','.go':'go',
              '.json':'json','.md':'markdown','.html':'html','.css':'css',
              '.xml':'xml','.yml':'yaml','.yaml':'yaml','.sh':'shell' };
  return m[ext] || 'plaintext';
}

function addRecent(filePath) {
  recentFiles = [filePath, ...recentFiles.filter(f => f !== filePath)].slice(0, 10);
  localStorage.setItem('recent', JSON.stringify(recentFiles));
  renderWelcomeRecent();
}

// ─── File Tree ────────────────────────────────────────────────────────────────
async function loadFileTree(root) {
  projectRoot = root;
  document.getElementById('tree-no-folder').style.display = 'none';
  document.getElementById('file-tree').style.display = 'block';
  document.getElementById('btn-open-folder-big').style.display = 'none';

  // Set title in sidebar
  const projName = path.basename(root).toUpperCase();
  const treeEl = document.getElementById('file-tree');
  treeEl.innerHTML = '';

  // Root level header
  const rootHdr = document.createElement('div');
  rootHdr.className = 'tree-item';
  rootHdr.style.paddingLeft = '4px';
  rootHdr.innerHTML = `<span class="tree-chevron open">▶</span>
    <span class="tree-icon">📁</span>
    <span class="tree-label" style="font-weight:600;color:#ccc">${projName}</span>`;
  treeEl.appendChild(rootHdr);

  const childrenDiv = document.createElement('div');
  childrenDiv.className = 'tree-children';
  treeEl.appendChild(childrenDiv);
  await renderDirChildren(childrenDiv, root, 1);

  rootHdr.addEventListener('click', e => {
    e.stopPropagation();
    const ch = rootHdr.querySelector('.tree-chevron');
    const open = ch.classList.toggle('open');
    childrenDiv.classList.toggle('collapsed', !open);
  });

  // Load project configuration if exists
  await loadProjectConfig(root);

  // Git info
  try {
    const git = await ipcRenderer.invoke('git-status', root);
    if (git.branch) {
      document.getElementById('sb-branch-name').textContent = git.branch;
      if (git.changes > 0) {
        const sp = document.getElementById('sb-changes');
        sp.textContent = git.changes;
        sp.style.display = '';
      }
    }
  } catch {}
}

async function loadProjectConfig(root) {
  const configPath = path.join(root, '.sade.json');
  const exists = await ipc.exists(configPath);
  
  if (exists) {
    try {
      const result = await ipc.readFile(configPath);
      if (result.ok) {
        workspace = JSON.parse(result.content);
        appendTerminal(`Loaded project: ${workspace.name}\n`, 'info');
        
        // Update status bar with project info
        const sbProject = document.getElementById('sb-project-name');
        if (sbProject) {
          sbProject.textContent = workspace.name;
          sbProject.style.display = '';
        }
      }
    } catch (e) {
      console.error('Failed to load project config:', e);
    }
  }
}

async function renderDirChildren(container, dirPath, depth) {
  const entries = await ipc.readDir(dirPath);
  container.innerHTML = '';
  const indent = 8 + depth * 12;

  for (const entry of entries) {
    if (entry.name.startsWith('.') && !['gitignore','.env'].some(s => entry.name.includes(s))) {
      if (depth === 1 && !entry.isDir) continue; // skip hidden at root except special
    }

    const row = document.createElement('div');
    row.className = 'tree-item';
    row.dataset.path = entry.path;
    row.style.paddingLeft = indent + 'px';

    if (entry.isDir) {
      const expanded = expandedDirs.has(entry.path);
      row.innerHTML = `
        <span class="tree-chevron ${expanded ? 'open':''}">▶</span>
        <span class="tree-icon">${folderIcon(expanded)}</span>
        <span class="tree-label">${entry.name}</span>`;
      container.appendChild(row);

      const sub = document.createElement('div');
      sub.className = 'tree-children' + (expanded ? '' : ' collapsed');
      container.appendChild(sub);

      if (expanded) await renderDirChildren(sub, entry.path, depth + 1);

      row.addEventListener('click', async e => {
        e.stopPropagation();
        const ch = row.querySelector('.tree-chevron');
        const iconEl = row.querySelector('.tree-icon');
        const nowOpen = ch.classList.toggle('open');
        sub.classList.toggle('collapsed', !nowOpen);
        iconEl.textContent = folderIcon(nowOpen);
        if (nowOpen) {
          expandedDirs.add(entry.path);
          await renderDirChildren(sub, entry.path, depth + 1);
        } else {
          expandedDirs.delete(entry.path);
        }
      });
    } else {
      row.innerHTML = `
        <span class="tree-chevron" style="visibility:hidden">▶</span>
        <span class="tree-icon">${fileIcon(entry.name)}</span>
        <span class="tree-label">${entry.name}</span>`;
      container.appendChild(row);

      row.addEventListener('click', async () => {
        document.querySelectorAll('.tree-item.active').forEach(r => r.classList.remove('active'));
        row.classList.add('active');
        await openFileInEditor(entry.path);
      });
    }

    row.addEventListener('contextmenu', e => {
      e.preventDefault();
      showTreeContextMenu(e, entry);
    });
  }
}

function refreshTree() {
  if (projectRoot) loadFileTree(projectRoot);
}

// ─── Editor Tabs ──────────────────────────────────────────────────────────────
async function openFileInEditor(filePath) {
  const existing = openTabs.find(t => t.path === filePath);
  if (existing) { switchTab(filePath); return; }

  const result = await ipc.readFile(filePath);
  if (!result.ok) { showToast('Cannot open file: ' + result.error, 'error'); return; }

  const lang  = languageOf(filePath);
  const model = monaco.editor.createModel(result.content, lang, monaco.Uri.file(filePath));

  openTabs.push({ path: filePath, model, dirty: false, viewState: null });
  addRecent(filePath);
  switchTab(filePath);

  // Notify LSP
  openDocumentInLSP(filePath);
}

function switchTab(filePath) {
  if (!monacoReady) return;

  // Save view state of current tab
  if (activeTab && editor) {
    const cur = openTabs.find(t => t.path === activeTab);
    if (cur) cur.viewState = editor.saveViewState();
  }

  activeTab = filePath;
  const tab = openTabs.find(t => t.path === filePath);
  if (!tab) return;

  document.getElementById('welcome').style.display = 'none';
  document.getElementById('monaco-container').style.display = 'block';

  editor.setModel(tab.model);
  if (tab.viewState) editor.restoreViewState(tab.viewState);
  editor.focus();

  renderTabs();
  updateBreadcrumb(filePath);
  updateStatusLang(filePath);

  // Update title
  ipcRenderer.send('set-title', path.basename(filePath) + ' — Sade IDE');
  document.getElementById('titlebar-center').textContent =
    path.basename(filePath) + ' — Sade IDE';
}

function renderTabs() {
  const list = document.getElementById('tabs-list');
  list.innerHTML = '';
  for (const tab of openTabs) {
    const el = document.createElement('div');
    el.className = 'tab' + (tab.path === activeTab ? ' active' : '');
    el.dataset.path = tab.path;
    const name = path.basename(tab.path);
    el.innerHTML = `
      <span class="tab-icon">${fileIcon(name)}</span>
      <span class="tab-label ${tab.dirty ? 'dirty' : ''}" title="${tab.path}">${name}</span>
      <span class="tab-close" data-close="${tab.path}">✕</span>`;
    list.appendChild(el);

    el.addEventListener('click', e => {
      if (e.target.dataset.close) { e.stopPropagation(); closeTab(e.target.dataset.close); }
      else switchTab(tab.path);
    });

    el.addEventListener('contextmenu', e => {
      e.preventDefault();
      showTabContextMenu(e, tab.path);
    });
  }
}

async function closeTab(filePath) {
  const tab = openTabs.find(t => t.path === filePath);
  if (!tab) return;
  if (tab.dirty) {
    const ok = await ipc.confirm(`Save changes to ${path.basename(filePath)}?`);
    if (ok) await saveFileTo(filePath, tab.model.getValue());
  }
  tab.model.dispose();
  openTabs = openTabs.filter(t => t.path !== filePath);

  if (activeTab === filePath) {
    const last = openTabs[openTabs.length - 1];
    if (last) switchTab(last.path);
    else {
      activeTab = null;
      document.getElementById('welcome').style.display = 'flex';
      document.getElementById('monaco-container').style.display = 'none';
      document.getElementById('breadcrumb').innerHTML = '';
      document.getElementById('titlebar-center').textContent = 'Sade IDE';
    }
  }
  renderTabs();
}

// ─── File Operations ──────────────────────────────────────────────────────────
async function newFile() {
  const filePath = await ipc.saveDialog('untitled.sade');
  if (!filePath) return;
  await ipc.createFile(filePath);
  await openFileInEditor(filePath);
}

async function openFile() {
  const filePath = await ipc.openFile();
  if (!filePath) return;
  await openFileInEditor(filePath);
}

async function openFolder() {
  const dir = await ipc.openFolder();
  if (!dir) return;
  await loadFileTree(dir);
  await loadWorkspace();
  await loadTasks();
  await discoverTests();
}

async function newProject() {
  const dir = await ipc.openFolder();
  if (!dir) return;
  
  // Create .sade.json project configuration
  const projectName = path.basename(dir);
  const projectConfig = {
    name: projectName,
    version: "1.0.0",
    main: "main.sade",
    compiler: {
      target: "exe",
      optimization: "none",
      flags: []
    },
    dependencies: [],
    scripts: {
      build: "sade build",
      run: "sade run"
    }
  };
  
  const configPath = path.join(dir, '.sade.json');
  const configContent = JSON.stringify(projectConfig, null, 2);
  await ipc.writeFile(configPath, configContent);
  
  // Create main.sade if it doesn't exist
  const mainPath = path.join(dir, 'main.sade');
  const exists = await ipc.exists(mainPath);
  if (!exists) {
    const mainContent = `// ${projectName} - Main Entry Point
// Created by Sade IDE

fn main() {
    print("Hello, ${projectName}!");
}
`;
    await ipc.writeFile(mainPath, mainContent);
  }
  
  await loadFileTree(dir);
  await loadWorkspace();
  appendTerminal(`Created new project: ${projectName}\n`, 'success');
}

async function saveFile() {
  if (!activeTab || !editor) return;
  
  // Auto-format on save if enabled
  const formatOnSave = settings.formatOnSave !== false;
  if (formatOnSave) {
    try {
      await editor.getAction('editor.action.formatDocument').run();
    } catch (e) {
      // Format failed, still save the file
    }
  }
  
  await saveFileTo(activeTab, editor.getValue());
}

async function saveFileTo(filePath, content) {
  const ok = await ipc.writeFile(filePath, content);
  if (ok) {
    const tab = openTabs.find(t => t.path === filePath);
    if (tab) tab.dirty = false;
    renderTabs();
    appendTerminal(`Saved: ${path.basename(filePath)}\n`, 'success');
  } else {
    appendTerminal(`Failed to save: ${path.basename(filePath)}\n`, 'err');
  }
  return ok;
}

async function formatDocument() {
  if (!editor || !activeTab) return;
  
  try {
    await editor.getAction('editor.action.formatDocument').run();
    showToast('Document formatted', 'success');
  } catch (e) {
    showToast('Format failed', 'error');
  }
}

async function saveAllFiles() {
  for (const tab of openTabs.filter(t => t.dirty)) {
    await saveFileTo(tab.path, tab.model.getValue());
  }
}

// ─── Run Code ────────────────────────────────────────────────────────────────
async function runCode(debugMode = false) {
  if (!activeTab) { showToast('No file open', 'info'); return; }
  await saveFile();
  
  if (debugMode) {
    // Debug mode
    showPanel('terminal');
    clearTerminal();
    appendTerminal(`Starting debugger for: ${path.basename(activeTab)}\n`, 'cmd');
    
    // Compile the Sade file first
    const info = await ipc.info();
    const sadeExe = info.sadeExe;
    
    if (!info.hasSade) {
      showToast('Sade compiler not found', 'error');
      return;
    }
    
    try {
      // Compile to executable
      const outputPath = activeTab.replace('.sade', '.exe');
      appendTerminal(`Compiling: ${path.basename(activeTab)}\n`, 'cmd');
      
      const { spawn } = require('child_process');
      const compileProc = spawn(sadeExe, [activeTab, '-o', outputPath], { cwd: info.sadeRoot });
      
      let compileOutput = '';
      compileProc.stdout.on('data', d => compileOutput += d.toString());
      compileProc.stderr.on('data', d => compileOutput += d.toString());
      
      await new Promise((resolve) => {
        compileProc.on('exit', resolve);
      });
      
      if (compileOutput) {
        appendTerminal(compileOutput, 'out');
      }
      
      // Start GDB
      appendTerminal('Starting GDB...\n', 'cmd');
      const result = await ipc.debugStart(outputPath);
      
      if (result.success) {
        debugSession = { pid: result.pid, exePath: outputPath };
        appendTerminal(`GDB started (PID: ${result.pid})\n`, 'success');
        
        // Set breakpoints from editor
        for (const [filePath, bpSet] of breakpoints) {
          for (const line of bpSet) {
            await ipc.debugBreakpoint(filePath, line);
            appendTerminal(`Breakpoint set at ${path.basename(filePath)}:${line}\n`, 'info');
          }
        }
        
        // Start the program
        appendTerminal('Starting program...\n', 'cmd');
        await ipc.debugContinue();
        
        // Show debug controls
        document.getElementById('panel-debug-continue').style.display = '';
        document.getElementById('panel-debug-step').style.display = '';
        document.getElementById('panel-debug-step-in').style.display = '';
        document.getElementById('panel-debug-step-out').style.display = '';
      } else {
        showToast('Failed to start GDB: ' + result.error, 'error');
      }
    } catch (e) {
      showToast('Debug start failed: ' + e.message, 'error');
    }
  } else {
    // Normal run mode
    showPanel('terminal');
    clearTerminal();
    appendTerminal(`Running: ${path.basename(activeTab)}\n`, 'cmd');
    isRunning = true;
    document.getElementById('panel-kill').style.display = '';
    ipcRenderer.send('run-start', activeTab);
  }
}

function stopCode() {
  ipcRenderer.send('run-stop');
}

// Debug control functions
async function debugContinue() {
  if (!debugSession) {
    showToast('No debug session active', 'info');
    return;
  }
  try {
    await ipc.debugContinue();
    appendTerminal('Debugger: Continue\n', 'info');
  } catch (e) {
    showToast('Debug continue failed', 'error');
  }
}

async function debugStepOver() {
  if (!debugSession) {
    showToast('No debug session active', 'info');
    return;
  }
  try {
    await ipc.debugStep();
    appendTerminal('Debugger: Step Over\n', 'info');
  } catch (e) {
    showToast('Debug step over failed', 'error');
  }
}

async function debugStepInto() {
  if (!debugSession) {
    showToast('No debug session active', 'info');
    return;
  }
  try {
    await ipc.debugStepIn();
    appendTerminal('Debugger: Step Into\n', 'info');
  } catch (e) {
    showToast('Debug step into failed', 'error');
  }
}

async function debugStepOut() {
  if (!debugSession) {
    showToast('No debug session active', 'info');
    return;
  }
  try {
    await ipc.debugStepOut();
    appendTerminal('Debugger: Step Out\n', 'info');
  } catch (e) {
    showToast('Debug step out failed', 'error');
  }
}

async function updateVariablesPanel() {
  if (!debugSession) return;
  try {
    const result = await ipc.debugVariables();
    if (result.success && result.result && result.result.variables) {
      const variables = result.result.variables.map(v => ({
        name: v.name,
        type: v.type || 'unknown',
        value: v.value || ''
      }));
      updateVariablesPanel(variables);
    }
  } catch (e) {
    console.error('Failed to fetch variables:', e);
  }
}

// GDB IPC listeners
ipcRenderer.on('gdb-result', (_, data) => {
  console.log('GDB result:', data);
  if (data.class === 'done') {
    // Command succeeded
    if (data.result && data.result.variables) {
      const variables = data.result.variables.map(v => ({
        name: v.name,
        type: v.type || 'unknown',
        value: v.value || ''
      }));
      updateVariablesPanel(variables);
    }
  }
});

ipcRenderer.on('gdb-async', (_, data) => {
  console.log('GDB async:', data);
  if (data.class === 'stopped') {
    // Program stopped at breakpoint
    appendTerminal(`Debugger stopped: ${data.result.reason || 'breakpoint'}\n`, 'info');
    
    // Show debug controls
    document.getElementById('panel-debug-continue').style.display = '';
    document.getElementById('panel-debug-step').style.display = '';
    document.getElementById('panel-debug-step-in').style.display = '';
    document.getElementById('panel-debug-step-out').style.display = '';
    
    // Update variables panel
    updateVariablesPanel();
  }
});

ipcRenderer.on('gdb-console', (_, message) => {
  appendTerminal(`GDB: ${message}\n`, 'info');
});

ipcRenderer.on('gdb-exit', (_, code) => {
  debugSession = null;
  appendTerminal(`GDB exited (${code})\n`, code === 0 ? 'info' : 'err');
  
  // Hide debug controls
  document.getElementById('panel-debug-continue').style.display = 'none';
  document.getElementById('panel-debug-step').style.display = 'none';
  document.getElementById('panel-debug-step-in').style.display = 'none';
  document.getElementById('panel-debug-step-out').style.display = 'none';
});

ipcRenderer.on('gdb-error', (_, error) => {
  debugSession = null;
  appendTerminal(`GDB error: ${error}\n`, 'err');
  showToast('GDB error: ' + error, 'error');
});

function updateVariablesPanel(variables) {
  const content = document.getElementById('variables-content');
  if (!variables || variables.length === 0) {
    content.innerHTML = '<div class="variables-empty">No variables to display</div>';
    return;
  }
  
  let html = '<div class="variables-list">';
  for (const v of variables) {
    html += `
      <div class="variable-item">
        <span class="variable-name">${v.name}</span>
        <span class="variable-type">${v.type}</span>
        <span class="variable-value">${v.value}</span>
      </div>
    `;
  }
  html += '</div>';
  content.innerHTML = html;
}

ipcRenderer.on('run-stdout', (_, data) => appendTerminal(data, 'out'));
ipcRenderer.on('run-stderr', (_, data) => appendTerminal(data, 'err'));
ipcRenderer.on('run-exit',  (_, code) => {
  isRunning = false;
  document.getElementById('panel-kill').style.display = 'none';
  const msg = code === 0 ? `\nProcess exited (0)\n` : `\nProcess exited with code ${code}\n`;
  appendTerminal(msg, code === 0 ? 'success' : 'err');
});

// ─── Terminal ─────────────────────────────────────────────────────────────────
function appendTerminal(text, cls = 'out') {
  const out = document.getElementById('terminal-output');
  const span = document.createElement('span');
  span.className = `t-line t-${cls}`;
  span.textContent = text;
  out.appendChild(span);
  out.scrollTop = out.scrollHeight;
}

function clearTerminal() {
  document.getElementById('terminal-output').innerHTML = '';
}

// Terminal input
const termInput = document.getElementById('terminal-input');
termInput.addEventListener('keydown', e => {
  if (e.key === 'Enter') {
    const cmd = termInput.value.trim();
    if (!cmd) return;
    termHistory.unshift(cmd);
    termHistIdx = -1;
    termInput.value = '';
    appendTerminal(`$ ${cmd}\n`, 'cmd');
    if (isRunning) {
      ipcRenderer.send('run-stdin', cmd);
    } else {
      executeShellCommand(cmd);
    }
  } else if (e.key === 'ArrowUp') {
    if (termHistIdx < termHistory.length - 1) termInput.value = termHistory[++termHistIdx];
  } else if (e.key === 'ArrowDown') {
    if (termHistIdx > 0) termInput.value = termHistory[--termHistIdx];
    else { termHistIdx = -1; termInput.value = ''; }
  }
});

function executeShellCommand(cmd) {
  const parts = cmd.trim().split(/\s+/);
  const command = parts[0];
  const args    = parts.slice(1);
  // Special IDE commands
  if (command === 'clear' || command === 'cls') { clearTerminal(); return; }
  if (command === 'help') { showHelp(); return; }
  if (command === 'sade' && args[0]) {
    const filePath = path.isAbsolute(args[0])
      ? args[0]
      : path.join(projectRoot || process.cwd(), args[0]);
    ipcRenderer.send('run-start', filePath);
    isRunning = true;
    document.getElementById('panel-kill').style.display = '';
    return;
  }
  // Pass to system
  const { spawn } = require('child_process');
  const proc = spawn(command, args, {
    shell: true,
    cwd: projectRoot || process.cwd(),
  });
  proc.stdout.on('data', d => appendTerminal(d.toString(), 'out'));
  proc.stderr.on('data', d => appendTerminal(d.toString(), 'err'));
  proc.on('exit', code => {
    if (code !== 0) appendTerminal(`Exit: ${code}\n`, 'err');
  });
  proc.on('error', err => appendTerminal(`Error: ${err.message}\n`, 'err'));
}

function showHelp() {
  appendTerminal(
    `\nSade IDE Terminal\n`+
    `  sade <file>  — Run a Sade file\n`+
    `  clear        — Clear terminal\n`+
    `  Any other command is passed to the system shell\n\n`, 'info');
}

// ─── Panel ────────────────────────────────────────────────────────────────────
function showPanel(name) {
  document.querySelectorAll('.ptab').forEach(t => t.classList.toggle('active', t.dataset.sub === name));
  document.querySelectorAll('.sub-pane').forEach(p => {
    p.classList.toggle('active', p.id === `sub-${name}`);
  });
}

// ─── Breadcrumb ────────────────────────────────────────────────────────────────
function updateBreadcrumb(filePath) {
  const el = document.getElementById('breadcrumb');
  if (!filePath) { el.innerHTML = ''; return; }
  const parts = filePath.split(path.sep).filter(Boolean);
  el.innerHTML = parts.map((part, i) =>
    `<span class="bc-part">${part}</span>${i < parts.length-1 ? '<span class="bc-sep"> › </span>' : ''}`
  ).join('');
}

function updateStatusLang(filePath) {
  const lang = filePath ? languageOf(filePath) : 'Plain Text';
  document.getElementById('sb-lang').textContent =
    lang.charAt(0).toUpperCase() + lang.slice(1);
}

// ─── Sidebar panel switching ──────────────────────────────────────────────────
function switchSidebar(name) {
  document.querySelectorAll('.ab-item').forEach(i =>
    i.classList.toggle('active', i.dataset.panel === name));
  document.querySelectorAll('.sb-pane').forEach(p =>
    p.classList.toggle('active', p.id === `pane-${name}`));
  sidebarPanel = name;

  if (name === 'git') loadGitChanges();
  if (name === 'snippets') renderSnippets();
  if (name === 'tasks') loadTasks();
  if (name === 'tests') discoverTests();
}

// ─── Git Panel ─────────────────────────────────────────────────────────────────
async function loadGitChanges() {
  if (!projectRoot) {
    document.getElementById('git-branch-info').innerHTML = '<span style="color:var(--dim)">Not a git repository</span>';
    document.getElementById('git-changes').innerHTML = '';
    document.getElementById('git-branches-list').innerHTML = '';
    return;
  }

  const status = await ipc.gitStatus(projectRoot);
  if (!status.branch) {
    document.getElementById('git-branch-info').innerHTML = '<span style="color:var(--dim)">Not a git repository</span>';
    document.getElementById('git-changes').innerHTML = '';
    document.getElementById('git-branches-list').innerHTML = '';
    return;
  }

  document.getElementById('git-branch-info').innerHTML = `<span style="color:var(--text)">Branch: <span style="color:var(--blue)">${status.branch}</span></span>`;

  // Load branches
  const branches = await ipc.gitBranches(projectRoot);
  if (branches.list.length > 0) {
    document.getElementById('git-branches-list').innerHTML = `
      <select id="git-branch-select" style="width:100%;padding:6px;background:var(--bg3);border:1px solid var(--border-light);color:var(--text);border-radius:3px;margin-bottom:8px;">
        ${branches.list.map(b => `<option value="${b}" ${b === branches.current ? 'selected' : ''}>${b}</option>`).join('')}
      </select>
    `;
    document.getElementById('git-branch-select').addEventListener('change', async (e) => {
      const branch = e.target.value;
      const result = await ipc.gitCheckout(projectRoot, branch);
      if (result.success) {
        showToast(`Switched to branch ${branch}`, 'success');
        loadGitChanges();
      } else {
        showToast(`Failed to switch branch: ${result.error}`, 'error');
      }
    });
  }

  if (status.changes.length === 0) {
    document.getElementById('git-changes').innerHTML = '<span style="color:var(--dim)">No changes</span>';
    return;
  }

  document.getElementById('git-changes').innerHTML = status.changes.map(change => {
    const statusChar = change.charAt(0);
    const filePath = change.substring(3);
    const statusText = statusChar === 'M' ? 'Modified' :
                       statusChar === 'A' ? 'Added' :
                       statusChar === 'D' ? 'Deleted' :
                       statusChar === 'R' ? 'Renamed' : 'Changed';
    const statusColor = statusChar === 'M' ? '#e2c08d' :
                        statusChar === 'A' ? '#89d185' :
                        statusChar === 'D' ? '#f48771' : '#75beff';

    return `
      <div class="git-change-item" style="padding:4px 0;display:flex;align-items:center;gap:8px;cursor:pointer" data-path="${filePath}">
        <span style="color:${statusColor};font-size:12px;font-weight:bold;width:30px">${statusText}</span>
        <span style="color:var(--text);font-size:12px;flex:1">${filePath}</span>
      </div>
    `;
  }).join('');

  document.querySelectorAll('.git-change-item').forEach(item => {
    item.addEventListener('click', () => openFileInEditor(path.join(projectRoot, item.dataset.path)));
  });
}

async function createBranch() {
  if (!projectRoot) return;
  const branchName = await prompt('Enter new branch name:');
  if (!branchName) return;
  
  const result = await ipc.gitCreateBranch(projectRoot, branchName);
  if (result.success) {
    showToast(`Created branch ${branchName}`, 'success');
    loadGitChanges();
  } else {
    showToast(`Failed to create branch: ${result.error}`, 'error');
  }
}

async function pullChanges() {
  if (!projectRoot) return;
  const result = await ipc.gitPull(projectRoot);
  if (result.success) {
    showToast('Pull successful', 'success');
    loadGitChanges();
  } else {
    showToast(`Pull failed: ${result.error}`, 'error');
  }
}

async function pushChanges() {
  if (!projectRoot) return;
  const result = await ipc.gitPush(projectRoot);
  if (result.success) {
    showToast('Push successful', 'success');
  } else {
    showToast(`Push failed: ${result.error}`, 'error');
  }
}

async function commitChanges() {
  if (!projectRoot) {
    showToast('Not a git repository', 'warn');
    return;
  }

  const msgInput = document.getElementById('git-commit-msg');
  const message = msgInput.value.trim();
  if (!message) {
    showToast('Please enter a commit message', 'warn');
    return;
  }

  const result = await ipc.gitCommit(projectRoot, message);
  if (result.success) {
    showToast('Changes committed successfully', 'success');
    msgInput.value = '';
    loadGitChanges();
  } else {
    showToast('Commit failed: ' + result.error, 'error');
  }
}

// ─── Project Management ───────────────────────────────────────────────────────────
async function loadWorkspace() {
  if (!projectRoot) return;
  
  const workspaceFile = path.join(projectRoot, 'sade.workspace.json');
  const exists = await ipc.exists(workspaceFile);
  
  if (exists) {
    try {
      const res = await ipc.readFile(workspaceFile);
      if (res.ok) {
        workspace = JSON.parse(res.content);
        projects = workspace.projects || [];
        projects = projects.map(p => ({
          name: p.name,
          path: path.join(projectRoot, p.path),
          type: p.type
        }));
        showToast(`Loaded workspace: ${workspace.name}`, 'success');
        renderProjects();
      }
    } catch (e) {
      console.error('Failed to load workspace:', e);
    }
  } else {
    // Auto-detect projects
    await detectProjects();
    renderProjects();
  }
}

async function detectProjects() {
  if (!projectRoot) return;
  
  projects = [];
  const entries = await ipc.readDir(projectRoot);
  
  for (const entry of entries) {
    if (entry.isDir) {
      // Check for Sade project files
      const mainFile = path.join(entry.path, 'main.sade');
      const projectFile = path.join(entry.path, 'sade.project.json');
      
      if (await ipc.exists(mainFile) || await ipc.exists(projectFile)) {
        projects.push({
          name: entry.name,
          path: entry.path,
          type: 'sade'
        });
      }
    } else if (entry.name.endsWith('.sade')) {
      // Single file project
      projects.push({
        name: entry.name.replace('.sade', ''),
        path: entry.path,
        type: 'single-file'
      });
    }
  }
  
  if (projects.length > 0) {
    showToast(`Detected ${projects.length} project(s)`, 'info');
  }
}

async function createProject(name, type = 'sade') {
  if (!projectRoot) {
    showToast('Please open a folder first', 'warn');
    return;
  }
  
  if (!name) {
    const projectName = await prompt('Enter project name:');
    if (!projectName) return;
    name = projectName;
  }
  
  const projectPath = path.join(projectRoot, name);
  await ipc.mkdir(projectPath);
  
  if (type === 'sade') {
    const mainFile = path.join(projectPath, 'main.sade');
    const content = `// ${name} - Sade Project
fn main() {
  print("Hello, World!");
}

main();
`;
    await ipc.writeFile(mainFile, content);
    
    const projectFile = path.join(projectPath, 'sade.project.json');
    const projectConfig = {
      name: name,
      version: "1.0.0",
      type: "sade",
      main: "main.sade",
      dependencies: []
    };
    await ipc.writeFile(projectFile, JSON.stringify(projectConfig, null, 2));
  }
  
  await detectProjects();
  renderProjects();
  showToast(`Created project: ${name}`, 'success');
  await openFileInEditor(path.join(projectPath, 'main.sade'));
}

async function renderProjects() {
  const container = document.getElementById('projects-list');
  if (!container) return;
  
  if (projects.length === 0) {
    container.innerHTML = '<div style="color:var(--dim);font-size:12px;padding:4px">No projects</div>';
    return;
  }
  
  container.innerHTML = '<div style="font-size:11px;color:var(--dim);padding:4px 0">PROJECTS</div>' +
    projects.map(p => `
      <div class="project-item" data-path="${p.path}" style="padding:4px 8px;cursor:pointer;display:flex;align-items:center;gap:8px;border-radius:3px">
        <span>📁</span>
        <span style="color:var(--text);font-size:12px">${p.name}</span>
      </div>
    `).join('');
  
  container.querySelectorAll('.project-item').forEach(item => {
    item.addEventListener('click', () => openFileInEditor(path.join(item.dataset.path, 'main.sade')));
  });
}

// ─── Task Runner ───────────────────────────────────────────────────────────
let tasks = [];

async function loadTasks() {
  if (!projectRoot) return;
  
  tasks = await ipc.loadTasks(projectRoot);
  renderTasks();
}

function renderTasks() {
  const container = document.getElementById('tasks-list');
  if (!container) return;
  
  if (tasks.length === 0) {
    container.innerHTML = '<div style="color:var(--dim);font-size:12px;padding:4px">No tasks found (add scripts to package.json or tasks.json)</div>';
    return;
  }
  
  container.innerHTML = tasks.map(t => `
    <div class="task-item" data-name="${t.name}" data-command="${t.command}" style="padding:4px 8px;cursor:pointer;display:flex;align-items:center;gap:8px;border-radius:3px">
      <span>▶</span>
      <div style="flex:1">
        <div style="color:var(--text);font-size:12px">${t.name}</div>
        <div style="color:var(--dim);font-size:10px">${t.source}</div>
      </div>
    </div>
  `).join('');
  
  container.querySelectorAll('.task-item').forEach(item => {
    item.addEventListener('click', () => runTask(item.dataset.name, item.dataset.command));
  });
}

async function runTask(name, command) {
  if (!projectRoot) {
    showToast('Please open a folder first', 'warn');
    return;
  }
  
  appendTerminal(`Running task: ${name}\n`, 'info');
  appendTerminal(`Command: ${command}\n`, 'dim');
  
  const result = await ipc.runTask(name, command, projectRoot);
  
  if (result.stdout) {
    appendTerminal(result.stdout, 'normal');
  }
  if (result.stderr) {
    appendTerminal(result.stderr, 'err');
  }
  
  if (result.success) {
    appendTerminal(`Task completed successfully (exit code: ${result.code})\n`, 'success');
  } else {
    appendTerminal(`Task failed (exit code: ${result.code})\n`, 'err');
  }
}

// ─── Test Runner ───────────────────────────────────────────────────────────
let tests = [];

async function discoverTests() {
  if (!projectRoot) return;
  
  tests = await ipc.discoverTests(projectRoot);
  renderTests();
}

function renderTests() {
  const container = document.getElementById('tests-list');
  if (!container) return;
  
  if (tests.length === 0) {
    container.innerHTML = '<div style="color:var(--dim);font-size:12px;padding:4px">No tests found (create test_ functions in .sade files)</div>';
    return;
  }
  
  container.innerHTML = tests.map(t => `
    <div class="test-item" data-file="${t.fullPath}" data-name="${t.name}" style="padding:4px 8px;cursor:pointer;display:flex;align-items:center;gap:8px;border-radius:3px">
      <span>🧪</span>
      <div style="flex:1">
        <div style="color:var(--text);font-size:12px">${t.name}</div>
        <div style="color:var(--dim);font-size:10px">${t.file}</div>
      </div>
    </div>
  `).join('');
  
  container.querySelectorAll('.test-item').forEach(item => {
    item.addEventListener('click', () => runTest(item.dataset.file, item.dataset.name));
  });
}

async function runTest(testFile, testName) {
  if (!projectRoot) {
    showToast('Please open a folder first', 'warn');
    return;
  }
  
  appendTerminal(`Running test: ${testName}\n`, 'info');
  appendTerminal(`File: ${testFile}\n`, 'dim');
  
  const result = await ipc.runTests(testFile, projectRoot);
  
  if (result.stdout) {
    appendTerminal(result.stdout, 'normal');
  }
  if (result.stderr) {
    appendTerminal(result.stderr, 'err');
  }
  
  if (result.success) {
    appendTerminal(`Test passed\n`, 'success');
  } else {
    appendTerminal(`Test failed (exit code: ${result.code})\n`, 'err');
  }
}

async function runWithProfiling() {
  if (!activeTab || !projectRoot) {
    showToast('Please open a file first', 'warn');
    return;
  }
  
  appendTerminal(`Running with profiling...\n`, 'info');
  
  const result = await ipc.profileRun(activeTab, projectRoot);
  
  if (result.stdout) {
    appendTerminal(result.stdout, 'normal');
  }
  if (result.stderr) {
    appendTerminal(result.stderr, 'err');
  }
  
  appendTerminal(`\n=== Performance Results ===\n`, 'info');
  appendTerminal(`Duration: ${result.duration}ms\n`, 'normal');
  appendTerminal(`Peak Memory: ${result.peakMemory}MB\n`, 'normal');
  appendTerminal(`Exit Code: ${result.code}\n`, result.success ? 'success' : 'err');
}
let splitSecondTab = null;

function toggleSplitView() {
  if (!editor || !activeTab) return;

  if (isSplitView) {
    closeSplitView();
  } else {
    openSplitView();
  }
}

function openSplitView() {
  if (!editor || !activeTab || isSplitView) return;

  const container = document.getElementById('editor-container');
  const originalModel = editor.getModel();

  // Create diff editor
  diffEditor = monaco.editor.createDiffEditor(container, {
    enableSplitViewResizing: true,
    renderSideBySide: true,
    readOnly: false,
    theme: settings.theme,
    fontSize: settings.fontSize,
    fontFamily: settings.fontFamily,
    minimap: { enabled: settings.minimap },
  });

  // Create a second model (copy of current)
  const secondModel = monaco.editor.createModel(originalModel.getValue(), originalModel.getLanguageId());

  diffEditor.setModel({
    original: originalModel,
    modified: secondModel
  });

  // Save original editor reference
  const originalEditor = editor;
  editor = diffEditor.getModifiedEditor();

  isSplitView = true;
  splitSecondTab = activeTab;

  showToast('Split view enabled', 'info');
}

function closeSplitView() {
  if (!diffEditor || !isSplitView) return;

  const container = document.getElementById('editor-container');
  const currentModel = diffEditor.getModifiedEditor().getModel();
  const originalModel = diffEditor.getOriginalEditor().getModel();

  // Destroy diff editor
  diffEditor.dispose();
  diffEditor = null;

  // Recreate single editor
  editor = monaco.editor.create(container, {
    model: originalModel,
    theme: settings.theme,
    fontSize: settings.fontSize,
    fontFamily: settings.fontFamily,
    minimap: { enabled: settings.minimap },
    lineNumbers: settings.lineNumbers ? 'on' : 'off',
    wordWrap: settings.wordWrap,
    cursorBlinking: settings.cursorBlinking,
    cursorStyle: settings.cursorStyle,
    scrollBeyondLastLine: settings.scrollBeyondLastLine,
    renderLineHighlight: settings.renderLineHighlight,
  });

  // Restore event handlers
  setupEditorEventHandlers(editor);

  isSplitView = false;
  splitSecondTab = null;

  showToast('Split view disabled', 'info');
}

// ─── Snippets Panel ────────────────────────────────────────────────────────────
const snippets = [
  { name: 'Function', prefix: 'fn', description: 'Define a function', body: 'fn ${1:name}(${2:params}) {\n  ${3:// body}\n}' },
  { name: 'If Statement', prefix: 'if', description: 'If statement', body: 'if ${1:condition} {\n  ${2:// code}\n}' },
  { name: 'While Loop', prefix: 'while', description: 'While loop', body: 'while ${1:condition} {\n  ${2:// code}\n}' },
  { name: 'For Loop', prefix: 'for', description: 'For loop', body: 'for ${1:item} in ${2:collection} {\n  ${3:// code}\n}' },
  { name: 'Print', prefix: 'print', description: 'Print to console', body: 'print(${1:value})' },
  { name: 'Return', prefix: 'ret', description: 'Return value', body: 'return ${1:value}' },
  { name: 'Import', prefix: 'import', description: 'Import module', body: 'import "${1:module}"' },
  { name: 'Struct', prefix: 'struct', description: 'Define a struct', body: 'struct ${1:name} {\n  ${2:field}: ${3:type}\n}' },
];

function renderSnippets() {
  const content = document.getElementById('snippets-content');
  content.innerHTML = snippets.map(s => `
    <div class="snippet-item" data-prefix="${s.prefix}" style="padding:8px;cursor:pointer;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;align-items:center" title="${s.description}">
      <div>
        <div style="color:var(--text);font-size:13px;font-weight:500">${s.name}</div>
        <div style="color:var(--dim);font-size:11px">${s.prefix}</div>
      </div>
      <span style="color:var(--blue);font-size:16px">➜</span>
    </div>
  `).join('');

  content.querySelectorAll('.snippet-item').forEach(item => {
    item.addEventListener('click', () => insertSnippet(item.dataset.prefix));
  });
}

function insertSnippet(prefix) {
  const snippet = snippets.find(s => s.prefix === prefix);
  if (!snippet || !editor) return;

  const position = editor.getPosition();
  editor.trigger('keyboard', 'type', { text: snippet.body });
  showToast(`Inserted snippet: ${snippet.name}`, 'info');
}

// ─── Context menus ───────────────────────────────────────────────────────────
function showCtxMenu(x, y, items) {
  const menu = document.getElementById('ctx-menu');
  menu.innerHTML = '';
  for (const item of items) {
    if (item === 'sep') {
      const sep = document.createElement('div'); sep.className = 'ctx-sep'; menu.appendChild(sep);
    } else {
      const el = document.createElement('div');
      el.className = 'ctx-item' + (item.danger ? ' danger' : '');
      el.innerHTML = `<span>${item.label}</span>${item.key ? `<span style="color:var(--dim);font-size:11px">${item.key}</span>` : ''}`;
      el.addEventListener('click', () => { hideCtxMenu(); item.action && item.action(); });
      menu.appendChild(el);
    }
  }
  // Position
  menu.style.display = 'block';
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  const vw = window.innerWidth, vh = window.innerHeight;
  menu.style.left = (x + mw > vw ? vw - mw - 8 : x) + 'px';
  menu.style.top  = (y + mh > vh ? vh - mh - 8 : y) + 'px';
}

function hideCtxMenu() {
  document.getElementById('ctx-menu').style.display = 'none';
}

function showTreeContextMenu(e, entry) {
  const items = [];
  if (!entry.isDir) {
    items.push({ label: 'Open',         action: () => openFileInEditor(entry.path) });
    items.push({ label: 'Run with Sade',action: async () => {
      await openFileInEditor(entry.path);
      runCode();
    }});
    items.push('sep');
  }
  items.push({ label: 'New File',       action: () => promptCreateFile(entry.isDir ? entry.path : path.dirname(entry.path)) });
  items.push({ label: 'New Folder',     action: () => promptCreateFolder(entry.isDir ? entry.path : path.dirname(entry.path)) });
  items.push('sep');
  items.push({ label: 'Rename',         action: () => promptRename(entry) });
  items.push({ label: 'Delete', danger: true, action: () => promptDelete(entry) });
  items.push('sep');
  items.push({ label: 'Reveal in Explorer', action: () => ipcRenderer.send('show-item-in-folder', entry.path) });
  items.push({ label: 'Copy Path',          action: () => require('electron').clipboard.writeText(entry.path) });
  showCtxMenu(e.clientX, e.clientY, items);
}

function showTabContextMenu(e, filePath) {
  showCtxMenu(e.clientX, e.clientY, [
    { label: 'Close',               action: () => closeTab(filePath) },
    { label: 'Close Others',        action: () => closeOtherTabs(filePath) },
    { label: 'Close All',           action: () => closeAllTabs() },
    'sep',
    { label: 'Reveal in Explorer',  action: () => ipcRenderer.send('show-item-in-folder', filePath) },
    { label: 'Copy Path',           action: () => require('electron').clipboard.writeText(filePath) },
  ]);
}

async function closeOtherTabs(keep) {
  for (const tab of [...openTabs].filter(t => t.path !== keep)) await closeTab(tab.path);
}
async function closeAllTabs() {
  for (const tab of [...openTabs]) await closeTab(tab.path);
}

// ─── File creation modals ─────────────────────────────────────────────────────
async function promptCreateFile(dirPath) {
  const name = await showModal('New File', 'Enter file name:', 'untitled.sade');
  if (!name) return;
  const fp = path.join(dirPath, name);
  await ipc.createFile(fp);
  await loadFileTree(projectRoot);
  await openFileInEditor(fp);
}

async function promptCreateFolder(dirPath) {
  const name = await showModal('New Folder', 'Enter folder name:', 'folder');
  if (!name) return;
  await ipc.mkdir(path.join(dirPath, name));
  await loadFileTree(projectRoot);
}

async function promptRename(entry) {
  const name = await showModal('Rename', 'New name:', path.basename(entry.path));
  if (!name || name === path.basename(entry.path)) return;
  const newPath = path.join(path.dirname(entry.path), name);
  // Update open tab if renamed
  const tab = openTabs.find(t => t.path === entry.path);
  if (tab) {
    tab.path = newPath;
    if (activeTab === entry.path) activeTab = newPath;
    renderTabs();
  }
  await ipc.rename(entry.path, newPath);
  await loadFileTree(projectRoot);
}

async function promptDelete(entry) {
  const ok = await ipc.confirm(
    `Delete ${entry.name}?`,
    `This will permanently delete "${entry.path}".`
  );
  if (!ok) return;
  if (!entry.isDir) {
    await closeTab(entry.path);
    await ipc.deleteFile(entry.path);
  }
  await loadFileTree(projectRoot);
}

// ─── Modal input ──────────────────────────────────────────────────────────────
function showModal(title, msg, defaultVal = '') {
  return new Promise(resolve => {
    document.getElementById('modal-title').textContent = msg;
    const input = document.getElementById('modal-input');
    input.value = defaultVal;
    document.getElementById('modal-overlay').style.display = 'flex';
    input.focus(); input.select();

    const ok  = () => { document.getElementById('modal-overlay').style.display = 'none'; resolve(input.value.trim()); };
    const no  = () => { document.getElementById('modal-overlay').style.display = 'none'; resolve(null); };
    document.getElementById('modal-ok').onclick     = ok;
    document.getElementById('modal-cancel').onclick = no;
    input.onkeydown = e => { if (e.key === 'Enter') ok(); if (e.key === 'Escape') no(); };
  });
}

// ─── Toast notification ──────────────────────────────────────────────────────
let toastTimer = null;
function showToast(msg, type = 'info') {
  const t = document.getElementById('toast');
  const colors = { info: 'var(--blue)', success: 'var(--green)', error: 'var(--red)', warn: 'var(--yellow)' };
  t.style.borderLeftColor = colors[type] || colors.info;
  t.style.borderLeft = `3px solid ${colors[type] || colors.info}`;
  t.textContent = msg;
  t.style.display = 'block';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.style.display = 'none'; }, 3000);
}

// ─── Resizable panels ─────────────────────────────────────────────────────────
function initResizers() {
  // Sidebar
  let sideResizing = false, sideStartX = 0, sideStartW = 0;
  const sash = document.getElementById('sidebar-sash');
  sash.addEventListener('mousedown', e => {
    sideResizing = true; sideStartX = e.clientX;
    sideStartW = parseInt(getComputedStyle(document.getElementById('sidebar')).width);
    sash.classList.add('dragging');
    e.preventDefault();
  });
  document.addEventListener('mousemove', e => {
    if (!sideResizing) return;
    const w = Math.max(150, Math.min(600, sideStartW + (e.clientX - sideStartX)));
    document.getElementById('sidebar').style.width = w + 'px';
  });
  document.addEventListener('mouseup', () => {
    if (sideResizing) { sideResizing = false; sash.classList.remove('dragging'); }
  });

  // Panel height
  let panelResizing = false, panelStartY = 0, panelStartH = 0;
  const psash = document.getElementById('panel-sash');
  psash.addEventListener('mousedown', e => {
    panelResizing = true; panelStartY = e.clientY;
    panelStartH = parseInt(getComputedStyle(document.getElementById('bottom-panel')).height);
    psash.classList.add('dragging');
    e.preventDefault();
  });
  document.addEventListener('mousemove', e => {
    if (!panelResizing) return;
    const h = Math.max(100, Math.min(600, panelStartH - (e.clientY - panelStartY)));
    document.getElementById('bottom-panel').style.height = h + 'px';
  });
  document.addEventListener('mouseup', () => {
    if (panelResizing) { panelResizing = false; psash.classList.remove('dragging'); }
  });
}

// ─── Dropdown menus ───────────────────────────────────────────────────────────
const menus = {
  file: [
    { label: 'New File',    key: 'Ctrl+N',   action: newFile },
    { label: 'Open File…',  key: 'Ctrl+O',   action: openFile },
    { label: 'Open Folder…',key: 'Ctrl+K O', action: openFolder },
    'sep',
    { label: 'Save',        key: 'Ctrl+S',   action: saveFile },
    { label: 'Save All',    key: 'Ctrl+K S', action: saveAllFiles },
    'sep',
    { label: 'Close Tab',   key: 'Ctrl+W',   action: () => closeTab(activeTab) },
  ],
  edit: [
    { label: 'Undo',        key: 'Ctrl+Z',   action: () => editor?.trigger('','undo','') },
    { label: 'Redo',        key: 'Ctrl+Y',   action: () => editor?.trigger('','redo','') },
    'sep',
    { label: 'Cut',         key: 'Ctrl+X',   action: () => editor?.trigger('','editor.action.clipboardCutAction','') },
    { label: 'Copy',        key: 'Ctrl+C',   action: () => editor?.trigger('','editor.action.clipboardCopyAction','') },
    { label: 'Paste',       key: 'Ctrl+V',   action: () => editor?.trigger('','editor.action.clipboardPasteAction','') },
    'sep',
    { label: 'Find',        key: 'Ctrl+F',   action: () => editor?.trigger('','actions.find','') },
    { label: 'Replace',     key: 'Ctrl+H',   action: () => editor?.trigger('','editor.action.startFindReplaceAction','') },
    'sep',
    { label: 'Format Document', key: 'Shift+Alt+F', action: () => editor?.trigger('','editor.action.formatDocument','') },
  ],
  view: [
    { label: 'Toggle Terminal',  key: 'Ctrl+`', action: togglePanel },
    { label: 'Toggle Sidebar',   key: 'Ctrl+B', action: toggleSidebar },
    { label: 'Zoom In',          key: 'Ctrl+=', action: () => { const s = editor.getOption(monaco.editor.EditorOption.fontSize); editor.updateOptions({fontSize: s+1}); } },
    { label: 'Zoom Out',         key: 'Ctrl+-', action: () => { const s = editor.getOption(monaco.editor.EditorOption.fontSize); editor.updateOptions({fontSize: s-1}); } },
  ],
  run: [
    { label: 'Run Sade File',    key: 'F5',     action: runCode },
    { label: 'Stop',             key: 'Shift+F5',action: stopCode },
  ],
  terminal: [
    { label: 'New Terminal',     key: 'Ctrl+Shift+`', action: () => { showPanel('terminal'); termInput.focus(); } },
    { label: 'Clear Terminal',   action: clearTerminal },
  ],
  help: [
    { label: 'Check for Updates', action: () => ipcRenderer.send('check-for-updates') },
    { label: 'About Sade IDE',   action: () => showToast('Sade IDE v2.0 — Professional Language Development Environment') },
    { label: 'Keyboard Shortcuts', action: () => editor?.trigger('','editor.action.keybindingsReference','') },
  ],
};

function initMenuBar() {
  document.querySelectorAll('.mb-item').forEach(item => {
    item.addEventListener('click', e => {
      e.stopPropagation();
      const open = item.classList.contains('open');
      closeAllMenus();
      if (open) return;
      item.classList.add('open');
      const menuDef = menus[item.dataset.menu];
      if (!menuDef) return;
      const rect = item.getBoundingClientRect();
      showCtxMenu(rect.left, rect.bottom, menuDef);
      document.getElementById('ctx-menu').style.top = rect.bottom + 'px';
    });
  });
}

function closeAllMenus() {
  document.querySelectorAll('.mb-item.open').forEach(i => i.classList.remove('open'));
  hideCtxMenu();
}

function togglePanel() {
  panelVisible = !panelVisible;
  const bp = document.getElementById('bottom-panel');
  const ps = document.getElementById('panel-sash');
  bp.style.display = panelVisible ? '' : 'none';
  ps.style.display = panelVisible ? '' : 'none';
  if (panelVisible) termInput.focus();
}

function toggleSidebar() {
  const sb = document.getElementById('sidebar');
  const ab = document.getElementById('activitybar');
  const shown = sb.style.display !== 'none';
  sb.style.display = shown ? 'none' : '';
  document.getElementById('sidebar-sash').style.display = shown ? 'none' : '';
}

// ─── Welcome screen ───────────────────────────────────────────────────────────
function renderWelcomeRecent() {
  const el = document.getElementById('wl-recent');
  if (!el) return;
  if (recentFiles.length === 0) {
    el.innerHTML = '<span style="color:var(--dim);font-size:12px">No recent files.</span>';
    return;
  }
  el.innerHTML = recentFiles.slice(0, 6).map(f =>
    `<a class="wl-link" data-path="${f}" title="${f}">${path.basename(f)}</a>`
  ).join('');
  el.querySelectorAll('[data-path]').forEach(a => {
    a.addEventListener('click', () => openFileInEditor(a.dataset.path));
  });
}

// ─── Search in files ─────────────────────────────────────────────────────────
async function searchInFiles(query) {
  if (!query || !projectRoot) return;
  
  const useRegex = document.getElementById('search-regex').checked;
  const useCase = document.getElementById('search-case').checked;
  const results = document.getElementById('search-results');
  
  results.innerHTML = '<div style="padding:4px 8px;color:var(--dim);font-size:11px">Searching…</div>';
  
  const hits = [];
  await searchDir(projectRoot, query, hits, useRegex, useCase);
  
  if (hits.length === 0) {
    results.innerHTML = '<div style="padding:4px 8px;color:var(--dim);font-size:11px">No results found.</div>';
    return;
  }
  
  results.innerHTML = hits.map(hit => `
    <div class="sr-file">${path.relative(projectRoot, hit.file)}</div>
    ${hit.lines.map(l => `
      <div class="sr-match" data-file="${hit.file}" data-line="${l.no}">
        <span class="ln">${l.no}</span>
        <span class="txt">${escapeHtml(l.text.trim())}</span>
      </div>`).join('')}
  `).join('');
  
  results.querySelectorAll('.sr-match').forEach(el => {
    el.addEventListener('click', async () => {
      await openFileInEditor(el.dataset.file);
      editor.revealLineInCenter(parseInt(el.dataset.line));
      editor.setSelection({
        startLineNumber: parseInt(el.dataset.line),
        startColumn: 1,
        endLineNumber: parseInt(el.dataset.line),
        endColumn: 1000
      });
    });
  });
}

async function replaceInFiles() {
  const query = document.getElementById('search-query').value;
  const replace = document.getElementById('replace-query').value;
  const useRegex = document.getElementById('search-regex').checked;
  
  if (!query || !projectRoot) {
    showToast('Please enter a search query', 'warn');
    return;
  }
  
  if (!replace) {
    showToast('Please enter a replacement string', 'warn');
    return;
  }
  
  const hits = [];
  await searchDir(projectRoot, query, hits, useRegex, false);
  
  if (hits.length === 0) {
    showToast('No matches found to replace', 'warn');
    return;
  }
  
  let totalReplaced = 0;
  for (const hit of hits) {
    try {
      let content = await ipc.readFile(hit.file);
      if (!content.ok) continue;
      
      let newContent = content.content;
      if (useRegex) {
        try {
          const regex = new RegExp(query, 'g');
          newContent = newContent.replace(regex, replace);
        } catch (e) {
          showToast(`Invalid regex: ${e.message}`, 'error');
          return;
        }
      } else {
        newContent = newContent.split(query).join(replace);
      }
      
      if (newContent !== content.content) {
        await ipc.writeFile(hit.file, newContent);
        totalReplaced++;
      }
    } catch (e) {
      console.error(`Failed to replace in ${hit.file}:`, e);
    }
  }
  
  showToast(`Replaced ${totalReplaced} occurrences across ${hits.length} files`, 'success');
  searchInFiles(query); // Refresh search results
}

async function searchDir(dirPath, query, hits, useRegex, useCase, depth = 0) {
  if (depth > 6) return;
  const entries = await ipc.readDir(dirPath);
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    if (e.isDir) await searchDir(e.path, query, hits, useRegex, useCase, depth + 1);
    else {
      const skip = ['.exe','.dll','.png','.jpg','.gif','.ico','.zip','.pdf'];
      if (skip.some(x => e.name.endsWith(x))) continue;
      try {
        const res = await ipc.readFile(e.path);
        if (!res.ok) continue;
        const lines = res.content.split('\n');
        const matched = lines.map((text, i) => ({ no: i+1, text }))
          .filter(l => {
            const searchTarget = useCase ? l.text : l.text.toLowerCase();
            const searchQuery = useCase ? query : query.toLowerCase();
            if (useRegex) {
              try {
                return new RegExp(query, useCase ? '' : 'i').test(l.text);
              } catch {
                return searchTarget.includes(searchQuery);
              }
            }
            return searchTarget.includes(searchQuery);
          });
        if (matched.length > 0) hits.push({ file: e.path, lines: matched.slice(0,5) });
      } catch {}
    }
  }
}

function escapeHtml(str) {
  return str.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

// ─── Command Palette ──────────────────────────────────────────────────────────
const commands = [
  { id: 'new-file', label: 'File: New File', icon: '📄', shortcut: 'Ctrl+N', action: newFile },
  { id: 'open-file', label: 'File: Open File', icon: '📂', shortcut: 'Ctrl+O', action: openFile },
  { id: 'open-folder', label: 'File: Open Folder', icon: '📁', shortcut: 'Ctrl+K O', action: openFolder },
  { id: 'save', label: 'File: Save', icon: '💾', shortcut: 'Ctrl+S', action: saveFile },
  { id: 'save-all', label: 'File: Save All', icon: '💾', shortcut: 'Ctrl+K S', action: saveAllFiles },
  { id: 'close-tab', label: 'File: Close Tab', icon: '✕', shortcut: 'Ctrl+W', action: () => closeTab(activeTab) },
  { id: 'run', label: 'Run: Run Sade File', icon: '▶', shortcut: 'F5', action: runCode },
  { id: 'stop', label: 'Run: Stop', icon: '⏹', shortcut: 'Shift+F5', action: stopCode },
  { id: 'toggle-terminal', label: 'View: Toggle Terminal', icon: '🖥', shortcut: 'Ctrl+`', action: togglePanel },
  { id: 'toggle-sidebar', label: 'View: Toggle Sidebar', icon: '📋', shortcut: 'Ctrl+B', action: toggleSidebar },
  { id: 'toggle-split', label: 'View: Toggle Split Editor', icon: '⇄', shortcut: 'Ctrl+\\', action: toggleSplitView },
  { id: 'settings', label: 'Preferences: Open Settings', icon: '⚙', shortcut: 'Ctrl+,', action: () => switchSidebar('settings') },
  { id: 'explorer', label: 'View: Show Explorer', icon: '📁', shortcut: 'Ctrl+Shift+E', action: () => switchSidebar('explorer') },
  { id: 'search', label: 'View: Show Search', icon: '🔍', shortcut: 'Ctrl+Shift+F', action: () => switchSidebar('search') },
  { id: 'git', label: 'View: Show Source Control', icon: '🔀', shortcut: 'Ctrl+Shift+G', action: () => switchSidebar('git') },
  { id: 'tasks', label: 'View: Show Tasks', icon: '✓', shortcut: 'Ctrl+Shift+T', action: () => switchSidebar('tasks') },
  { id: 'tests', label: 'View: Show Tests', icon: '🧪', shortcut: 'Ctrl+Shift+U', action: () => switchSidebar('tests') },
  { id: 'debug', label: 'View: Show Run and Debug', icon: '🐛', shortcut: 'Ctrl+Shift+D', action: () => switchSidebar('debug') },
  { id: 'profile-run', label: 'Run: Run with Profiling', icon: '📊', shortcut: 'Ctrl+F6', action: runWithProfiling },
  { id: 'format-doc', label: 'Edit: Format Document', icon: '✨', shortcut: 'Shift+Alt+F', action: () => editor?.trigger('','editor.action.formatDocument','') },
  { id: 'find', label: 'Edit: Find', icon: '🔍', shortcut: 'Ctrl+F', action: () => editor?.trigger('','actions.find','') },
  { id: 'replace', label: 'Edit: Replace', icon: '🔄', shortcut: 'Ctrl+H', action: () => editor?.trigger('','editor.action.startFindReplaceAction','') },
  { id: 'zoom-in', label: 'View: Zoom In', icon: '🔍', shortcut: 'Ctrl+=', action: () => { const s = editor.getOption(monaco.editor.EditorOption.fontSize); editor.updateOptions({fontSize: s+1}); } },
  { id: 'zoom-out', label: 'View: Zoom Out', icon: '🔍', shortcut: 'Ctrl+-', action: () => { const s = editor.getOption(monaco.editor.EditorOption.fontSize); editor.updateOptions({fontSize: s-1}); } },
];

let cpVisible = false;
let cpSelectedIndex = 0;
let cpFilteredCommands = [];
let cpMode = 'commands'; // 'commands' or 'files'

function showCommandPalette(mode = 'commands') {
  cpMode = mode;
  cpVisible = true;
  cpSelectedIndex = 0;
  document.getElementById('command-palette').style.display = 'flex';
  const input = document.getElementById('cp-input');
  input.value = '';
  input.placeholder = mode === 'files' ? 'Search files by name...' : 'Type a command or search...';
  input.focus();
  
  if (mode === 'files') {
    loadQuickOpenFiles();
  } else {
    cpFilteredCommands = [...commands];
    renderCommandPalette();
  }
}

function hideCommandPalette() {
  cpVisible = false;
  document.getElementById('command-palette').style.display = 'none';
}

function renderCommandPalette() {
  const results = document.getElementById('cp-results');
  
  if (cpMode === 'files') {
    renderQuickOpenFiles(results);
    return;
  }
  
  if (cpFilteredCommands.length === 0) {
    results.innerHTML = '<div class="cp-no-results">No commands found</div>';
    return;
  }
  results.innerHTML = cpFilteredCommands.map((cmd, i) => `
    <div class="cp-item ${i === cpSelectedIndex ? 'selected' : ''}" data-index="${i}">
      <span class="cp-item-icon">${cmd.icon}</span>
      <span class="cp-item-label">${cmd.label}</span>
      <span class="cp-item-shortcut">${cmd.shortcut || ''}</span>
    </div>
  `).join('');

  results.querySelectorAll('.cp-item').forEach((el, i) => {
    el.addEventListener('click', () => {
      cpFilteredCommands[i].action();
      hideCommandPalette();
    });
    el.addEventListener('mouseenter', () => {
      cpSelectedIndex = i;
      renderCommandPalette();
    });
  });
}

function filterCommands(query) {
  if (cpMode === 'files') {
    filterQuickOpenFiles(query);
    return;
  }
  
  const q = query.toLowerCase();
  cpFilteredCommands = commands.filter(cmd =>
    cmd.label.toLowerCase().includes(q) || cmd.id.toLowerCase().includes(q)
  );
  cpSelectedIndex = 0;
  renderCommandPalette();
}

// ─── Quick Open (Ctrl+P) ─────────────────────────────────────────────────────
let quickOpenFiles = [];

async function loadQuickOpenFiles() {
  quickOpenFiles = [];
  if (projectRoot) {
    await collectFiles(projectRoot);
  }
  // Add recent files
  for (const f of recentFiles) {
    if (!quickOpenFiles.find(qf => qf.path === f)) {
      quickOpenFiles.push({ path: f, name: path.basename(f), isRecent: true });
    }
  }
  renderQuickOpenFiles(document.getElementById('cp-results'));
}

async function collectFiles(dirPath, depth = 0) {
  if (depth > 8) return;
  try {
    const entries = await ipc.readDir(dirPath);
    for (const entry of entries) {
      if (entry.name.startsWith('.') && !['gitignore','.env'].some(s => entry.name.includes(s))) {
        if (depth === 0 && !entry.isDir) continue;
      }
      if (entry.name === 'node_modules') continue;
      
      if (entry.isDir) {
        await collectFiles(entry.path, depth + 1);
      } else {
        quickOpenFiles.push({
          path: entry.path,
          name: entry.name,
          relPath: projectRoot ? path.relative(projectRoot, entry.path) : entry.path
        });
      }
    }
  } catch {}
}

function renderQuickOpenFiles(results) {
  if (quickOpenFiles.length === 0) {
    results.innerHTML = '<div class="cp-no-results">No files found. Open a folder first.</div>';
    return;
  }
  results.innerHTML = quickOpenFiles.slice(0, 50).map((file, i) => `
    <div class="cp-item ${i === cpSelectedIndex ? 'selected' : ''}" data-index="${i}" data-path="${file.path}">
      <span class="cp-item-icon">${fileIcon(file.name)}</span>
      <span class="cp-item-label">${file.name}</span>
      <span class="cp-item-shortcut" style="opacity:0.6">${file.relPath || ''}</span>
    </div>
  `).join('');

  results.querySelectorAll('.cp-item').forEach((el, i) => {
    el.addEventListener('click', () => {
      openFileInEditor(el.dataset.path);
      hideCommandPalette();
    });
    el.addEventListener('mouseenter', () => {
      cpSelectedIndex = i;
      renderCommandPalette();
    });
  });
}

function filterQuickOpenFiles(query) {
  const q = query.toLowerCase();
  if (!q) {
    loadQuickOpenFiles();
    return;
  }
  
  const filtered = quickOpenFiles.filter(f =>
    f.name.toLowerCase().includes(q) || f.relPath.toLowerCase().includes(q)
  );
  
  const results = document.getElementById('cp-results');
  cpSelectedIndex = 0;
  quickOpenFiles = filtered;
  renderQuickOpenFiles(results);
}

const cpInput = document.getElementById('cp-input');
cpInput.addEventListener('input', e => filterCommands(e.target.value));
cpInput.addEventListener('keydown', e => {
  if (e.key === 'Escape') { hideCommandPalette(); return; }
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    const maxLen = cpMode === 'files' ? quickOpenFiles.length : cpFilteredCommands.length;
    cpSelectedIndex = Math.min(cpSelectedIndex + 1, maxLen - 1);
    renderCommandPalette();
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    cpSelectedIndex = Math.max(cpSelectedIndex - 1, 0);
    renderCommandPalette();
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    if (cpMode === 'files' && quickOpenFiles[cpSelectedIndex]) {
      openFileInEditor(quickOpenFiles[cpSelectedIndex].path);
      hideCommandPalette();
    } else if (cpMode === 'commands' && cpFilteredCommands[cpSelectedIndex]) {
      cpFilteredCommands[cpSelectedIndex].action();
      hideCommandPalette();
    }
  }
});
document.getElementById('command-palette').addEventListener('click', e => {
  if (e.target.id === 'command-palette') hideCommandPalette();
});

// ─── Keyboard shortcuts ───────────────────────────────────────────────────────
document.addEventListener('keydown', e => {
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && e.shiftKey && e.key === 'P') { e.preventDefault(); showCommandPalette('commands'); }
  if (ctrl && e.key === 'p') { e.preventDefault(); showCommandPalette('files'); }
  if (ctrl && e.key === 's')  { e.preventDefault(); e.shiftKey ? saveAllFiles() : saveFile(); }
  if (ctrl && e.key === 'o')  { e.preventDefault(); openFile(); }
  if (ctrl && e.key === 'n')  { e.preventDefault(); newFile(); }
  if (ctrl && e.key === 'w')  { e.preventDefault(); if (activeTab) closeTab(activeTab); }
  if (ctrl && e.key === 'b')  { e.preventDefault(); toggleSidebar(); }
  if (ctrl && e.key === '`')  { e.preventDefault(); togglePanel(); if (panelVisible) termInput.focus(); }
  if (ctrl && e.key === ',') { e.preventDefault(); switchSidebar('settings'); }
  if (ctrl && e.key === '\\') { e.preventDefault(); toggleSplitView(); }
  if (e.key === 'F5')         { e.preventDefault(); runCode(); }
  if (e.key === 'F6')         { e.preventDefault(); runWithProfiling(); }
  if (e.key === 'Escape')     { hideCtxMenu(); if (cpVisible) hideCommandPalette(); }
  if (ctrl && e.shiftKey && e.key === 'E') { e.preventDefault(); switchSidebar('explorer'); }
  if (ctrl && e.shiftKey && e.key === 'F') { e.preventDefault(); switchSidebar('search'); document.getElementById('search-query')?.focus(); }
  if (ctrl && e.shiftKey && e.key === 'T') { e.preventDefault(); switchSidebar('tasks'); }
  if (ctrl && e.shiftKey && e.key === 'G') { e.preventDefault(); switchSidebar('git'); }
  if (ctrl && e.shiftKey && e.key === 'U') { e.preventDefault(); switchSidebar('tests'); }
});

// ─── Window control ───────────────────────────────────────────────────────────
document.getElementById('tbtn-minimize').addEventListener('click', () => ipcRenderer.send('win-minimize'));
document.getElementById('tbtn-maximize').addEventListener('click', () => ipcRenderer.send('win-maximize'));
document.getElementById('tbtn-close').   addEventListener('click', () => ipcRenderer.send('win-close'));
ipcRenderer.on('window-state', (_, state) => {
  const btn = document.getElementById('tbtn-maximize');
  btn.title = state === 'maximized' ? 'Restore Down' : 'Maximize';
});

// ─── Settings Management ─────────────────────────────────────────────────────────
const defaultSettings = {
  fontSize: 14,
  tabSize: 4,
  lineNumbers: true,
  minimap: true,
  wordWrap: 'off',
  fontFamily: "'Cascadia Code', 'Fira Code', Consolas, 'Courier New', monospace",
  theme: 'sade-dark',
  cursorBlinking: 'blink',
  cursorStyle: 'line',
  autoSave: 'off',
  formatOnPaste: true,
  formatOnType: false,
  scrollBeyondLastLine: false,
  renderLineHighlight: 'all',
  quickSuggestions: true,
  suggestOnTriggerCharacters: true,
  parameterHints: true,
};

let settings = JSON.parse(localStorage.getItem('sade-settings') || JSON.stringify(defaultSettings));

function saveSettings() {
  localStorage.setItem('sade-settings', JSON.stringify(settings));
}

function loadSettingsToUI() {
  // Set UI values from settings
  document.getElementById('val-fontSize').textContent = settings.fontSize;
  document.getElementById('val-tabSize').textContent = settings.tabSize;
  document.getElementById('setting-lineNumbers').checked = settings.lineNumbers;
  document.getElementById('setting-minimap').checked = settings.minimap;
  document.getElementById('setting-wordWrap').value = settings.wordWrap;
  document.getElementById('setting-fontFamily').value = settings.fontFamily;
  document.getElementById('setting-theme').value = settings.theme;
  document.getElementById('setting-cursorBlinking').value = settings.cursorBlinking;
  document.getElementById('setting-cursorStyle').value = settings.cursorStyle;
  document.getElementById('setting-autoSave').value = settings.autoSave;
  document.getElementById('setting-formatOnPaste').checked = settings.formatOnPaste;
  document.getElementById('setting-formatOnType').checked = settings.formatOnType;
  document.getElementById('setting-scrollBeyondLastLine').checked = settings.scrollBeyondLastLine;
  document.getElementById('setting-renderLineHighlight').value = settings.renderLineHighlight;
  document.getElementById('setting-quickSuggestions').checked = settings.quickSuggestions;
  document.getElementById('setting-suggestOnTriggerCharacters').checked = settings.suggestOnTriggerCharacters;
  document.getElementById('setting-parameterHints').checked = settings.parameterHints;
}

function applySettingsToEditor() {
  if (!editor || !monacoReady) return;

  editor.updateOptions({
    fontSize: settings.fontSize,
    tabSize: settings.tabSize,
    lineNumbers: settings.lineNumbers ? 'on' : 'off',
    minimap: { enabled: settings.minimap },
    wordWrap: settings.wordWrap,
    fontFamily: settings.fontFamily,
    cursorBlinking: settings.cursorBlinking,
    cursorStyle: settings.cursorStyle,
    scrollBeyondLastLine: settings.scrollBeyondLastLine,
    renderLineHighlight: settings.renderLineHighlight,
    formatOnPaste: settings.formatOnPaste,
    formatOnType: settings.formatOnType,
    quickSuggestions: settings.quickSuggestions,
    suggestOnTriggerCharacters: settings.suggestOnTriggerCharacters,
    parameterHints: { enabled: settings.parameterHints },
  });

  // Apply theme
  monaco.editor.setTheme(settings.theme);

  // Update status bar
  document.getElementById('sb-spaces').textContent = `Spaces: ${settings.tabSize}`;
}

function updateSetting(key, value) {
  settings[key] = value;
  saveSettings();
  loadSettingsToUI();
  applySettingsToEditor();
}

function resetSettings() {
  settings = { ...defaultSettings };
  saveSettings();
  loadSettingsToUI();
  applySettingsToEditor();
  showToast('Settings reset to defaults', 'info');
}

function initSettingsPanel() {
  loadSettingsToUI();

  // Font size buttons
  document.querySelectorAll('.setting-btn[data-setting="fontSize"]').forEach(btn => {
    btn.addEventListener('click', () => {
      const action = btn.dataset.action;
      let newVal = settings.fontSize + (action === 'increase' ? 1 : -1);
      newVal = Math.max(8, Math.min(40, newVal));
      updateSetting('fontSize', newVal);
    });
  });

  // Tab size buttons
  document.querySelectorAll('.setting-btn[data-setting="tabSize"]').forEach(btn => {
    btn.addEventListener('click', () => {
      const action = btn.dataset.action;
      let newVal = settings.tabSize + (action === 'increase' ? 1 : -1);
      newVal = Math.max(1, Math.min(8, newVal));
      updateSetting('tabSize', newVal);
    });
  });

  // Checkboxes
  const checkboxSettings = [
    'lineNumbers', 'minimap', 'formatOnPaste', 'formatOnType',
    'scrollBeyondLastLine', 'quickSuggestions', 'suggestOnTriggerCharacters', 'parameterHints'
  ];
  checkboxSettings.forEach(key => {
    const el = document.getElementById(`setting-${key}`);
    if (el) {
      el.addEventListener('change', () => updateSetting(key, el.checked));
    }
  });

  // Selects
  const selectSettings = [
    'wordWrap', 'fontFamily', 'theme', 'cursorBlinking', 'cursorStyle',
    'autoSave', 'renderLineHighlight'
  ];
  selectSettings.forEach(key => {
    const el = document.getElementById(`setting-${key}`);
    if (el) {
      el.addEventListener('change', () => updateSetting(key, el.value));
    }
  });

  // Reset button
  document.getElementById('settings-reset').addEventListener('click', resetSettings);
}

// ─── Boot ──────────────────────────────────────────────────────────────────────
console.log('Sade IDE: Starting boot process...');

window.__amdr(['vs/editor/editor.main'], function() {
  console.log('Sade IDE: Monaco loaded');
  initMonaco();
  initResizers();
  initMenuBar();
  renderWelcomeRecent();

  // Initialize and apply settings
  initSettingsPanel();
  applySettingsToEditor();

  // Start LSP server
  startLSP();

  // Activity bar
  document.querySelectorAll('.ab-item[data-panel]').forEach(item => {
    item.addEventListener('click', () => switchSidebar(item.dataset.panel));
  });

  // Panel tabs
  document.querySelectorAll('.ptab').forEach(t => {
    t.addEventListener('click', () => showPanel(t.dataset.sub));
  });

  // Panel buttons
  document.getElementById('panel-close').addEventListener('click', () => {
    panelVisible = false;
    document.getElementById('bottom-panel').style.display = 'none';
    document.getElementById('panel-sash').style.display = 'none';
  });
  document.getElementById('panel-clear').addEventListener('click', clearTerminal);
  document.getElementById('panel-kill').addEventListener('click', stopCode);
  
  // Debug control buttons
  document.getElementById('panel-debug-continue').addEventListener('click', debugContinue);
  document.getElementById('panel-debug-step').addEventListener('click', debugStepOver);
  document.getElementById('panel-debug-step-in').addEventListener('click', debugStepInto);
  document.getElementById('panel-debug-step-out').addEventListener('click', debugStepOut);
  
  document.getElementById('panel-new-terminal').addEventListener('click', () => {
    showPanel('terminal');
    clearTerminal();
    appendTerminal('New terminal session\n', 'info');
    termInput.focus();
  });

  // File explorer buttons
  const ibNewFile = document.getElementById('ib-new-file');
  if (ibNewFile) ibNewFile.addEventListener('click', () => projectRoot && promptCreateFile(projectRoot));
  
  const ibNewFolder = document.getElementById('ib-new-folder');
  if (ibNewFolder) ibNewFolder.addEventListener('click', () => projectRoot && promptCreateFolder(projectRoot));
  
  const ibOpenFolder = document.getElementById('ib-open-folder');
  if (ibOpenFolder) ibOpenFolder.addEventListener('click', openFolder);
  
  const btnOpenFolderBig = document.getElementById('btn-open-folder-big');
  if (btnOpenFolderBig) btnOpenFolderBig.addEventListener('click', openFolder);
  
  const btnNewProjectBig = document.getElementById('btn-new-project-big');
  if (btnNewProjectBig) btnNewProjectBig.addEventListener('click', newProject);
  
  const newProjectBtn = document.getElementById('new-project-btn');
  if (newProjectBtn) newProjectBtn.addEventListener('click', newProject);

  // Status bar
  document.getElementById('sb-run-btn').addEventListener('click', () => runCode(false));
  document.getElementById('sb-debug-btn').addEventListener('click', () => runCode(true));
  document.getElementById('sb-branch').addEventListener('click', () => switchSidebar('git'));
  document.getElementById('sb-lsp').addEventListener('click', () => showToast('LSP Server: sade_lsp.exe'));

  // Git commit button
  document.getElementById('git-commit-btn').addEventListener('click', commitChanges);
  document.getElementById('git-pull-btn').addEventListener('click', pullChanges);
  document.getElementById('git-push-btn').addEventListener('click', pushChanges);
  document.getElementById('git-new-branch-btn').addEventListener('click', createBranch);

  // Debug panel run button
  document.getElementById('debug-run-btn').addEventListener('click', runCode);

  // Welcome links
  document.getElementById('wl-new').addEventListener('click', newFile);
  document.getElementById('wl-open').addEventListener('click', openFile);
  document.getElementById('wl-folder').addEventListener('click', openFolder);
  document.getElementById('wl-docs').addEventListener('click', () =>
    ipcRenderer.send('open-external', 'https://github.com'));
  document.getElementById('wl-shortcuts').addEventListener('click', () =>
    editor?.trigger('','editor.action.keybindingsReference',''));

  // Search
  document.getElementById('search-btn').addEventListener('click', () =>
    searchInFiles(document.getElementById('search-query').value));
  document.getElementById('replace-btn').addEventListener('click', replaceInFiles);
  document.getElementById('search-query').addEventListener('keydown', e => {
    if (e.key === 'Enter') searchInFiles(e.target.value);
  });

  // Click outside closes menus
  document.addEventListener('click', e => {
    if (!e.target.closest('#ctx-menu') && !e.target.closest('.mb-item')) closeAllMenus();
    if (!e.target.closest('#ctx-menu')) hideCtxMenu();
  });

  // Settings gear - open settings panel
  document.getElementById('ab-settings').addEventListener('click', () => switchSidebar('settings'));

  // Load app info and check for sade.exe
  ipc.info().then(info => {
    if (!info.hasSade) {
      showToast('sade.exe not found. Place it next to the app.', 'warn');
    }
    appendTerminal(`Sade IDE v${info.version}\n`, 'info');
    appendTerminal(`Root: ${info.sadeRoot}\n`, 'info');
    appendTerminal(info.hasSade ? `sade.exe: found ✓\n` : `sade.exe: not found ✗\n`,
      info.hasSade ? 'success' : 'err');
    appendTerminal(`Type 'help' for available commands.\n\n`, 'info');
  });

  // Auto-open project root as folder
  ipc.info().then(info => {
    if (info.sadeRoot && fs.existsSync(info.sadeRoot)) {
      loadFileTree(info.sadeRoot);
    }
  });

  // ─── Auto-Update Listeners ─────────────────────────────────────────────────────
  ipcRenderer.on('update-status', (_, status) => {
    console.log('Update status:', status);
    if (status === 'checking') {
      showToast('Checking for updates...', 'info');
    }
  });

  ipcRenderer.on('update-available', (_, info) => {
    console.log('Update available:', info);
    const updateDialog = document.getElementById('update-dialog');
    const updateVersion = document.getElementById('update-version');
    const updateReleaseNotes = document.getElementById('update-release-notes');
    
    if (updateDialog && updateVersion) {
      updateVersion.textContent = info.version;
      if (updateReleaseNotes) {
        updateReleaseNotes.textContent = info.releaseNotes || 'No release notes available.';
      }
      updateDialog.classList.remove('hidden');
    } else {
      showToast(`Update available: v${info.version}`, 'info');
    }
  });

  ipcRenderer.on('update-not-available', (_, info) => {
    console.log('Update not available:', info);
    showToast('No updates available. You are on the latest version.', 'info');
  });

  ipcRenderer.on('update-error', (_, error) => {
    console.error('Update error:', error);
    showToast(`Update error: ${error}`, 'err');
  });

  ipcRenderer.on('update-progress', (_, progress) => {
    console.log('Update progress:', progress);
    const updateProgress = document.getElementById('update-progress');
    const updateProgressText = document.getElementById('update-progress-text');
    
    if (updateProgress) {
      const percent = Math.floor(progress.percent);
      updateProgress.style.width = `${percent}%`;
    }
    if (updateProgressText) {
      updateProgressText.textContent = `Downloading: ${Math.floor(progress.percent)}% (${Math.floor(progress.transferred / 1024 / 1024)}MB / ${Math.floor(progress.total / 1024 / 1024)}MB)`;
    }
  });

  ipcRenderer.on('update-downloaded', (_, info) => {
    console.log('Update downloaded:', info);
    const updateDialog = document.getElementById('update-dialog');
    const updateButtons = document.getElementById('update-buttons');
    const updateDownloadBtn = document.getElementById('update-download-btn');
    const updateInstallBtn = document.getElementById('update-install-btn');
    
    if (updateDialog && updateButtons) {
      if (updateDownloadBtn) updateDownloadBtn.classList.add('hidden');
      if (updateInstallBtn) updateInstallBtn.classList.remove('hidden');
    }
    showToast('Update downloaded! Restart to install.', 'success');
  });

  // Update button handlers
  const updateDownloadBtn = document.getElementById('update-download-btn');
  if (updateDownloadBtn) {
    updateDownloadBtn.addEventListener('click', () => {
      ipcRenderer.send('download-update');
    });
  }

  const updateInstallBtn = document.getElementById('update-install-btn');
  if (updateInstallBtn) {
    updateInstallBtn.addEventListener('click', () => {
      ipcRenderer.send('install-update');
    });
  }

  const updateCloseBtn = document.getElementById('update-close-btn');
  if (updateCloseBtn) {
    updateCloseBtn.addEventListener('click', () => {
      const updateDialog = document.getElementById('update-dialog');
      if (updateDialog) updateDialog.classList.add('hidden');
    });
  }

  const checkUpdatesBtn = document.getElementById('check-updates-btn');
  if (checkUpdatesBtn) {
    checkUpdatesBtn.addEventListener('click', () => {
      ipcRenderer.send('check-for-updates');
    });
  }
});
