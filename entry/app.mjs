const games = document.querySelector('#games');
const reports = document.querySelector('#reports');
const status = document.querySelector('#status');
const groups = new Map();
function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function update(report) {
  const { title, state, rows } = report;
  let group = groups.get(title);
  if (!group) {
    group = document.createElement('details');
    group.append(document.createElement('summary'));
    groups.set(title, group);
    reports.append(group);
  }
  const summary = group.firstChild;
  if (summary.dataset.state === state) return;
  summary.dataset.state = state;
  summary.replaceChildren(title, element('span', state));
  if (!rows) return;
  for (const row of rows) {
    const article = document.createElement('article');
    article.append(element('h3', row.title), element('p', row.outcome), element('p', `Rejected · ${row.refusal}`), element('p', `Limits · ${row.limitation}`));
    group.append(article);
  }
}

async function refresh() {
  try {
    const response = await fetch('/session', { headers: { 'X-Bagle-View': 'workspace' } });
    if (!response.ok) throw new Error('Workspace unavailable');
    const session = await response.json();
    if (!games.childElementCount) {
      for (const { title, url, description } of session.links) {
        const link = document.createElement('a');
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.append(element('h3', `${title} ↗`), element('p', description));
        games.append(link);
      }
    }
    for (const report of session.reports) update(report);
    const checked = session.reports.filter(report => report.rows).length;
    if (session.finished) {
      status.textContent = `${checked} of ${session.reports.length} groups checked. ` +
        (checked === session.reports.length ? 'Expand any group to inspect it.' : 'See the terminal and entry/README.md for prerequisites.');
    } else {
      status.textContent = `Checking local fixtures… ${checked} groups complete.`;
      setTimeout(refresh, 750);
    }
  } catch {
    status.textContent = 'Workspace disconnected. Restart the local command and use the new address.';
  }
}
await refresh();
