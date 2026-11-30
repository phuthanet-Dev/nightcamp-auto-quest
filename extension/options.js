const input = document.getElementById('url'), msg = document.getElementById('msg');
chrome.storage.sync.get('aqUrl').then(({ aqUrl }) => { input.value = aqUrl || ''; });
document.getElementById('save').addEventListener('click', async () => {
  const v = input.value.trim();
  if (v && !/^https:\/\/(raw|gist)\.githubusercontent\.com\//.test(v)) { msg.style.color = '#B3261E'; msg.textContent = 'ต้องเป็นลิงก์ raw.githubusercontent.com หรือ gist.githubusercontent.com'; return; }
  await chrome.storage.sync.set({ aqUrl: v });
  msg.style.color = '#2F7D3A'; msg.textContent = 'บันทึกแล้ว · รีโหลดหน้าเกมเพื่อใช้';
});
