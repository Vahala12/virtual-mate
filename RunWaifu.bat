@echo off
echo Đang khởi động Waifu AI của Anh... ❤️
start "" cmd /c "node waifu-server.cjs"
timeout /t 3 >nul
start "" "src-tauri\target\release\vanilla.exe"