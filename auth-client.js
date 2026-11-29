'use strict';

(() => {
  const gate = document.getElementById('account-gate');
  const oldKey = 'fieldnote_farm_v1';
  let account = null;
  let revision = 0;
  let saveQueue = Promise.resolve();
  let saveBlocked = false;
  let mode = 'login';

  function showGate(message) {
    gate.hidden = false;
    gate.innerHTML = `
      <section class="account-card">
        <h1>Apni Kheti</h1>
        <p>${escapeHTML(message)}</p>
        <button class="btn" type="button" id="gate-retry">Try again</button>
      </section>`;
    document.getElementById('gate-retry').addEventListener('click', () => location.reload());
  }

  function escapeHTML(value) {
    return String(value).replace(/[&<>"']/g, (char) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[char]);
  }

  async function request(url, options = {}) {
    const response = await fetch(url, {
      ...options,
      credentials: 'same-origin',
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
      saveQueue = saveQueue.then(async () => {
        const result = await request('/api/data', {
          method: 'PUT',
          headers: { 'If-Match': String(revision) },
          body: JSON.stringify(db)
        });
        revision = result.revision;
      }).catch((error) => {
        if (error.status === 401) {
          saveBlocked = true;
          alert('Your session expired. Sign in again to continue.');
          location.reload();
          return;
        }
        if (error.status === 409) {
          saveBlocked = true;
          alert('These farm records changed on another device. Your saved data is safe. Reload this page before making more changes.');
          location.reload();
          return;
        }
        if (typeof toast === 'function') toast(`Could not save farm data: ${error.message}`);
        console.error('Could not save farm data:', error);
      });
    };
    gate.hidden = true;
    document.body.classList.remove('auth-gate-active');
    document.getElementById('crumb').textContent = account.farmName;
    const topActions = document.querySelector('.top-actions');
    const accountLabel = document.createElement('span');
    accountLabel.className = 'account-farm';
    accountLabel.textContent = account.farmName;
    const logoutButton = document.createElement('button');
    logoutButton.type = 'button';
    logoutButton.className = 'btn secondary small';
    logoutButton.textContent = 'Sign out';
    logoutButton.addEventListener('click', signOut);
    topActions.insertBefore(accountLabel, topActions.firstChild);
    topActions.insertBefore(logoutButton, topActions.firstChild);
    renderAll();
  }

  async function persistSnapshot(data) {
    const result = await request('/api/data', {
      method: 'PUT',
      headers: { 'If-Match': String(revision) },
      body: JSON.stringify(data)
    });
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
    try {
      const result = await request('/api/auth/me');
      await openFarm(result.account);
    } catch (error) {
      if (error.status === 401) {
        renderGateForm();
        return;
      }
      showGate(`Could not connect to the farm database. ${error.message}`);
    }
  }

  if (typeof window.saveDB !== 'function' || typeof window.renderAll !== 'function') {
    showGate('The tracker could not start. Reload the page or contact your administrator.');
    return;
  }
  start();
})();
