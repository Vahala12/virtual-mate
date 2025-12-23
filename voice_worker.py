import edge_tts
import asyncio
import pygame
import re
import os
import sys
import json

# Tối ưu: Bọc khởi tạo trong try-catch để tránh crash ngay khi mở app
try:
    pygame.mixer.init()
except Exception as e:
    print(f"Lỗi khởi tạo âm thanh: {e}", file=sys.stderr)

# Cấu hình giọng nói chuẩn Anime (Giữ nguyên của sếp)
VOICE = "vi-VN-HoaiMyNeural"
PITCH = "+25Hz"
RATE = "+15%"

async def download_worker(text_queue, audio_queue):
    """Não: Tải âm thanh liên tục và đẩy vào hàng chờ"""
    while True:
        sentence = await text_queue.get()
        if sentence is None: break
        
        # Tối ưu: Dùng hash ngắn gọn và bẫy lỗi mạng
        file_path = f"tmp_{abs(hash(sentence))}.mp3"
        try:
            communicate = edge_tts.Communicate(sentence, VOICE, pitch=PITCH, rate=RATE)
            await communicate.save(file_path)
            await audio_queue.put(file_path)
        except Exception as e:
            print(f"Lỗi tải giọng nói: {e}", file=sys.stderr)
        finally:
            text_queue.task_done()

async def playback_worker(audio_queue):
    """Miệng: Thấy có file là phát ngay lập tức"""
    while True:
        file_path = await audio_queue.get()
        if file_path is None: break
        
        try:
            if os.path.exists(file_path):
                pygame.mixer.music.load(file_path)
                pygame.mixer.music.play()
                while pygame.mixer.music.get_busy():
                    await asyncio.sleep(0.01)
                
                pygame.mixer.music.unload() # Giải phóng file ngay để xóa không bị lỗi EBUSY
                os.remove(file_path)
        except Exception as e:
            print(f"Lỗi phát âm thanh: {e}", file=sys.stderr)
        finally:
            audio_queue.task_done()

async def speak_seamless(full_text):
    text_queue = asyncio.Queue()
    audio_queue = asyncio.Queue()

    # Tách câu tinh tế
    sentences = re.split(r'(?<=[.!?]) +', full_text)
    for s in sentences:
        if s.strip(): await text_queue.put(s)
    
    await text_queue.put(None)

    # Chạy song song Não và Miệng
    producer = asyncio.create_task(download_worker(text_queue, audio_queue))
    consumer = asyncio.create_task(playback_worker(audio_queue))

    await producer
    await audio_queue.put(None) 
    await consumer

if __name__ == "__main__":
    if len(sys.argv) > 1:
        try:
            asyncio.run(speak_seamless(" ".join(sys.argv[1:])))
            # Trả về tín hiệu thành công cho Node.js
            print(json.dumps({"status": "done"}))
        except Exception as e:
            print(json.dumps({"status": "error", "message": str(e)}), file=sys.stderr)
            sys.exit(1)