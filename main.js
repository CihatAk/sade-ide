const { app, BrowserWindow, ipcMain, dialog, Menu, shell } = require('electron');
const { autoUpdater } = require('electron-updater');
const path   = require('path');
const fs     = require('fs');
const { spawn, execSync } = require('child_process');

let mainWindow   = null;
let runProcess   = null;
let lspProcess   = null;
let gdbProcess   = null;
let gdbCommandId = 0;
let gdbPendingCommands = new Map(); // commandId -> {resolve, reject}
let gdbBuffer = '';
let currentRoot  = path.join(__dirname, '..');
let activeProcesses = new Set(); // Track all active processes

const SADE_EXE = path.join(currentRoot, 'sade.exe');
const LSP_EXE = path.join(currentRoot, 'sade_lsp.exe');

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    frame: false,
    backgroundColor: '#1e1e1e',
    show: true,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      webSecurity: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription) => {
    console.error('Failed to load:', errorDescription);
  });

  // Open DevTools in development
  if (process.argv.includes('--dev')) {
    mainWindow.webContents.openDevTools();
  }

  mainWindow.on('maximize',   () => mainWindow.webContents.send('window-state', 'maximized'));
  mainWindow.on('unmaximize', () => mainWindow.webContents.send('window-state', 'normal'));
  mainWindow.on('focus',      () => mainWindow.webContents.send('window-state', 'focus'));
  mainWindow.on('blur',       () => mainWindow.webContents.send('window-state', 'blur'));

  mainWindow.on('closed', () => {
    // Kill all tracked processes
    if (runProcess) { runProcess.kill(); runProcess = null; }
    if (lspProcess) { lspProcess.kill(); lspProcess = null; }
    activeProcesses.forEach(proc => {
      try { proc.kill(); } catch (e) {}
    });
    activeProcesses.clear();
    mainWindow = null;
  });

  Menu.setApplicationMenu(null);
}

// ─── Window Controls ────────────────────────────────────────────────────────
ipcMain.on('win-minimize', () => mainWindow.minimize());
ipcMain.on('win-maximize', () => mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize());
ipcMain.on('win-close',    () => mainWindow.close());

// ─── File System ────────────────────────────────────────────────────────────
ipcMain.handle('fs-readdir', async (_, dirPath) => {
  try {
    const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
    return entries
      .map(e => ({ name: e.name, isDir: e.isDirectory(), path: path.join(dirPath, e.name) }))
      .sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
  } catch { return []; }
});

ipcMain.handle('fs-read', async (_, filePath) => {
  try { return { ok: true,  content: await fs.promises.readFile(filePath, 'utf-8') }; }
  catch(e) { return { ok: false, error: e.message }; }
});

ipcMain.handle('fs-write', async (_, filePath, content) => {
  try { await fs.promises.writeFile(filePath, content, 'utf-8'); return true; }
  catch { return false; }
});

ipcMain.handle('fs-create', async (_, filePath) => {
  try { await fs.promises.writeFile(filePath, '', 'utf-8'); return true; }
  catch { return false; }
});

ipcMain.handle('fs-mkdir', async (_, dirPath) => {
  try { await fs.promises.mkdir(dirPath, { recursive: true }); return true; }
  catch { return false; }
});

ipcMain.handle('fs-delete', async (_, filePath) => {
  try { await fs.promises.unlink(filePath); return true; }
  catch { return false; }
});

ipcMain.handle('fs-rename', async (_, oldPath, newPath) => {
  try { await fs.promises.rename(oldPath, newPath); return true; }
  catch { return false; }
});

ipcMain.handle('fs-exists', async (_, filePath) => {
  return fs.existsSync(filePath);
});

ipcMain.handle('fs-stat', async (_, filePath) => {
  try {
    const s = await fs.promises.stat(filePath);
    return { size: s.size, mtime: s.mtime.getTime(), isDir: s.isDirectory() };
  } catch { return null; }
});

// ─── Dialogs ────────────────────────────────────────────────────────────────
ipcMain.handle('dialog-open-file', async (_, opts = {}) => {
  const r = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile'],
    filters: [
      { name: 'Sade Files', extensions: ['sade'] },
      { name: 'Source Files', extensions: ['c','cpp','h','js','ts','py','rs'] },
      { name: 'All Files', extensions: ['*'] }
    ],
    ...opts
  });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('dialog-save-file', async (_, defaultName) => {
  const r = await dialog.showSaveDialog(mainWindow, {
    defaultPath: defaultName || 'untitled.sade',
    filters: [
      { name: 'Sade Files', extensions: ['sade'] },
      { name: 'All Files', extensions: ['*'] }
    ]
  });
  return r.canceled ? null : r.filePath;
});

ipcMain.handle('dialog-open-folder', async () => {
  const r = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
  if (r.canceled) return null;
  currentRoot = r.filePaths[0];
  return currentRoot;
});

ipcMain.handle('dialog-confirm', async (_, message, detail) => {
  const r = await dialog.showMessageBox(mainWindow, {
    type: 'question', buttons: ['Yes', 'No'], message, detail
  });
  return r.response === 0;
});

// ─── Running Code ────────────────────────────────────────────────────────────
ipcMain.on('run-start', (event, filePath) => {
  if (runProcess) { runProcess.kill(); runProcess = null; }

  const exe = fs.existsSync(SADE_EXE) ? SADE_EXE : 'sade';
  const cwd = path.dirname(filePath);

  runProcess = spawn(exe, [filePath], { cwd, shell: false });

  runProcess.stdout.on('data', d => mainWindow.webContents.send('run-stdout', d.toString()));
  runProcess.stderr.on('data', d => mainWindow.webContents.send('run-stderr', d.toString()));
  runProcess.on('exit',  code => {
    mainWindow.webContents.send('run-exit', code ?? -1);
    runProcess = null;
  });
  runProcess.on('error', err => {
    mainWindow.webContents.send('run-stderr', `\x1b[31mFailed to launch: ${err.message}\x1b[0m\n`);
    mainWindow.webContents.send('run-exit', -1);
    runProcess = null;
  });
});

ipcMain.on('run-stop', () => {
  if (runProcess) { runProcess.kill(); runProcess = null; }
  mainWindow.webContents.send('run-exit', -1);
});

ipcMain.on('run-stdin', (_, data) => {
  if (runProcess && runProcess.stdin) runProcess.stdin.write(data + '\n');
});

// ─── Build ───────────────────────────────────────────────────────────────────
ipcMain.on('build-start', (event, filePath) => {
  const dir  = path.dirname(filePath);
  const base = path.basename(filePath, path.extname(filePath));
  const out  = path.join(dir, base + '.exe');

  // Use Sade compiler for .sade files
  const exe = fs.existsSync(SADE_EXE) ? SADE_EXE : 'sade';
  const proc = spawn(exe, ['compile', filePath], { cwd: dir });

  proc.stdout.on('data', d => mainWindow.webContents.send('run-stdout', d.toString()));
  proc.stderr.on('data', d => mainWindow.webContents.send('run-stderr', d.toString()));
  proc.on('exit', code => mainWindow.webContents.send('build-exit', code, out));
});

// ─── Git ─────────────────────────────────────────────────────────────────────
ipcMain.handle('git-status', async (_, repoPath) => {
  try {
    const branch = execSync('git rev-parse --abbrev-ref HEAD', { cwd: repoPath, stdio: ['pipe', 'pipe', 'pipe'] }).toString().trim();
    const status = execSync('git status --porcelain', { cwd: repoPath, stdio: ['pipe', 'pipe', 'pipe'] }).toString().trim();
    const changes = status ? status.split('\n') : [];
    return { branch, changes };
  } catch { return { branch: null, changes: [] }; }
});

ipcMain.handle('git-commit', async (_, repoPath, message) => {
  try {
    execSync('git add -A', { cwd: repoPath });
    execSync(`git commit -m "${message.replace(/"/g, '\\"')}"`, { cwd: repoPath });
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('git-branches', async (_, repoPath) => {
  try {
    const branches = execSync('git branch -a', { cwd: repoPath, stdio: ['pipe', 'pipe', 'pipe'] }).toString().trim();
    const current = execSync('git rev-parse --abbrev-ref HEAD', { cwd: repoPath, stdio: ['pipe', 'pipe', 'pipe'] }).toString().trim();
    const list = branches.split('\n').map(b => b.trim().replace(/^\*?\s*/, ''));
    return { current, list };
  } catch { return { current: null, list: [] }; }
});

ipcMain.handle('git-checkout', async (_, repoPath, branch) => {
  try {
    execSync(`git checkout ${branch}`, { cwd: repoPath, stdio: ['pipe', 'pipe', 'pipe'] });
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('git-create-branch', async (_, repoPath, branch) => {
  try {
    execSync(`git checkout -b ${branch}`, { cwd: repoPath, stdio: ['pipe', 'pipe', 'pipe'] });
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('git-diff', async (_, repoPath, filePath) => {
  try {
    const diff = execSync(`git diff ${filePath || ''}`, { cwd: repoPath, stdio: ['pipe', 'pipe', 'pipe'] }).toString();
    return { diff };
  } catch (err) {
    return { diff: '', error: err.message };
  }
});

ipcMain.handle('git-pull', async (_, repoPath) => {
  try {
    execSync('git pull', { cwd: repoPath, stdio: ['pipe', 'pipe', 'pipe'] });
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('git-push', async (_, repoPath) => {
  try {
    execSync('git push', { cwd: repoPath, stdio: ['pipe', 'pipe', 'pipe'] });
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ─── Task Runner ───────────────────────────────────────────────────────────────
ipcMain.handle('run-task', async (_, taskName, taskCommand, cwd) => {
  try {
    const proc = spawn(taskCommand, [], { 
      cwd: cwd || currentRoot,
      shell: true 
    });
    
    let stdout = '';
    let stderr = '';
    
    proc.stdout.on('data', d => stdout += d.toString());
    proc.stderr.on('data', d => stderr += d.toString());
    
    return new Promise((resolve) => {
      proc.on('exit', code => {
        resolve({ success: code === 0, stdout, stderr, code });
      });
    });
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('load-tasks', async (_, projectPath) => {
  const tasks = [];
  
  // Check for package.json
  const packageJsonPath = path.join(projectPath, 'package.json');
  if (fs.existsSync(packageJsonPath)) {
    try {
      const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
      if (packageJson.scripts) {
        for (const [name, command] of Object.entries(packageJson.scripts)) {
          tasks.push({ name, command, source: 'package.json' });
        }
      }
    } catch (e) {
      console.error('Failed to parse package.json:', e);
    }
  }
  
  // Check for tasks.json
  const tasksJsonPath = path.join(projectPath, 'tasks.json');
  if (fs.existsSync(tasksJsonPath)) {
    try {
      const tasksJson = JSON.parse(fs.readFileSync(tasksJsonPath, 'utf-8'));
      if (tasksJson.tasks) {
        for (const task of tasksJson.tasks) {
          tasks.push({ name: task.name, command: task.command, source: 'tasks.json' });
        }
      }
    } catch (e) {
      console.error('Failed to parse tasks.json:', e);
    }
  }
  
  return tasks;
});

// ─── Test Runner ───────────────────────────────────────────────────────────────
ipcMain.handle('run-tests', async (_, testFile, cwd) => {
  try {
    const proc = spawn('sade', ['test', testFile], { 
      cwd: cwd || currentRoot,
      shell: true 
    });
    
    let stdout = '';
    let stderr = '';
    
    proc.stdout.on('data', d => stdout += d.toString());
    proc.stderr.on('data', d => stderr += d.toString());
    
    return new Promise((resolve) => {
      proc.on('exit', code => {
        resolve({ success: code === 0, stdout, stderr, code });
      });
    });
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('discover-tests', async (_, projectPath) => {
  const tests = [];
  
  try {
    const entries = fs.readdirSync(projectPath, { withFileTypes: true });
    
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.sade')) {
        const filePath = path.join(projectPath, entry.name);
        const content = fs.readFileSync(filePath, 'utf-8');
        
        // Simple test detection - look for test functions
        const testRegex = /fn\s+test_(\w+)/g;
        let match;
        while ((match = testRegex.exec(content)) !== null) {
          tests.push({
            file: entry.name,
            name: match[1],
            fullPath: filePath
          });
        }
      }
    }
  } catch (e) {
    console.error('Failed to discover tests:', e);
  }
  
  return tests;
});

// ─── Performance Profiling ───────────────────────────────────────────────────
ipcMain.handle('profile-run', async (_, filePath, cwd) => {
  try {
    const startTime = Date.now();
    const proc = spawn('sade', ['run', filePath], { 
      cwd: cwd || currentRoot,
      shell: true 
    });
    
    let stdout = '';
    let stderr = '';
    let peakMemory = 0;
    
    // Simple memory tracking
    const memoryInterval = setInterval(() => {
      if (proc.pid) {
        try {
          // This is a simplified approach - real memory profiling would need more sophisticated tools
          const memoryUsage = process.memoryUsage();
          peakMemory = Math.max(peakMemory, memoryUsage.heapUsed / 1024 / 1024);
        } catch (e) {}
      }
    }, 100);
    
    proc.stdout.on('data', d => stdout += d.toString());
    proc.stderr.on('data', d => stderr += d.toString());
    
    return new Promise((resolve) => {
      proc.on('exit', code => {
        clearInterval(memoryInterval);
        const endTime = Date.now();
        const duration = endTime - startTime;
        
        resolve({ 
          success: code === 0, 
          stdout, 
          stderr, 
          code,
          duration,
          peakMemory: peakMemory.toFixed(2)
        });
      });
    });
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ─── LSP ───────────────────────────────────────────────────────────────────────
ipcMain.handle('spawn-lsp', async (_, exe, args = []) => {
  if (lspProcess) { lspProcess.kill(); lspProcess = null; }

  if (!fs.existsSync(exe)) {
    return { success: false, error: 'LSP executable not found' };
  }

  try {
    lspProcess = spawn(exe, args, {
      cwd: currentRoot,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe']
    });

    lspProcess.stdout.on('data', data => {
      if (mainWindow && mainWindow.webContents) {
        mainWindow.webContents.send('lsp-stdout', data.toString());
      }
    });

    lspProcess.stderr.on('data', data => {
      if (mainWindow && mainWindow.webContents) {
        mainWindow.webContents.send('lsp-stderr', data.toString());
      }
    });

    lspProcess.on('exit', (code) => {
      if (mainWindow && mainWindow.webContents) {
        mainWindow.webContents.send('lsp-exit', code);
      }
      lspProcess = null;
    });

    lspProcess.on('error', err => {
      if (mainWindow && mainWindow.webContents) {
        mainWindow.webContents.send('lsp-error', err.message);
      }
      lspProcess = null;
    });

    return { success: true, pid: lspProcess.pid };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.on('kill-lsp', () => {
  if (lspProcess) {
    lspProcess.kill();
    lspProcess = null;
  }
});

ipcMain.on('lsp-stdin', (_, data) => {
  if (lspProcess && lspProcess.stdin) {
    lspProcess.stdin.write(data);
  }
});

// ─── GDB MI (Machine Interface) ───────────────────────────────────────────────────
function parseGDBMIOutput(output) {
  const results = [];
  const lines = output.split('\n');
  
  for (const line of lines) {
    line = line.trim();
    if (!line) continue;
    
    // MI output format: [token] ^class result
    // Example: ^done,bkpt={number="1",type="breakpoint",disp="keep",enabled="y",addr="0x0000000000401136",func="main",file="main.c",fullname="/path/main.c",line="10"}
    
    const resultMatch = line.match(/^\^(\w+)(?:,(.*))?$/);
    if (resultMatch) {
      const [, className, resultStr] = resultMatch;
      const result = resultStr ? parseMIResult(resultStr) : {};
      results.push({ type: 'result', class: className, result });
    }
    
    const asyncMatch = line.match(/^(\*|\+|\=)(\w+)(?:,(.*))?$/);
    if (asyncMatch) {
      const [, type, className, resultStr] = asyncMatch;
      const result = resultStr ? parseMIResult(resultStr) : {};
      results.push({ type: 'async', asyncType: type, class: className, result });
    }
  }
  
  return results;
}

function parseMIResult(resultStr) {
  const result = {};
  const parts = resultStr.split(',');
  let currentKey = null;
  let currentValue = '';
  let inString = false;
  let inArray = false;
  let depth = 0;
  
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i].trim();
    
    // Handle key=value pairs
    const keyValueMatch = part.match(/^(\w+)=(.*)$/);
    if (keyValueMatch && depth === 0) {
      if (currentKey) {
        result[currentKey] = parseMIValue(currentValue);
      }
      const [, key, value] = keyValueMatch;
      currentKey = key;
      currentValue = value;
      
      // Check if value starts an array or object
      if (value === '[') {
        inArray = true;
        depth = 1;
        currentValue = '[';
      } else if (value === '{') {
        depth = 1;
        currentValue = '{';
      }
    } else {
      // Continuation of value
      if (currentKey) {
        currentValue += ',' + part;
        if (part.includes('[')) depth++;
        if (part.includes(']')) depth--;
        if (part.includes('{')) depth++;
        if (part.includes('}')) depth--;
      }
    }
  }
  
  if (currentKey) {
    result[currentKey] = parseMIValue(currentValue);
  }
  
  return result;
}

function parseMIValue(value) {
  value = value.trim();
  
  // String: "value"
  if (value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1);
  }
  
  // Array: [{...},{...}]
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1);
    if (!inner) return [];
    const items = [];
    let depth = 0;
    let current = '';
    
    for (const char of inner) {
      if (char === '{') depth++;
      if (char === '}') depth--;
      if (char === '[') depth++;
      if (char === ']') depth--;
      
      current += char;
      
      if (depth === 0 && char === '}') {
        items.push(parseMIValue(current));
        current = '';
      }
    }
    
    if (current.trim()) {
      items.push(parseMIValue(current));
    }
    
    return items;
  }
  
  // Object: {...}
  if (value.startsWith('{') && value.endsWith('}')) {
    return parseMIResult(value.slice(1, -1));
  }
  
  // Number
  if (!isNaN(value)) {
    return Number(value);
  }
  
  // Boolean or string
  if (value === 'true') return true;
  if (value === 'false') return false;
  return value;
}

async function sendGDBCommand(command) {
  if (!gdbProcess || !gdbProcess.stdin) {
    throw new Error('GDB process not running');
  }
  
  const id = ++gdbCommandId;
  const fullCommand = `${id}${command}`;
  
  return new Promise((resolve, reject) => {
    gdbPendingCommands.set(id, { resolve, reject, command });
    gdbProcess.stdin.write(fullCommand + '\n');
    
    // Timeout after 5 seconds
    setTimeout(() => {
      if (gdbPendingCommands.has(id)) {
        gdbPendingCommands.delete(id);
        reject(new Error(`GDB command timeout: ${command}`));
      }
    }, 5000);
  });
}

function handleGDBOutput(data) {
  gdbBuffer += data.toString();
  
  // Process complete MI records (ending with newline)
  const lines = gdbBuffer.split('\n');
  gdbBuffer = lines.pop() || '';
  
  for (const line of lines) {
    line = line.trim();
    if (!line) continue;
    
    // Check for command completion: ^done, ^error, ^running, ^connected, ^exit
    const resultMatch = line.match(/^(\d+)\^(\w+)(?:,(.*))?$/);
    if (resultMatch) {
      const [, id, className, resultStr] = resultMatch;
      const pending = gdbPendingCommands.get(parseInt(id));
      
      if (pending) {
        gdbPendingCommands.delete(parseInt(id));
        
        if (className === 'error') {
          pending.reject(new Error(resultStr || 'GDB error'));
        } else {
          const result = resultStr ? parseMIResult(resultStr) : {};
          pending.resolve({ class: className, result });
        }
      }
      
      // Notify renderer
      if (mainWindow) {
        mainWindow.webContents.send('gdb-result', {
          id: parseInt(id),
          class: className,
          result: resultStr ? parseMIResult(resultStr) : {}
        });
      }
    }
    
    // Async output: *stopped, =thread-created, =library-loaded
    const asyncMatch = line.match(/^\*|=(\w+)(?:,(.*))?$/);
    if (asyncMatch) {
      const [, className, resultStr] = asyncMatch;
      
      if (mainWindow) {
        mainWindow.webContents.send('gdb-async', {
          class: className,
          result: resultStr ? parseMIResult(resultStr) : {}
        });
      }
    }
    
    // Console output: ~"message"
    const consoleMatch = line.match(/^~"(.*)"$/);
    if (consoleMatch) {
      if (mainWindow) {
        mainWindow.webContents.send('gdb-console', consoleMatch[1]);
      }
    }
  }
}

ipcMain.handle('debug-start', async (_, exePath) => {
  try {
    // Check if GDB exists
    const gdbPath = process.platform === 'win32' ? 'gdb.exe' : 'gdb';
    
    // Kill existing GDB process
    if (gdbProcess) {
      gdbProcess.kill();
      gdbProcess = null;
    }
    
    // Spawn GDB with MI interface
    gdbProcess = spawn(gdbPath, ['--interpreter=mi2'], {
      cwd: path.dirname(exePath),
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    
    gdbProcess.stdout.on('data', handleGDBOutput);
    gdbProcess.stderr.on('data', handleGDBOutput);
    
    gdbProcess.on('exit', (code) => {
      gdbProcess = null;
      if (mainWindow) {
        mainWindow.webContents.send('gdb-exit', code);
      }
    });
    
    gdbProcess.on('error', (err) => {
      gdbProcess = null;
      if (mainWindow) {
        mainWindow.webContents.send('gdb-error', err.message);
      }
    });
    
    // Initialize GDB
    await sendGDBCommand('-gdb-set mi-async on');
    await sendGDBCommand(`-file-exec-and-symbols "${exePath}"`);
    
    return { success: true, pid: gdbProcess.pid };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('debug-breakpoint', async (_, filePath, line) => {
  try {
    const result = await sendGDBCommand(`-break-insert "${filePath}:${line}"`);
    return { success: true, result };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('debug-breakpoint-delete', async (_, breakpointId) => {
  try {
    const result = await sendGDBCommand(`-break-delete ${breakpointId}`);
    return { success: true, result };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('debug-continue', async () => {
  try {
    const result = await sendGDBCommand('-exec-continue');
    return { success: true, result };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('debug-step', async () => {
  try {
    const result = await sendGDBCommand('-exec-next');
    return { success: true, result };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('debug-step-in', async () => {
  try {
    const result = await sendGDBCommand('-exec-step');
    return { success: true, result };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('debug-step-out', async () => {
  try {
    const result = await sendGDBCommand('-exec-finish');
    return { success: true, result };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('debug-variables', async () => {
  try {
    const result = await sendGDBCommand('-stack-list-variables --all-values');
    return { success: true, result };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('debug-evaluate', async (_, expression) => {
  try {
    const result = await sendGDBCommand(`-data-evaluate-expression "${expression}"`);
    return { success: true, result };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.on('debug-stop', () => {
  if (gdbProcess) {
    gdbProcess.kill();
    gdbProcess = null;
  }
});

// ─── Auto-Update ─────────────────────────────────────────────────────────────
// Configure auto-updater
autoUpdater.setFeedURL({
  provider: 'github',
  owner: 'sade-team',
  repo: 'project_origin'
});

// Auto-update events
autoUpdater.on('checking-for-update', () => {
  if (mainWindow) mainWindow.webContents.send('update-status', 'checking');
});

autoUpdater.on('update-available', (info) => {
  if (mainWindow) mainWindow.webContents.send('update-available', info);
});

autoUpdater.on('update-not-available', (info) => {
  if (mainWindow) mainWindow.webContents.send('update-not-available', info);
});

autoUpdater.on('error', (err) => {
  console.error('Auto-update error:', err);
  if (mainWindow) mainWindow.webContents.send('update-error', err.message);
});

autoUpdater.on('download-progress', (progressObj) => {
  if (mainWindow) mainWindow.webContents.send('update-progress', progressObj);
});

autoUpdater.on('update-downloaded', (info) => {
  if (mainWindow) mainWindow.webContents.send('update-downloaded', info);
});

// IPC handlers for auto-update
ipcMain.on('check-for-updates', () => {
  autoUpdater.checkForUpdates();
});

ipcMain.on('download-update', () => {
  autoUpdater.downloadUpdate();
});

ipcMain.on('install-update', () => {
  autoUpdater.quitAndInstall();
});

// ─── Misc ─────────────────────────────────────────────────────────────────────
ipcMain.handle('get-info', () => ({
  sadeRoot: currentRoot,
  sadeExe:  SADE_EXE,
  hasSade:  fs.existsSync(SADE_EXE),
  version:  app.getVersion(),
  platform: process.platform
}));

ipcMain.on('open-external', (_, url) => shell.openExternal(url));
ipcMain.on('show-item-in-folder', (_, filePath) => shell.showItemInFolder(filePath));

// ─── Lifecycle ────────────────────────────────────────────────────────────────
app.whenReady().then(() => {
  createWindow();
  
  // Check for updates on startup (only in production)
  if (!process.argv.includes('--dev')) {
    setTimeout(() => {
      autoUpdater.checkForUpdates();
    }, 5000); // Check after 5 seconds
  }
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
