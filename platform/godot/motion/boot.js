const join = document.querySelector('#join');
const field = document.querySelector('#invite');
const statusLine = document.querySelector('[role=status]');
const canvas = document.querySelector('#canvas');
window.bagleReport = text => {
  const row = JSON.parse(text);
  document.querySelector('#trace').append(`${text}\n`);
  if (row.phase === 'view') statusLine.textContent = row.done ? `Finished at ${row.x}` : `Position ${row.x}`;
  if (row.phase === 'error') statusLine.textContent = 'Participant stopped.';
};
join.onclick = async () => {
  const invitation = field.value;
  field.value = '';
  try {
    if (JSON.parse(invitation).url !== `wss://${location.host}/browser/room`) throw new Error();
  } catch {
    statusLine.textContent = 'Enter the invitation for this room.';
    return;
  }
  join.disabled = field.disabled = true;
  statusLine.textContent = 'Starting Web player…';
  canvas.hidden = false;
  canvas.focus();
  window.bagleInvite = invitation;
  try {
    await new Engine({ executable: 'index', canvas, canvasResizePolicy: 0, focusCanvas: true }).startGame();
  } catch {
    delete window.bagleInvite;
    statusLine.textContent = 'Web player unavailable.';
  }
};
