// Built-in editor: edit people & links, upload photos/voice notes, save to Firebase.
import { store, person, union, parentsOf, unionsOf, spouseIn, kidsOf, displayName, isLiving, newId, changed, setTree, search, contextLine, allPeople, isNamed, childrenOf, parentIds, cacheTree, reindex, descendants } from './data.js';
import { t } from './i18n.js';
import { esc, icon, avatar, html, $, $$, toast, modal, confirmBox, attachSearch, download, nameOf, srcAttr, validDates } from './ui.js';
import { getMe, setMe, closePerson, openPerson } from './person.js';
import { searchRow } from './views.js';
import { renderChecks } from './check.js';
import { cropImage } from './crop.js';
import { describeAddition, openAddFamily } from './family.js';
import { recordNews } from './news.js';
import { hasBackend, fetchRemoteTree, saveTree, uploadMedia, resolveMedia, signIn, signOut, isSignedIn, checkSignIn, listSuggestions, deleteSuggestion } from './backend.js';

const CFG = window.FT_CONFIG || {};
const ED = { on: false, dirty: 0, baseRev: 0 };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const isEditing = () => ED.on;

// ---------- draft ----------
function saveDraft() {
  try {
    localStorage.setItem('ft.draft', JSON.stringify({ tree: store.tree, dirty: ED.dirty, baseRev: ED.baseRev }));
  } catch (e) { toast('Draft too large to keep in this browser — save soon.'); }
}
function clearDraft() { try { localStorage.removeItem('ft.draft'); } catch (e) {} }
function readDraft() { try { return JSON.parse(localStorage.getItem('ft.draft') || 'null'); } catch (e) { return null; } }

// ---------- mode ----------
export async function enterEditor(rerender) {
  ED.rerender = rerender;
  if (!hasBackend()) {
    modal({ title: t('menuEditor'), body: `<p>${esc(t('noBackend'))}</p>` });
    return;
  }
  if (!isSignedIn()) { openUnlock(() => enterEditor(rerender)); return; }
  try {
    await checkSignIn();
    // start from the freshest copy
    const remote = await fetchRemoteTree();
    if (remote && (remote.meta?.rev || 0) >= (store.tree.meta?.rev || 0)) { setTree(remote); cacheTree(); }
  } catch (e) {
    if (e.message === 'signed-out') { openUnlock(() => enterEditor(rerender)); return; }
    toast(t('genericError', { msg: e.message }), 5000); return;
  }
  ED.on = true;
  ED.baseRev = store.tree.meta?.rev || 0;
  ED.base = JSON.parse(JSON.stringify(store.tree)); // what "What's new" compares against
  try { localStorage.setItem('ft.editing', '1'); } catch (e) {}
  const draft = readDraft();
  // only an explicit "Discard" throws unsaved work away; closing the box keeps it
  if (draft?.dirty && await confirmBox(t('draftFound'), t('restore'), t('discard')) !== false) {
    setTree(draft.tree); ED.dirty = draft.dirty; ED.baseRev = draft.baseRev ?? ED.baseRev;
  } else if (draft) clearDraft();
  updateBar(); changed();
}

export function exitEditor() {
  if (ED.dirty && !confirm(t('edUnsaved', { n: ED.dirty }) + ' — ' + t('edDiscard') + '?')) return;
  try { localStorage.removeItem('ft.editing'); } catch (e) {}
  signOut();
  if (ED.dirty) { clearDraft(); location.reload(); return; }
  ED.on = false;
  updateBar(); changed();
}
// Hide the editor but stay signed in, so it can be switched back on from Settings.
export function hideEditor() {
  try { localStorage.removeItem('ft.editing'); } catch (e) {}
  ED.on = false;
  updateBar(); changed();
  toast(t('editorHidden'), 3500);
}

export const wantsEditor = () => { try { return localStorage.getItem('ft.editing') === '1' && isSignedIn(); } catch (e) { return false; } };

function commit() { ED.dirty++; saveDraft(); updateBar(); changed(); }

export function updateBar() {
  const bar = $('#edit-bar');
  bar.hidden = !ED.on;
  if (!ED.on) return;
  bar.innerHTML = `${icon('edit')}<strong>${t('edBar')}</strong>
    <span class="muted">${ED.dirty ? t('edUnsaved', { n: ED.dirty }) : t('edSaved')}</span><span class="spacer"></span>
    <button class="btn sm" data-e="new">${icon('plus')}${t('edNewPerson')}</button>
    <a class="btn sm" href="#/editor">${t('edTools')}</a>
    ${ED.dirty ? `<button class="btn sm" data-e="discard">${t('edDiscard')}</button><button class="btn sm primary" data-e="save">${icon('upload')}${t('edSaveGh')}</button>` : ''}
    <button class="btn sm ghost" data-e="hide" aria-label="${t('hideEditor')}" title="${t('hideEditor')}">${icon('close')}</button>`;
  bar.onclick = async e => {
    const a = e.target.closest('[data-e]')?.dataset.e;
    if (a === 'save') saveAll();
    if (a === 'discard' && await confirmBox(t('edDiscard') + '?', t('edDiscard'))) { clearDraft(); ED.dirty = 0; location.reload(); }
    if (a === 'hide') hideEditor();
    if (a === 'new') editPerson(createPerson({}), { fresh: true });
  };
}

// Remove data that must not be published. clean() changes the tree it is given; sanitized() works on a copy.
const sanitized = tree => clean(JSON.parse(JSON.stringify(tree)));
function clean(out) {
  for (const p of Object.values(out.people)) {
    if (!CFG.privacy?.keepLivingBirthYears && p.birth?.y && isLiving(p)) { delete p.birth.y; if (!p.birth.m && !p.birth.d) delete p.birth; }
    for (const k of Object.keys(p)) if (p[k] === '' || p[k] == null || (Array.isArray(p[k]) && !p[k].length)) delete p[k];
  }
  return out;
}

async function saveAll() {
  const btn = $('[data-e="save"]', $('#edit-bar'));
  if (btn) { btn.disabled = true; btn.textContent = t('edSaving'); }
  try {
    // 1. new photos and voice notes used in the tree (still data: URLs) → Firestore "media"
    for (const p of Object.values(store.P)) {
      for (const [o, k] of [[p, 'photo'], ...(p.media || []).map(m => [m, 'src'])]) {
        const v = o[k];
        if (!v?.startsWith('data:')) continue;
        const saved = await uploadMedia(v);
        if (o[k] === v) o[k] = saved; // unless it was changed again meanwhile
      }
    }
    // 2. the tree itself
    recordNews(ED.base, store.tree);
    const out = sanitized(store.tree), before = ED.dirty;
    let r = await saveTree(out, ED.baseRev);
    if (r.conflict) {
      if (!(await confirmBox(t('conflict'), t('save')))) throw new Error('cancelled');
      r = await saveTree(out, ED.baseRev, true);
    }
    // keep the same tree object: a form may be open on it, or more may have been changed while saving
    clean(store.tree);
    Object.assign(store.tree.meta || (store.tree.meta = {}), { rev: r.rev, updated: r.updated });
    ED.baseRev = r.rev; ED.dirty -= before;
    ED.base = out;
    if (ED.dirty) saveDraft(); else { clearDraft(); cacheTree(); }
    toast(t('edSavedOk'), 4000);
  } catch (e) {
    const out = e.message === 'signed-out' || e.message === 'not-allowed';
    if (e.message !== 'cancelled') toast(out ? t('signedOut') : t('genericError', { msg: e.message }), 6000);
    saveDraft();
    if (out) { signOut(); openUnlock(() => {}); }
  }
  updateBar(); changed();
}

// ---------- unlock ----------
export function openUnlock(after) {
  const body = html(`<form style="display:grid;gap:.8rem">
    <p class="small muted">${t('passHelp')}</p>
    <label class="field"><span>${t('passphrase')}</span><input type="password" name="pass" autocomplete="current-password" required></label>
    <label class="row small"><input type="checkbox" name="remember"> ${t('rememberDevice')}</label>
  </form>`);
  const m = modal({ title: t('menuEditor'), body, foot: `<button class="btn" data-close>${t('cancel')}</button><button class="btn primary" data-go>${icon('lock')}${t('unlock')}</button>` });
  const goBtn = $('[data-go]', m.el);
  const go = async () => {
    const d = new FormData(body);
    if (!d.get('pass')) return;
    goBtn.disabled = true;
    try {
      await signIn(d.get('pass'), !!d.get('remember'));
    } catch (e) {
      goBtn.disabled = false;
      toast(e.message === 'wrong-passphrase' ? t('wrongPass') : e.message === 'too-many' ? t('tooMany') : t('genericError', { msg: e.message }), 4000);
      body.pass.select();
      return;
    }
    try { localStorage.setItem('ft.editing', '1'); } catch (e) {}
    m.close(); after?.();
  };
  goBtn.onclick = go;
  body.onsubmit = e => { e.preventDefault(); go(); };
  setTimeout(() => body.pass.focus(), 50);
}

// ---------- mutations ----------
function createPerson(fields) {
  const id = newId('p');
  store.P[id] = { id, sex: 'U', ...fields };
  return id;
}
function createUnion(husband, wife) {
  const id = newId('u');
  const u = { id };
  if (husband) { u.husband = husband; u.hOrder = unionsOf(husband).length; }
  if (wife) { u.wife = wife; u.wOrder = unionsOf(wife).length; }
  store.U[id] = u;
  return id;
}
function roleFor(pid, u) {
  const sex = person(pid)?.sex;
  if (sex === 'F') return u.wife ? null : 'wife';
  if (sex === 'M') return u.husband ? null : 'husband';
  return !u.husband ? 'husband' : !u.wife ? 'wife' : null;
}
function setParent(childId, parentId) {
  const c = person(childId);
  let u = c.parents && union(c.parents);
  if (!u) { const uid = createUnion(); u = store.U[uid]; c.parents = uid; c.order = 0; }
  const role = roleFor(parentId, u);
  if (!role) { toast(t('edBothParents')); return false; }
  // the two parents are already a couple in the tree: move the children to that couple
  const other = role === 'husband' ? u.wife : u.husband;
  const couple = other && unionsOf(other).find(x => x !== u && spouseIn(x, other) === parentId);
  if (couple) {
    const kids = [...new Set([...kidsOf(u.id), childId])];
    for (const k of kids) { person(k).order = nextOrder(couple.id); person(k).parents = couple.id; reindex(); }
    if (!u.marriage && !u.place && !u.separated) delete store.U[u.id];
    return true;
  }
  u[role] = parentId; u[role === 'husband' ? 'hOrder' : 'wOrder'] = unionsOf(parentId).length;
  return true;
}
const nextOrder = uid => Math.max(-1, ...kidsOf(uid).map(k => person(k).order ?? 0)) + 1;
function marry(a, b) {
  const already = unionsOf(a).find(u => spouseIn(u, a) === b);
  if (already) return already.id;
  const pa = person(a), pb = person(b);
  const [h, w] = pa.sex === 'F' || pb.sex === 'M' ? [b, a] : [a, b];
  return createUnion(h, w);
}
async function chooseUnion(pid, forKids) {
  const us = unionsOf(pid);
  if (!us.length) return createUnion(person(pid).sex === 'F' ? null : pid, person(pid).sex === 'F' ? pid : null);
  if (us.length === 1) return us[0].id;
  return new Promise(res => {
    const body = `<div style="display:grid;gap:.5rem">${us.map(u => { const sp = spouseIn(u, pid); return `<button class="btn" data-u="${esc(u.id)}">${sp ? esc(t('withSpouse', { name: displayName(person(sp)) })) : esc(t('unknownPartner'))}</button>`; }).join('')}</div>`;
    const m = modal({ title: t('childWith'), body, onClose: () => res(null) });
    $$('[data-u]', m.el).forEach(b => b.onclick = () => { res(b.dataset.u); m.close(); });
  });
}
function deletePerson(pid) {
  for (const u of unionsOf(pid)) {
    if (u.husband === pid) { delete u.husband; delete u.hOrder; }
    if (u.wife === pid) { delete u.wife; delete u.wOrder; }
    if (!u.husband && !u.wife && !kidsOf(u.id).length) delete store.U[u.id];
  }
  const pu = person(pid).parents;
  delete store.P[pid];
  if (pu && store.U[pu] && !store.U[pu].husband && !store.U[pu].wife && !Object.values(store.P).some(p => p.parents === pu)) delete store.U[pu];
  if (getMe() === pid) setMe(null);
}
function removeMarriage(uid) {
  const u = union(uid);
  if (!kidsOf(uid).length) delete store.U[uid];
  else toast('This couple has children — edit the children’s parents instead.');
}

// ---------- images ----------
// Profile photos: square, cropped by the editor (see crop.js).
const cropPhoto = blob => cropImage(blob, { aspect: 1, round: true, size: 480 });
// The current photo as a Blob, wherever it is stored (data URL, uploaded "fs:" file or photos/…).
const photoBlob = async src => (await fetch(src.startsWith('fs:') ? await resolveMedia(src) : src)).blob();
const blobToDataUrl = b => new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(b); });

// ---------- person form ----------
const dateInputs = (prefix, d = {}) => `<div class="grid-3">
  <input type="number" name="${prefix}d" min="1" max="31" placeholder="${t('day')}" value="${esc(d?.d || '')}" aria-label="${t('day')}">
  <select name="${prefix}m" aria-label="${t('month')}"><option value="">${t('month')}</option>${MONTHS.map((m, i) => `<option value="${i + 1}" ${d?.m === i + 1 ? 'selected' : ''}>${m}</option>`).join('')}</select>
  <input type="number" name="${prefix}y" min="1000" max="2100" placeholder="${t('year')}" value="${esc(d?.y || '')}" aria-label="${t('year')}">
</div>`;
function readDate(fd, prefix) {
  const d = {};
  const y = +fd.get(prefix + 'y'), m = +fd.get(prefix + 'm'), day = +fd.get(prefix + 'd');
  if (y) d.y = y; if (m) d.m = m; if (day) d.d = day;
  return Object.keys(d).length ? d : null;
}

// fresh: a person just created for this form; cancelling removes them again.
export function editPerson(pid, { fresh = false } = {}) {
  const p = person(pid);
  if (!p) return;
  closePerson();
  const unions = unionsOf(pid);
  const media = (p.media || []).map(m => ({ ...m }));
  const place = p.parents ? Math.max(0, kidsOf(p.parents).indexOf(pid)) : 0; // among brothers and sisters
  let photo = p.photo || '';
  let recorder = null;
  let dirty = fresh;
  const hasMore = !!(p.nickname || p.meaning || p.oriki || p.bio || p.notes || p.residence || p.occupation);
  const sec = (key, title, open, inner) => `<details class="ed-sec" data-sec="${key}" ${open ? 'open' : ''}><summary>${title}</summary><div class="ed-sec-body">${inner}</div></details>`;

  const body = html(`<form class="ed-form">
    <div class="ed-top">
      <div data-photo>${avatar({ ...p, photo }, 'lg')}</div>
      <div class="ed-photo-btns">
        <label class="btn sm">${icon('photo')}${t(photo ? 'changePhoto' : 'addPhoto')}<input type="file" accept="image/*" data-photo-in hidden></label>
        ${photo ? `<button type="button" class="btn sm" data-photo-crop>${icon('crop')}${t('cropTitle')}</button><button type="button" class="btn sm ghost" data-photo-rm>${t('removePhoto')}</button>` : ''}
      </div>
    </div>
    <div class="grid-2">
      <label class="field"><span>${t('given')}</span><input type="text" name="given" value="${esc(p.given || '')}" autocomplete="off"></label>
      <label class="field"><span>${t('surname')}</span><input type="text" name="surname" value="${esc(p.surname || '')}" autocomplete="off"></label>
    </div>
    <div class="field"><span>${t('sex')}</span><div class="seg">${[['M', t('male')], ['F', t('female')], ['U', t('unknownSex')]].map(([v, l]) => `<label><input type="radio" name="sex" value="${v}" ${p.sex === v ? 'checked' : ''}>${l}</label>`).join('')}</div></div>
    <fieldset><legend>${t('birth')}</legend>${dateInputs('b', p.birth)}
      <input type="text" name="birthPlace" placeholder="${t('birthPlace')}" value="${esc(p.birthPlace || '')}">
      <div class="small muted">${t('livingNote')}</div></fieldset>
    <fieldset><legend>${t('death')}</legend>
      <label class="row small"><input type="checkbox" name="deceased" ${p.deceased || p.death ? 'checked' : ''}> ${t('isDeceased')}</label>
      <div class="ed-death" ${p.deceased || p.death ? '' : 'hidden'}>${dateInputs('d', p.death)}
      <input type="text" name="burialPlace" placeholder="${t('burialPlace')}" value="${esc(p.burialPlace || '')}"></div></fieldset>

    ${sec('family', t('relatives'), true, `
      <div class="row">
        ${!parentsOf(pid)?.father ? `<button type="button" class="btn sm" data-add="father">${icon('plus')}${t('addFather')}</button>` : ''}
        ${!parentsOf(pid)?.mother ? `<button type="button" class="btn sm" data-add="mother">${icon('plus')}${t('addMother')}</button>` : ''}
        <button type="button" class="btn sm" data-add="spouse">${icon('plus')}${t('addSpouse')}</button>
        <button type="button" class="btn sm" data-add="child">${icon('plus')}${t('addChild')}</button>
        <button type="button" class="btn sm" data-add="sibling">${icon('plus')}${t('addSibling')}</button>
      </div>
      ${unions.filter(u => spouseIn(u, pid)).map(u => {
        const sp = spouseIn(u, pid);
        return `<div class="ed-marriage"><div class="row"><strong>⚭ ${nameOf(person(sp))}</strong><button type="button" class="btn sm ghost danger" data-unmarry="${esc(u.id)}">${t('removeSpouse')}</button></div>
          <div class="small muted">${t('marriageDate')}</div>${dateInputs('m_' + u.id + '_', u.marriage)}
          <input type="text" name="mp_${esc(u.id)}" placeholder="${t('marriagePlace')}" value="${esc(u.place || '')}">
          <label class="row small"><input type="checkbox" name="sep_${esc(u.id)}" ${u.separated ? 'checked' : ''}> ${t('separated')}</label></div>`;
      }).join('')}
      <div class="small muted">${t('linkExisting')}</div>
      <div class="row" style="align-items:stretch">
        <div class="picker" style="flex:1 1 200px"><input type="search" data-link-search placeholder="${esc(t('searchPh'))}"><ul class="search-results" hidden></ul></div>
        <select data-link-role style="width:auto"><option value="spouse">${t('asSpouse')}</option><option value="child">${t('asChild')}</option><option value="parent">${t('asParent')}</option></select>
      </div>
      ${p.parents ? `<div class="grid-2"><label class="field"><span>${t('order')}</span><input type="number" name="order" min="1" value="${place + 1}"></label></div>` : ''}`)}

    ${sec('more', t('edMore'), hasMore, `
      <div class="grid-2">
        <label class="field"><span>${t('nickname')}</span><input type="text" name="nickname" value="${esc(p.nickname || '')}" placeholder="Baba …, Iya …"></label>
        <label class="field"><span>${t('nameMeaning')}</span><input type="text" name="meaning" value="${esc(p.meaning || '')}" placeholder="${esc(t('nameMeaningPh'))}"></label>
        <label class="field"><span>${t('residence')}</span><input type="text" name="residence" value="${esc(p.residence || '')}"></label>
        <label class="field"><span>${t('occupation')}</span><input type="text" name="occupation" value="${esc(p.occupation || '')}"></label>
      </div>
      <label class="field"><span>${t('oriki')}</span><textarea name="oriki" rows="3">${esc(p.oriki || '')}</textarea></label>
      <label class="field"><span>${t('story')}</span><textarea name="bio" rows="4">${esc(p.bio || '')}</textarea></label>
      <label class="field"><span>${t('notes')}</span><textarea name="notes" rows="2">${esc(p.notes || '')}</textarea></label>`)}

    ${sec('media', `${t('media')}${media.length ? ` (${media.length})` : ''}`, media.length > 0, `<div data-media></div>
      <div class="row">
        <label class="btn sm">${icon('plus')}${t('addMedia')}<input type="file" accept="image/*,audio/*" data-media-in hidden></label>
        <button type="button" class="btn sm" data-rec>${icon('mic')}${t('recordVoice')}</button>
        <button type="button" class="btn sm" data-link>${icon('link')}${t('addLink')}</button>
      </div>`)}

    ${fresh ? '' : `<div class="ed-danger row">
      ${p.parents ? `<button type="button" class="btn sm ghost danger" data-unparent>${t('removeFromParents')}</button>` : ''}
      <button type="button" class="btn sm ghost danger" data-del>${icon('trash')}${t('deletePerson')}</button></div>`}
  </form>`);

  const foot = html(`<div style="display:contents"><button type="button" class="btn" data-close>${t('cancel')}</button><button type="button" class="btn primary" data-apply>${icon('check')}${t('done')}</button></div>`);
  let closing = false, kept = false, open = true;
  const m = modal({
    title: isNamed(p) ? displayName(p) : t('edNewPerson'), body, foot, wide: true, sticky: true,
    // don't lose typing to a stray tap or Escape
    beforeClose: async () => {
      if (!dirty || closing) return true;
      return confirmBox(t('discardEdits'), t('discard'));
    },
    onClose: () => {
      open = false;
      if (recorder) recorder.stop(); // turn the microphone off
      if (fresh && !kept) delete store.P[pid];
    },
  });
  const finish = () => { closing = true; kept = true; m.close(); };
  body.addEventListener('input', () => { dirty = true; });
  body.addEventListener('change', e => {
    dirty = true;
    if (e.target.name === 'deceased') $('.ed-death', body).hidden = !e.target.checked;
  });
  if (fresh) setTimeout(() => body.given.focus(), 40);

  const drawMedia = () => {
    $('[data-media]', body).innerHTML = media.map((x, i) => `<div class="row small" style="margin-bottom:.4rem">
      ${x.type === 'audio' ? `<audio controls ${srcAttr(x.src)} style="max-width:220px"></audio>` : x.type === 'image' ? `<img ${srcAttr(x.src)} alt="" style="height:48px;border-radius:6px">` : `<a href="${esc(x.src)}" target="_blank" rel="noopener">${esc(x.src.slice(0, 40))}</a>`}
      <input type="text" data-cap="${i}" value="${esc(x.caption || '')}" placeholder="${t('caption')}" style="flex:1;min-width:120px">
      <button type="button" class="icon-btn" data-mrm="${i}" aria-label="${t('delete')}">${icon('trash')}</button></div>`).join('');
  };
  drawMedia();
  body.addEventListener('input', e => { if (e.target.dataset.cap) media[+e.target.dataset.cap].caption = e.target.value; });

  // apply form fields to the person (without closing)
  const apply = () => {
    const fd = new FormData(body);
    const s = k => (fd.get(k) || '').toString().trim();
    Object.assign(p, { given: s('given'), surname: s('surname'), nickname: s('nickname'), meaning: s('meaning'), sex: fd.get('sex') || 'U', birthPlace: s('birthPlace'), burialPlace: s('burialPlace'), residence: s('residence'), occupation: s('occupation'), oriki: s('oriki'), bio: s('bio'), notes: s('notes') });
    const b = readDate(fd, 'b'), d = fd.get('deceased') ? readDate(fd, 'd') : null;
    b ? (p.birth = b) : delete p.birth;
    d ? (p.death = d) : delete p.death;
    fd.get('deceased') ? (p.deceased = true) : delete p.deceased;
    // birth order: move this child to the chosen place and renumber the others
    if (p.parents && fd.get('order') && +fd.get('order') !== place + 1) {
      const sibs = kidsOf(p.parents).filter(k => k !== pid);
      sibs.splice(Math.max(0, +fd.get('order') - 1), 0, pid);
      sibs.forEach((k, i) => { person(k).order = i; });
    }
    photo ? (p.photo = photo) : delete p.photo;
    p.media = media.filter(x => x.src);
    for (const u of unionsOf(pid)) {
      if (!fd.has('mp_' + u.id)) continue; // not on this form
      const md = readDate(fd, 'm_' + u.id + '_');
      md ? (u.marriage = md) : delete u.marriage;
      const pl = s('mp_' + u.id); pl ? (u.place = pl) : delete u.place;
      fd.get('sep_' + u.id) ? (u.separated = true) : delete u.separated;
    }
    for (const k of Object.keys(p)) if (p[k] === '' || (Array.isArray(p[k]) && !p[k].length)) delete p[k];
  };
  // keep what was typed, close the form and record the change
  const save = () => { apply(); finish(); if (dirty || fresh) commit(); };
  const reopen = id => { save(); editPerson(id); };

  const ready = () => {
    if (fresh && !body.given.value.trim() && !body.surname.value.trim()) { toast(t('afNeedName')); body.given.focus(); return false; }
    return validDates(body);
  };
  $('[data-apply]', m.el).onclick = () => { if (ready()) { save(); openPerson(pid); } };
  $('[data-del]', m.el)?.addEventListener('click', async () => {
    if (!(await confirmBox(t('confirmDelete', { name: displayName(p) }), t('delete')))) return;
    deletePerson(pid); finish(); commit();
  });
  const setPhoto = dataUrl => {
    if (!dataUrl) return;
    photo = dataUrl;
    $('[data-photo]', body).innerHTML = avatar({ ...p, photo }, 'lg');
    dirty = true;
  };
  $('[data-photo-in]', body).onchange = async e => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    setPhoto(await cropPhoto(f));
  };
  $('[data-photo-crop]', body)?.addEventListener('click', async () => {
    try { setPhoto(await cropPhoto(await photoBlob(photo))); } catch (err) { toast(t('genericError', { msg: err.message })); }
  });
  $('[data-photo-rm]', body)?.addEventListener('click', () => { photo = ''; dirty = true; $('[data-photo]', body).innerHTML = avatar({ ...p, photo: '' }, 'lg'); });
  $('[data-media-in]', body).onchange = async e => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    const isImg = f.type.startsWith('image/');
    if (!isImg && f.size > 20e6) { toast('File too large (max 20 MB).'); return; }
    const dataUrl = isImg ? await cropImage(f, { max: 1400 }) : await blobToDataUrl(f);
    if (!dataUrl) return;
    media.push({ type: isImg ? 'image' : 'audio', src: dataUrl, caption: f.name.replace(/\.[^.]+$/, '') });
    dirty = true; drawMedia();
  };
  $('[data-rec]', body).onclick = async e => {
    const btn = e.currentTarget;
    if (recorder) { recorder.stop(); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const chunks = [];
      recorder = new MediaRecorder(stream);
      recorder.ondataavailable = ev => chunks.push(ev.data);
      recorder.onstop = async () => {
        stream.getTracks().forEach(tr => tr.stop());
        if (!open) return;
        const blob = new Blob(chunks, { type: recorder.mimeType });
        const dataUrl = await blobToDataUrl(blob);
        media.push({ type: 'audio', src: dataUrl, caption: new Date().toLocaleDateString() });
        dirty = true; recorder = null; btn.innerHTML = `${icon('mic')}${t('recordVoice')}`; drawMedia();
      };
      recorder.start();
      btn.innerHTML = `${icon('mic')}${t('stopRec')}`;
    } catch (err) { toast(t('genericError', { msg: err.message })); }
  };
  $('[data-link]', body).onclick = () => {
    const url = prompt('URL (YouTube, Google Drive, …)');
    if (url && /^https?:\/\//.test(url)) { media.push({ type: 'link', src: url, caption: '' }); dirty = true; drawMedia(); }
  };
  body.addEventListener('click', async e => {
    const rm = e.target.closest('[data-mrm]');
    if (rm) { media.splice(+rm.dataset.mrm, 1); dirty = true; drawMedia(); return; }
    const un = e.target.closest('[data-unmarry]');
    if (un) { apply(); removeMarriage(un.dataset.unmarry); dirty = true; reopen(pid); return; }
    if (e.target.closest('[data-unparent]')) { apply(); delete p.parents; delete p.order; dirty = true; reopen(pid); return; }
    const add = e.target.closest('[data-add]')?.dataset.add;
    if (!add || !ready()) return;
    // name the new relative first (no blank people), then come back to this form
    const preset = {
      father: { rel: 'parent', sex: 'M' }, mother: { rel: 'parent', sex: 'F' }, child: { rel: 'child' }, sibling: { rel: 'sibling' },
      spouse: { rel: 'spouse', sex: p.sex === 'M' ? 'F' : p.sex === 'F' ? 'M' : '' },
    }[add];
    save();
    openAddFamily(pid, { preset, after: () => editPerson(pid), cancel: () => editPerson(pid) });
  });
  attachSearch($('[data-link-search]', body), $('[data-link-search]', body).nextElementSibling, async other => {
    if (other.id === pid) return;
    const role = $('[data-link-role]', body).value;
    if (role === 'parent' ? descendants(pid).has(other.id) : role === 'child' && descendants(other.id).has(pid)) { toast(t('edLoop'), 4500); return; }
    if (role === 'child' && parentIds(other.id).length && !parentIds(other.id).includes(pid)
      && !(await confirmBox(t('edReplaceParents', { name: displayName(other) }), t('replace')))) return;
    if (role === 'spouse') marry(pid, other.id);
    if (role === 'parent' && !setParent(pid, other.id)) return;
    if (role === 'child') { const uid = await chooseUnion(pid); if (!uid) return; reindex(); if (other.parents !== uid) { other.order = nextOrder(uid); other.parents = uid; } }
    dirty = true; reindex();
    reopen(pid);
  }, { searchFn: q => search(q), render: searchRow });
}

// ---------- tools page ----------
export function renderEditorPage(view, rerender) {
  if (!ED.on) { view.innerHTML = `<div class="page"><div class="empty"><p>${t('menuEditor')}</p><button class="btn primary" data-on>${icon('edit')}${t('menuEditor')}</button></div></div>`; $('[data-on]', view).onclick = () => enterEditor(rerender); return; }
  const unnamed = allPeople().filter(p => !isNamed(p));
  const meta = store.tree.meta || (store.tree.meta = {});
  view.innerHTML = `<div class="page"><div class="page-head"><h1>${t('edTools')}</h1></div>
    <div class="two-col">
      <section class="card-box"><h2>${t('siteSettings')}</h2>
        <label class="field"><span>${t('siteTitle')}</span><input type="text" data-title value="${esc(meta.title || '')}"></label>
        <label class="field" style="margin-top:.8rem"><span>${t('defaultPerson')}: <strong>${esc(displayName(person(meta.focusId)))}</strong></span>
          <div class="picker"><input type="search" data-focus-search placeholder="${esc(t('searchPh'))}"><ul class="search-results" hidden></ul></div></label>
        <div class="row" style="margin-top:1rem"><button class="btn sm" data-json>${icon('download')}${t('menuJson')}</button></div>
      </section>
      <section class="card-box"><h2>${t('backend')}</h2>
        <p class="small">${t('backendOk')} · rev ${store.tree.meta?.rev || 0} · ${esc(store.tree.meta?.updated || '')}</p>
        <p class="small muted">${t('backendHelp')}</p>
      </section>
    </div>
    <section class="card-box" style="margin-top:1rem"><h2>${t('suggestions')}</h2><div data-sugg class="small muted">…</div></section>
    <section class="card-box" style="margin-top:1rem"><h2>${t('needsAttention')}</h2>
      <h3>${t('ckTitle')}</h3><div data-checks></div>
      <h3 style="margin-top:1rem">${t('unnamed')} (${unnamed.length})</h3>
      <ul class="list-plain">${unnamed.map(p => `<li>${avatar(p, 'sm')}<span>${esc(contextLine(p.id) || t('unknown'))}</span><span class="right"><button class="btn sm" data-edit="${esc(p.id)}">${t('edit')}</button></span></li>`).join('')}</ul>
    </section></div>`;
  $('[data-title]', view).onchange = e => { meta.title = e.target.value.trim(); commit(); };
  $('[data-json]', view).onclick = () => download('tree.json', JSON.stringify(sanitized(store.tree), null, 1), 'application/json');
  $$('[data-edit]', view).forEach(b => b.onclick = () => editPerson(b.dataset.edit));
  const fs = $('[data-focus-search]', view);
  attachSearch(fs, fs.nextElementSibling, p => { meta.focusId = p.id; commit(); }, { searchFn: q => search(q), render: searchRow });
  renderChecks($('[data-checks]', view), { onEdit: editPerson, commit });
  loadSuggestions($('[data-sugg]', view));
}

// ---------- "Add my family" ----------
const applied = new Set(); // suggestions added to the tree this session

// Editor mode: "Add family" form → straight into the tree.
export function addRelatives(add) {
  const made = applyAddition(add);
  if (made.length) commit();
  return made;
}

// Creates the people described by an "Add my family" form. Returns their new ids.
// Suggestions come from the public form, so keep only the expected fields and sensible values.
function cleanAddition(a) {
  const text = v => typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
  const num = (v, lo, hi) => Number.isInteger(+v) && +v >= lo && +v <= hi ? +v : undefined;
  const date = o => {
    const d = { d: num(o?.d, 1, 31), m: num(o?.m, 1, 12), y: num(o?.y, 1000, new Date().getFullYear()) };
    for (const k of Object.keys(d)) if (d[k] === undefined) delete d[k];
    return Object.keys(d).length ? d : undefined;
  };
  if (typeof a?.pid !== 'string' || !person(a.pid) || !Array.isArray(a.people)) return null;
  const people = a.people.slice(0, 30).filter(e => e && ['spouse', 'parent', 'sibling', 'child'].includes(e.rel)).map(e => ({
    rel: e.rel, given: text(e.given), surname: text(e.surname), sex: ['M', 'F'].includes(e.sex) ? e.sex : 'U',
    birth: date(e.birth), dead: !!e.dead, death: date(e.death), union: text(e.union), otherName: text(e.otherName),
  })).filter(e => e.given || e.surname);
  return people.length ? { pid: a.pid, people } : null;
}

function applyAddition(add) {
  const base = person(add.pid);
  if (!base) return [];
  const made = [];
  for (const e of add.people || []) {
    const fields = { given: e.given || '', surname: e.surname || '', sex: e.sex || 'U' };
    if (e.birth) fields.birth = { ...e.birth };
    if (e.dead) { fields.deceased = true; if (e.death?.y) fields.death = { y: e.death.y }; }
    const id = createPerson(fields);
    made.push(id);
    if (e.rel === 'spouse') marry(base.id, id);
    else if (e.rel === 'parent') { if (!setParent(base.id, id)) { deletePerson(id); made.pop(); } }
    else if (e.rel === 'sibling') {
      if (!base.parents) { base.parents = createUnion(); base.order = 0; }
      reindex(); person(id).order = nextOrder(base.parents); person(id).parents = base.parents;
    } else { // child
      let uid = e.union && unionsOf(base.id).some(u => u.id === e.union) ? e.union : null;
      if (!uid && e.otherName) {
        // the same name again (two children in one form, or already a spouse here): the same person
        const same = s => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
        uid = unionsOf(base.id).find(u => spouseIn(u, base.id) && same(displayName(person(spouseIn(u, base.id)))) === same(e.otherName))?.id;
        const [g, ...rest] = e.otherName.trim().split(/\s+/);
        if (!uid) uid = marry(base.id, createPerson({ given: g, surname: rest.join(' '), sex: base.sex === 'M' ? 'F' : base.sex === 'F' ? 'M' : 'U' }));
      }
      if (!uid) uid = unionsOf(base.id).find(u => !spouseIn(u, base.id))?.id || createUnion(base.sex === 'F' ? null : base.id, base.sex === 'F' ? base.id : null);
      reindex(); person(id).order = nextOrder(uid); person(id).parents = uid;
    }
    reindex(); // so the next person in the form sees this one
  }
  return made;
}

// Warn when someone in the form may already be in the tree (same first name among close family).
function possibleRepeats(add) {
  const near = new Set([add.pid, ...childrenOf(add.pid), ...parentIds(add.pid), ...unionsOf(add.pid).map(u => spouseIn(u, add.pid)).filter(Boolean)]);
  const pp = person(add.pid)?.parents; if (pp) kidsOf(pp).forEach(k => near.add(k));
  const norm = s => (s || '').toLowerCase().trim();
  const hits = (add.people || []).map(e => [...near].find(id => id && norm(person(id)?.given) === norm(e.given) && e.given)).filter(Boolean);
  return hits.length ? `<div class="small warn-note">⚠ ${esc(t('afMaybeThere', { names: [...new Set(hits)].map(id => displayName(person(id))).join(', ') }))}</div>` : '';
}

// Messages sent with "Suggest a change" (read-only for everyone but editors).
async function loadSuggestions(box) {
  try {
    const list = await listSuggestions();
    if (!list.length) { box.textContent = t('noSuggestions'); return; }
    box.classList.remove('muted');
    const adds = new Map();
    for (const s of list) { try { const a = s.add && cleanAddition(JSON.parse(s.add)); if (a) adds.set(s.id, a); } catch (e) {} }
    box.innerHTML = list.map(s => `<div class="sugg">
      <div><strong>${esc(s.person || '')}</strong> · <span class="muted">${esc(s.type || '')} · ${esc((s.created || '').slice(0, 10))}</span></div>
      <div style="white-space:pre-wrap">${esc(adds.has(s.id) ? describeAddition(adds.get(s.id)) : s.message || '')}</div>
      ${adds.has(s.id) ? possibleRepeats(adds.get(s.id)) : ''}
      <div class="muted">${esc([s.name, s.contact].filter(Boolean).join(' · '))}</div>
      <div class="row">${adds.has(s.id) ? (applied.has(s.id) ? `<span class="small">✓ ${esc(t('afAdded', { n: adds.get(s.id).people.length }))}</span>` : `<button class="btn sm primary" data-add="${esc(s.id)}">${icon('plus')}${t('afApply')}</button>`) : ''}${s.personId && person(s.personId) ? `<button class="btn sm" data-edit="${esc(s.personId)}">${t('edit')}</button>` : ''}<button class="btn sm ghost" data-done="${esc(s.id)}">${icon('check')}${t('sgDone')}</button></div>
    </div>`).join('');
    $$('[data-edit]', box).forEach(b => b.onclick = () => editPerson(b.dataset.edit));
    $$('[data-add]', box).forEach(b => b.onclick = () => {
      const made = applyAddition(adds.get(b.dataset.add));
      if (!made.length) return;
      applied.add(b.dataset.add);
      commit();
      toast(t('afAddedToast'), 5000);
    });
    $$('[data-done]', box).forEach(b => b.onclick = async () => {
      b.disabled = true;
      try { await deleteSuggestion(b.dataset.done); b.closest('.sugg').remove(); if (!box.children.length) box.textContent = t('noSuggestions'); }
      catch (e) { b.disabled = false; toast(t('genericError', { msg: e.message })); }
    });
  } catch (e) { box.textContent = t('genericError', { msg: e.message }); }
}
