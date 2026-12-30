/** The floating banner: progress ('busy'), notes ('note') and problems ('error'). */
export function setStatus(text, kind = 'busy') {
  const box = document.querySelector('#status');
  box.hidden = !text;
  box.className = kind;
  document.querySelector('#status-text').textContent = text || '';
}
