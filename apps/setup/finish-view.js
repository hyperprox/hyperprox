'use strict'
// How the last page starts: what is going on, never a tick for something that is not finished or did not work.
// It runs in the page (setup.js puts its text there), so it uses nothing from outside itself.
// late: it takes longer than it should. gone: the setup service stopped answering (it switches itself off when it is done,
// which a phone that slept meanwhile never hears). go: the owner account can be made now.
function finishView(f, late, gone){
  const status = f ? f.status : null, rows = (f && f.checklist) || []
  const name = r => (r.label || r.id || '') + (r.node ? ' on ' + r.node : '')
  const warn = m => '<div class="success-icon" style="color:var(--amber)">' + m + '</div>'
  if (status === 'done' || status === 'done-with-problems' || status === 'failed') {
    const bad = rows.filter(r => r.status === 'failed').map(name)
    // "skipped" is what you said no to. Everything else that is not done is open.
    const open = rows.filter(r => !['done', 'already', 'ok', 'skipped', 'failed'].includes(r.status)).map(name)
    if (status === 'done' && rows.length && !bad.length && !open.length) return { mark: '<div class="success-icon">✓</div>', title: 'Cluster connected', note: '', go: true }
    const said = [bad.length ? 'Did not work: ' + bad.join(', ') + '.' : '', open.length ? 'Still open: ' + open.join(', ') + '.' : ''].filter(Boolean).join(' ')
    return { mark: warn('!'), title: bad.length || status !== 'done' ? 'Connected, but not everything worked' : 'Connected, with something still open', note: (said || 'Nothing is known to have worked.') + ' The lines below say why. You can go on; Settings, Setup checklist shows where each one stands, with a button to try again.', go: true }
  }
  if (gone) return { mark: warn('?'), title: 'The setup page has closed', note: 'It switches itself off when the setup is over, so this page did not hear how the last steps went. Go on to HyperProx; Settings, Setup checklist shows what is done and what is open.', go: true }
  if (!late) return { mark: '<div class="success-icon"><span class="spinner"></span></div>', title: 'Finishing the setup...', note: 'Each line appears when it is done.', go: false }
  if (!status) return { mark: warn('?'), title: 'No word from HyperProx', note: 'The setup does not say how far it is, so nothing here is known to have worked. You can go on, and look at Settings, Setup checklist after you sign in.', go: true }
  const last = rows[rows.length - 1]
  return { mark: '<div class="success-icon"><span class="spinner"></span></div>', title: 'Still working on it', note: 'This takes longer than usual.' + (last ? ' Last finished: ' + (last.label || last.id || '') + (last.node ? ' on ' + last.node : '') + '.' : ' Nothing is finished yet.') + ' It goes on by itself: you can wait here, or go on and look at Settings, Setup checklist later.', go: true }
}

module.exports = { finishView }
