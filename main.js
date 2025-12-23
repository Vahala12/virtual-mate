const { app, BrowserWindow, screen, ipcMain, desktopCapturer, dialog, Notification } = require('electron'); // Thêm Notification
const path = require('path');
const fs = require('fs');
const os = require('os');
const { fork } = require('child_process');
const si = require('systeminformation');

// Thiết lập ID ứng dụng để thông báo Windows hiện đúng icon
app.setAppUserModelId("com.akanami.waifuai");

let mainWindow;
let serverProcess;

function createWindow() {
    const { width, height } = screen.getPrimaryDisplay().workAreaSize;

    mainWindow = new BrowserWindow({
        width: 1100,
        height: 800,
        icon: path.join(__dirname, 'src/assets/virtual-mate.ico'),
        transparent: true,
        frame: false,
        alwaysOnTop: true,
        resizable: true,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
        }
    });

    mainWindow.loadFile('index.html');
    mainWindow.center();

    // Hệ thống gửi thông số CPU/RAM thật xuống Renderer
    setInterval(async () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            try {
                const cpu = await si.currentLoad();
                const mem = await si.mem();
                const stats = {
                    cpu: cpu.currentLoad.toFixed(1), 
                    ram: (mem.active / (1024 * 1024 * 1024)).toFixed(1) 
                };
                mainWindow.webContents.send('sys-stats', stats);
            } catch (err) {
                console.error("Lỗi lấy thông số hệ thống:", err);
            }
        }
    }, 2000);
}

// --- KHỞI ĐỘNG APP KÈM SERVER ---
app.whenReady().then(() => {
    const serverPath = path.join(app.getAppPath(), 'waifu-server.cjs');
    console.log("🚀 Đang khởi động Server tại:", serverPath);

    // Chỉnh stdio để 'pipe' dữ liệu từ Server về Main Process
    serverProcess = fork(serverPath, [], {
        cwd: app.getAppPath(),
        stdio: ['inherit', 'pipe', 'inherit', 'ipc'], 
        env: process.env
    });

    // Lắng nghe tín hiệu thông báo từ Server
    serverProcess.stdout.on('data', (data) => {
    const rawMsg = data.toString();
    // Tách dữ liệu theo dòng để không bị dính các log khác
    const lines = rawMsg.split('\n');
    
    lines.forEach(line => {
        if (line.includes('[TRIGGER_NOTIFICATION]')) {
            const parts = line.trim().split('|');
            if (parts.length >= 4) {
                new Notification({
                    title: parts[1],
                    body: `${parts[2]} ơi, đến giờ "${parts[3]}" rồi ạ! ✨`,
                    icon: path.join(__dirname, 'src/assets/virtual-mate.ico'),
                    silent: false
                }).show();
            }
        }
    });
});
    createWindow();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

app.on('before-quit', () => {
    if (serverProcess) serverProcess.kill();
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});

// ============================================================
// CÁC CHỨC NĂNG XỬ LÝ (IPC) - GIỮ NGUYÊN VÀ TỐI ƯU
// ============================================================

ipcMain.on('set-ignore-mouse-events', (event, ignore, options) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) win.setIgnoreMouseEvents(ignore, { forward: true });
});

ipcMain.on('change-window-mode', (event, mode) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    const { width: screenW, height: screenH } = screen.getPrimaryDisplay().workAreaSize;
    if (mode === 'mini') {
        win.setBounds({ width: 200, height: 200, x: screenW - 220, y: screenH - 220 });
        win.setAlwaysOnTop(true, 'screen-saver');
    } else {
        win.setSize(1100, 800);
        win.center();
        win.setAlwaysOnTop(true);
    }
});

ipcMain.handle('capture-screen', async () => {
    try {
        const sources = await desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: { width: 1920, height: 1080 }
        });
        return sources[0].thumbnail.toDataURL();
    } catch (e) {
        return null;
    }
});

ipcMain.handle('chon-anh', async () => {
    try {
        const result = await dialog.showOpenDialog({
            properties: ['openFile'],
            filters: [{ name: 'Images', extensions: ['jpg', 'png', 'jpeg', 'gif'] }]
        });
        if (result.canceled) return null;
        const imageBuffer = fs.readFileSync(result.filePaths[0]);
        return `data:image/png;base64,${imageBuffer.toString('base64')}`;
    } catch (err) {
        return null;
    }
});

ipcMain.handle('hoi_waifu', async (event, args) => {
    const { message, image, stats } = args; // Nhận thêm stats từ Renderer
    try {
        const response = await fetch('http://localhost:3001/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message, image, stats }) // Gửi stats lên Server
        });
        const data = await response.json();
        return data.reply;
    } catch (error) {
        return "Server chưa chạy kịp hoặc bị lỗi rồi sếp ơi! 😭";
    }
});

ipcMain.handle('lay_trang_thai', async () => {
    try {
        const response = await fetch('http://localhost:3001/mood');
        return await response.json();
    } catch (error) {
        return null;
    }
});