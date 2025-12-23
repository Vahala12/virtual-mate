const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
    invoke: (channel, data) => ipcRenderer.invoke(channel, data),
    setIgnoreMouseEvents: (yes) => ipcRenderer.send('set-ignore-mouse-events', yes),
    changeMode: (mode) => ipcRenderer.send('change-window-mode', mode),
    captureScreen: () => ipcRenderer.invoke('capture-screen'),
    
    // Hàm gọi chọn ảnh cho Gallery
    selectImage: () => ipcRenderer.invoke('chon-anh'),

    // --- [MỚI] Hàm lắng nghe thông số CPU/RAM từ máy tính ---
    onStatsUpdate: (callback) => {
        // Xóa các listener cũ để tránh bị lặp lệnh (Memory leak)
        ipcRenderer.removeAllListeners('sys-stats');
        // Lắng nghe tín hiệu từ kênh 'sys-stats' và gửi data về hàm callback
        ipcRenderer.on('sys-stats', (event, data) => callback(data));
    }
});