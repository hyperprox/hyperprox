'use strict'
// How the last page starts: what is going on, never a tick for something that is not finished or did not work.
// It runs in the page (setup.js puts its text there), so it uses nothing from outside itself.
// late: it takes longer than it should. go: the owner account can be made now.
function finishView(f, late){
  const status = f ? f.status : null
  if (status === 'done') return { mark: '<div class="success-icon">✓</div>', title: 'Cluster connected', note: '', go: true }
  if (status === 'done-with-problems' || status === 'failed') {
    const bad = (f.checklist || []).filter(r => r.status === 'failed').map(r => (r.label || r.id || '') + (r.node ? ' on ' + r.node : ''))
    return { mark: '<div class="success-icon" style="color:var(--amber)">!</div>', title: 'Connected, but not everything worked', note: 'Did not work: ' + (bad.join(', ') || 'see below') + '. You can go on; Settings, Setup checklist has each of these with a button to try again.', go: true }
  }
  if (!late) return { mark: '<div class="success-icon"><span class="spinner"></span></div>', title: 'Finishing the setup...', note: 'Each line appears when it is done.', go: false }
  if (!status) return { mark: '<div class="success-icon" style="color:var(--amber)">?</div>', title: 'No word from HyperProx', note: 'The setup does not say how far it is, so nothing here is known to have worked. You can go on, and look at Settings, Setup checklist after you sign in.', go: true }
  const last = (f.checklist || [])[f.checklist.length - 1]
  return { mark: '<div class="success-icon"><span class="spinner"></span></div>', title: 'Still working on it', note: 'This takes longer than usual.' + (last ? ' Last finished: ' + (last.label || last.id || '') + (last.node ? ' on ' + last.node : '') + '.' : ' Nothing is finished yet.') + ' It goes on by itself: you can wait here, or go on and look at Settings, Setup checklist later.', go: true }
}

module.exports = { finishView }
