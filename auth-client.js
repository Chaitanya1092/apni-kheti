'use strict';

(() => {
  const gate = document.getElementById('account-gate');
  const oldKey = 'fieldnote_farm_v1';
  let account = null;
  let revision = 0;
  let saveQueue = Promise.resolve();
  let saveVersion = 0;
  let savedVersion = 0;
  let saveBlocked = false;
  let syncInProgress = false;
  let syncInterval = null;
  let mode = 'login';

  function setGate(active) {
    gate.hidden = !active;
    document.body.classList.remove('auth-gate-pending', 'auth-gate-active');
    if (active) document.body.classList.add('auth-gate-active');
  }

  function showGate(message) {
    setGate(true);
    gate.innerHTML = `
      <section class="account-card">
        <h1>Apni Kheti</h1>
        <p>${escapeHTML(message)}</p>
        <button class="btn" type="button" id="gate-retry">Try again</button>
      </section>`;
    document.getElementById('gate-retry').addEventListener('click', () => location.reload());
  }

  function escapeHTML(value) {
    return String(value).replace(/[&<>"']/g, char => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[char]);
  }

  async function request(url, options = {}) {
    const response = await fetch(url, {
      ...options,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {})
      }
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(result.error || 'The server could not complete the request.');
      error.status = response.status;
      throw error;
    }
    return result;
  }

  function emptyData(data) {
    return !data.workers.length && !data.events.length && !data.entries.length;
  }

  function localData() {
    try {
      const saved = JSON.parse(localStorage.getItem(oldKey));
      if (saved && Array.isArray(saved.workers) && Array.isArray(saved.events) && Array.isArray(saved.entries)) {
        return saved;
      }
    } catch (error) {
      console.error('Could not read the previous browser records:', error);
    }
    return null;
  }

  function renderGateForm(errorMessage = '') {
    const registering = mode === 'register';
    setGate(true);
    gate.innerHTML = `
      <section class="account-card">
        <h1>${registering ? 'Create a farm account' : 'Sign in to your farm'}</h1>
        <p>${registering
          ? 'Create an account to keep your farm records together across devices.'
          : 'Your farm records are securely shared with this account.'}</p>
        <form id="account-form">
          ${registering ? '<label>Farm name<input name="farmName" maxlength="100" autocomplete="organization" required></label>' : ''}
          <label>Email<input name="email" type="email" maxlength="254" autocomplete="email" required></label>
          <label>Password<input name="password" type="password" minlength="8" maxlength="128" autocomplete="${registering ? 'new-password' : 'current-password'}" required></label>
          <div class="account-error" role="alert">${escapeHTML(errorMessage)}</div>
          <button class="btn" type="submit">${registering ? 'Create account' : 'Sign in'}</button>
        </form>
        <p class="account-switch">${registering ? 'Already have a farm account?' : 'New to Apni Kheti?'}
          <button type="button" id="account-mode">${registering ? 'Sign in' : 'Create a farm account'}</button>
        </p>
      </section>`;
    document.getElementById('account-mode').addEventListener('click', () => {
      mode = registering ? 'login' : 'register';
      renderGateForm();
    });
    document.getElementById('account-form').addEventListener('submit', submitAccountForm);
  }

  async function submitAccountForm(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const errorBox = form.querySelector('.account-error');
    const submit = form.querySelector('button[type="submit"]');
    submit.disabled = true;
    errorBox.textContent = '';
    const values = Object.fromEntries(new FormData(form));
    try {
      const path = mode === 'register' ? '/api/auth/register' : '/api/auth/login';
      const result = await request(path, { method: 'POST', body: JSON.stringify(values) });
      await openFarm(result.account);
    } catch (error) {
      errorBox.textContent = error.message;
      submit.disabled = false;
    }
  }

  async function loadFarm() {
    const result = await request('/api/data');
    revision = result.revision;
    return result.data;
  }

  function mergeRecords(remote, local, keyFor) {
    const merged = remote.map(record => ({ ...record }));
    const indices = new Map(merged.map((record, index) => [keyFor(record), index]));
    for (const record of local) {
      const key = keyFor(record);
      if (!indices.has(key)) {
        indices.set(key, merged.length);
        merged.push({ ...record });
      } else if (JSON.stringify(merged[indices.get(key)]) !== JSON.stringify(record)) {
        throw new Error('A record ID was used for different records on two devices. Reload to keep the shared data safe.');
      }
    }
    return merged;
  }

  function mergeData(remote, local) {
    return {
      workers: mergeRecords(remote.workers, local.workers, worker => worker.id.toLocaleLowerCase()),
      events: mergeRecords(remote.events, local.events, event => event.id),
      entries: mergeRecords(remote.entries, local.entries, entry => entry.id)
    };
  }

  async function putData(data, expectedRevision) {
    return request('/api/data', {
      method: 'PUT',
      headers: { 'If-Match': String(expectedRevision) },
      body: JSON.stringify(data)
    });
  }

  async function saveWithRecovery(snapshot) {
    try {
      return await putData(snapshot, revision);
    } catch (error) {
      if (error.status !== 409) throw error;
      const latest = await request('/api/data');
      const merged = mergeData(latest.data, db);
      const result = await putData(merged, latest.revision);
      db = merged;
      renderAll();
      return result;
    }
  }

  async function openFarm(farmAccount) {
    account = farmAccount;
    let data = await loadFarm();
    localStorage.removeItem('fieldnote_sync_url');
    const previousData = localData();
    const skippedMigrationKey = `fieldnote_legacy_import_skipped_${account.id}`;
    if (emptyData(data) && previousData && !emptyData(previousData)
      && localStorage.getItem(skippedMigrationKey) !== '1') {
      const shouldImport = confirm('Picking records were found in this browser. Import them into this farm account?');
      if (shouldImport) {
        await persistSnapshot(previousData);
        data = previousData;
        localStorage.removeItem(oldKey);
      } else {
        localStorage.setItem(skippedMigrationKey, '1');
      }
    }

    db = data;
    window.saveDB = function saveDB() {
      if (saveBlocked) return;
      renderAll();
      const version = ++saveVersion;
      const snapshot = JSON.parse(JSON.stringify(db));
      saveQueue = saveQueue.then(() => saveWithRecovery(snapshot)).then(result => {
        revision = result.revision;
        savedVersion = Math.max(savedVersion, version);
        setSyncStatus('Synced');
      }).catch(error => {
        if (error.status === 401) {
          saveBlocked = true;
          alert('Your session expired. Sign in again to continue.');
          location.reload();
          return;
        }
        setSyncStatus('Sync failed');
        if (typeof toast === 'function') toast(`Could not sync farm data: ${error.message}`);
        console.error('Could not sync farm data:', error);
      });
      setSyncStatus('Syncing…');
    };
    window.replaceSharedData = async function replaceSharedData(dataToReplace) {
      await saveQueue;
      if (saveVersion !== savedVersion) {
        throw new Error('Wait for pending changes to sync, then import the backup again.');
      }
      const result = await putData(dataToReplace, revision);
      revision = result.revision;
      saveVersion += 1;
      savedVersion = saveVersion;
      db = dataToReplace;
      renderAll();
    };

    setGate(false);
    document.body.classList.remove('auth-gate-pending');
    document.getElementById('crumb').textContent = account.farmName;
    const topActions = document.querySelector('.top-actions');
    const accountLabel = document.createElement('span');
    accountLabel.className = 'account-farm';
    accountLabel.textContent = account.farmName;
    const status = document.createElement('span');
    status.id = 'account-sync-status';
    status.className = 'account-sync-status';
    status.setAttribute('aria-live', 'polite');
    status.textContent = 'Synced';
    const logoutButton = document.createElement('button');
    logoutButton.type = 'button';
    logoutButton.className = 'btn secondary small';
    logoutButton.textContent = 'Sign out';
    logoutButton.addEventListener('click', signOut);
    topActions.insertBefore(accountLabel, topActions.firstChild);
    topActions.insertBefore(status, accountLabel.nextSibling);
    topActions.insertBefore(logoutButton, topActions.firstChild);
    renderAll();
    if (syncInterval) clearInterval(syncInterval);
    syncInterval = setInterval(syncRemote, 30_000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') syncRemote();
    });
  }

  function setSyncStatus(message) {
    const status = document.getElementById('account-sync-status');
    if (status) {
      status.textContent = localStorage.getItem('fieldnote_language') === 'mr'
        ? translateString(message) : message;
    }
  }

  async function syncRemote() {
    if (syncInProgress || saveBlocked || document.visibilityState === 'hidden'
      || saveVersion !== savedVersion || !account) return;
    syncInProgress = true;
    try {
      const latest = await request('/api/data');
      if (latest.revision > revision && saveVersion === savedVersion) {
        db = latest.data;
        revision = latest.revision;
        renderAll();
        if (typeof toast === 'function') toast('Farm data updated from another device.');
      }
      setSyncStatus('Synced');
    } catch (error) {
      if (error.status === 401) {
        saveBlocked = true;
        alert('Your session expired. Sign in again to continue.');
        location.reload();
      } else {
        setSyncStatus('Sync unavailable');
        console.error('Could not check for farm updates:', error);
      }
    } finally {
      syncInProgress = false;
    }
  }

  async function persistSnapshot(data) {
    const result = await putData(data, revision);
    revision = result.revision;
  }

  async function signOut() {
    try {
      await request('/api/auth/logout', { method: 'POST', body: '{}' });
      location.reload();
    } catch (error) {
      alert(`Could not sign out: ${error.message}`);
    }
  }

  async function start() {
    if (location.protocol === 'file:') {
      gate.hidden = true;
      document.body.classList.remove('auth-gate-pending', 'auth-gate-active');
      return;
    }
    try {
      const result = await request('/api/auth/me');
      await openFarm(result.account);
    } catch (error) {
      if (error.status === 401) {
        renderGateForm();
        return;
      }
      if (error.status === 404) {
        gate.hidden = true;
        document.body.classList.remove('auth-gate-pending', 'auth-gate-active');
        return;
      }
      showGate(`Could not connect to the shared farm database. ${error.message}`);
    }
  }

  if (!gate || typeof window.saveDB !== 'function' || typeof window.renderAll !== 'function') {
    console.error('Apni Kheti account startup could not find the app or account gate.');
    return;
  }
  start();
})();
