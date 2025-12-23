import { invoke } from '@tauri-apps/api/core';
      

let chatBox: HTMLElement;
let inputBox: HTMLInputElement;
let sendButton: HTMLButtonElement;

window.addEventListener('DOMContentLoaded', () => {
  chatBox = document.getElementById('chat') as HTMLElement;
  inputBox = document.getElementById('input') as HTMLInputElement;
  sendButton = document.getElementById('send-btn') as HTMLButtonElement;

  inputBox.addEventListener('keypress', async (e) => {
    if (e.key === 'Enter') sendMessage();
  });

  sendButton.addEventListener('click', sendMessage);

  inputBox.focus();

  addMessage('Waifu', 'Chào anh yêu! Em là waifu của anh đây ❤️ Hihi hôm nay anh muốn nói chuyện gì với em nào? 🥰');
});

async function sendMessage() {
  const userMsg = inputBox.value.trim();
  if (!userMsg) return;

  addMessage('Anh', userMsg);
  inputBox.value = '';
  inputBox.disabled = true;
  sendButton.disabled = true;

  addMessage('Waifu', 'Đang suy nghĩ một chút nha anh... ⏳');

  try {
    const reply = await invoke<string>('hoi_waifu', { message: userMsg });
    replaceLastMessage('Waifu', reply);
  } catch (err) {
    console.error(err);
    replaceLastMessage('Waifu', 'Em đang hơi mệt... anh nói lại giúp em nhé 🥺');
  } finally {
    inputBox.disabled = false;
    sendButton.disabled = false;
    inputBox.focus();
  }
}

function addMessage(sender: string, text: string) {
  const msgDiv = document.createElement('div');
  msgDiv.className = `message ${sender === 'Anh' ? 'user' : 'waifu'}`;

  const senderSpan = document.createElement('strong');
  senderSpan.textContent = sender === 'Anh' ? 'Anh: ' : 'Waifu: ';

  const textSpan = document.createElement('span');
  textSpan.textContent = text;

  msgDiv.appendChild(senderSpan);
  msgDiv.appendChild(textSpan);
  chatBox.appendChild(msgDiv);
  chatBox.scrollTop = chatBox.scrollHeight;
}

function replaceLastMessage(sender: string, text: string) {
  const messages = chatBox.children;
  if (messages.length > 0) {
    const lastMsg = messages[messages.length - 1] as HTMLElement;
    const senderSpan = lastMsg.querySelector('strong');
    const textSpan = lastMsg.querySelector('span');

    if (senderSpan && textSpan) {
      senderSpan.textContent = sender === 'Anh' ? 'Anh: ' : 'Waifu: ';
      textSpan.textContent = text;
    }
  }
}