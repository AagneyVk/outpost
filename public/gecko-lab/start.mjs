import { clearBrowserProfiles, exportProfile, importProfile, profileLock, profileName, readBrowserSession, writeBrowserSession, readBrowserHistory, writeBrowserHistory, hasSessionCookieSnapshot, clearSessionCookieSnapshot } from './profile.mjs';
import { captureDrag } from './drag-capture.mjs';
import { optimizeWheelQueue } from './wheel-queue.mjs';
import { watchEngine } from './engine-watchdog.mjs';
import { isCertificateError } from './certificate-errors.mjs';
import { choosePrivateDevice } from './private-device.mjs';

const start = document.querySelector('#start');
const startError = document.querySelector('#start-error');
const directLaunch = location.hostname === '127.0.0.1' &&
  new URLSearchParams(location.search).get('launch') === 'direct';
const inspectionMode = directLaunch && new URLSearchParams(location.search).get('inspection') === '1';
const privateMode = directLaunch && !inspectionMode && new URLSearchParams(location.search).get('private') === '1';
const temporaryProfile = inspectionMode || privateMode;
const privateDevice = privateMode ? choosePrivateDevice() : null;

async function configurePrivateGecko(engine) {
  // This script is constant and only runs on Gecko's own privileged page,
  // before the address bar is enabled or any workspace content is restored.
  await engine.load('about:config');
  const result = await engine.evalChrome(`(() => {
    if (location.href !== 'about:config' ||
        document.nodePrincipal?.isSystemPrincipal !== true) return 'wrong-principal';
    const prefs = Services.prefs;
    prefs.setBoolPref('privacy.fingerprintingProtection', true);
    prefs.setCharPref('privacy.fingerprintingProtection.overrides',
      '+CanvasRandomization,+CanvasImageExtractionPrompt,+CanvasExtractionBeforeUserInputIsBlocked,' +
      '+CanvasExtractionFromThirdPartiesIsBlocked,-EfficientCanvasRandomization,' +
      '-NavigatorHWConcurrency,-NavigatorHWConcurrencyTiered');
    const defaults = prefs.getDefaultBranch('');
    for (const [name, value] of Object.entries({
      'dom.webaudio.enabled': false,
      'media.peerconnection.enabled': false,
      'media.navigator.enabled': false,
      'geo.enabled': false,
      'dom.gamepad.enabled': false,
      'dom.battery.enabled': false,
      'device.sensors.enabled': false,
      'dom.webgpu.enabled': false,
      'webgl.disabled': true,
      'dom.security.https_only_mode': true,
    })) {
      defaults.setBoolPref(name, value);
      prefs.lockPref(name);
      if (!prefs.prefIsLocked(name) || prefs.getBoolPref(name) !== value) return 'privacy-policy-mismatch';
    }
    return 'configured';
  })()`);
  if (result !== 'configured') throw Error('Could not enable private browser protections.');
  await engine.load('about:blank');
  if (await engine.evalChrome('location.href') !== 'about:blank') {
    throw Error('Could not leave Gecko’s internal configuration page.');
  }
}
let configuredInspection;
const status = document.querySelector('#status');
const resumingAfterRelay = location.hash === '#relay-restart';
const relayRestartKey = 'outpost-relay-restart-url';
let relaySettingsRestored = !resumingAfterRelay;
if (resumingAfterRelay) {
  history.replaceState(null, '', location.pathname + location.search);
  try {
    const savedRelay = sessionStorage.getItem(relayRestartKey);
    sessionStorage.removeItem(relayRestartKey);
    if (savedRelay !== null) {
      document.querySelector('#relay-url').value = savedRelay;
      relaySettingsRestored = true;
    }
  } catch { /* Ask the user to choose the relay again. */ }
}
new MutationObserver(() => {
  const message = status.textContent;
  status.hidden = !message || message === 'Search Google or enter an address.' || message.startsWith('Loaded ');
}).observe(status, { childList: true, characterData: true, subtree: true });
const canvas = document.querySelector('#surface');
captureDrag(canvas);
const address = document.querySelector('#address');
const go = document.querySelector('#go');
const welcome = document.querySelector('#welcome');
const viewport = document.querySelector('#viewport');
const scene = document.querySelector('#browser-scene');
const sceneAddress = document.querySelector('#scene-address');
const sceneView = document.querySelector('#scene-view');
const sceneInspection = document.querySelector('#scene-inspection');
function showScene(title, detail, editable = false, canView = false) {
  document.querySelector('#scene-title').textContent = title;
  document.querySelector('#scene-detail').textContent = detail;
  sceneAddress.hidden = !editable;
  sceneView.hidden = !canView;
  sceneInspection.hidden = true;
  scene.hidden = false;
}
sceneAddress.addEventListener('click', () => { address.focus(); address.select(); });
sceneView.addEventListener('click', () => { scene.hidden = true; canvas.focus(); });
let gecko;
let navigation;
let toolsWindow;
const recovery = document.querySelector('#browser-recovery');
const relayRecovery = document.querySelector('#relay-recovery');
const restartRelay = document.querySelector('#restart-relay');
function relayDisconnected() {
  if (gecko) (privateMode ? recovery : relayRecovery).hidden = false;
}
document.querySelector('#restart-engine').addEventListener('click', () => location.reload());
document.querySelector('#workspace-tools').addEventListener('click', event => {
  const link = event.target.closest('a');
  if (!link) return;
  event.preventDefault();
  if (toolsWindow && !toolsWindow.closed) {
    toolsWindow.postMessage({ outpostTool: new URL(link.href).searchParams.get('tool') }, location.origin);
    toolsWindow.focus();
  } else {
    toolsWindow = window.open(link.href, link.target);
  }
});
const back = document.querySelector('#back');
const forward = document.querySelector('#forward');
const reload = document.querySelector('#reload');
const zoomOut = document.querySelector('#zoom-out');
const zoomIn = document.querySelector('#zoom-in');
const zoomReset = document.querySelector('#zoom-reset');
const historyDialog = document.querySelector('#history-dialog');
const historyList = document.querySelector('#history-list');
let stack = [];
const visits = [];
let historyWrite = Promise.resolve();
const clearHistory = document.querySelector('#clear-history');

function recordVisit(url) {
  if (temporaryProfile) return;
  visits.push(url);
  historyWrite = historyWrite.then(() => writeBrowserHistory(url)).catch(error => {
    status.textContent = 'History could not be saved. ' + error.message;
  });
}

clearHistory.onclick = async () => {
  if (!confirm('Clear saved browsing history from this OUTPOST profile? Open tabs will stay open.')) return;
  clearHistory.disabled = true;
  try {
    historyWrite = historyWrite.then(() => writeBrowserHistory());
    await historyWrite;
    visits.length = 0;
    historyList.replaceChildren();
  } catch (error) {
    historyWrite = Promise.resolve();
    status.textContent = error.message;
  } finally {
    clearHistory.disabled = false;
  }
};
let position = -1;
const tabs = [{ stack, position }];
let activeTab = tabs[0];
const previousFrame = document.querySelector('#previous-frame');
let pageVisible = false;
let resizing = false;

function holdFrame() {
  if (!pageVisible || !previousFrame.hidden) return;
  previousFrame.width = canvas.width;
  previousFrame.height = canvas.height;
  previousFrame.getContext('2d').drawImage(canvas, 0, 0);
  previousFrame.hidden = false;
}

function releaseFrame() {
  if (navigation || resizing) return;
  previousFrame.hidden = true;
  previousFrame.width = 0;
}
let sessionWrite = Promise.resolve();
let sessionWriteError;

function saveTabs() {
  if (temporaryProfile) return;
  const session = {
    tabs: tabs.map(tab => {
      const start = Math.max(0, tab.position - 49);
      return { stack: tab.stack.slice(start, start + 100).map(url => url.href), position: tab.position - start };
    }),
    active: tabs.indexOf(activeTab),
    zoom,
  };
  sessionWrite = sessionWrite.then(() => writeBrowserSession(session)).then(() => {
    sessionWriteError = undefined;
  }).catch(error => {
    sessionWriteError = error;
    console.error('OUTPOST could not save tabs.');
  });
}

async function restoreTabs() {
  const session = await readBrowserSession();
  if (!Array.isArray(session?.tabs) || !session.tabs.length || session.tabs.length > 12) return;
  try {
    const restored = session.tabs.map(tab => {
      if (!Array.isArray(tab.stack) || tab.stack.length > 100 ||
          !Number.isInteger(tab.position) || tab.position < -1 || tab.position >= tab.stack.length) throw Error();
      const stack = tab.stack.map(value => {
        const url = new URL(value);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw Error();
        return url;
      });
      return { stack, position: tab.position };
    });
    if (!restored[session.active]) return;
    tabs.splice(0, tabs.length, ...restored);
    activeTab = tabs[session.active];
    stack = activeTab.stack;
    position = activeTab.position;
    if (Number.isInteger(session.zoom) && session.zoom >= 50 && session.zoom <= 200) {
      zoom = session.zoom;
      zoomReset.textContent = zoom + '%';
    }
  } catch {
    // A malformed session cannot prevent the browser from starting.
  }
}

function renderTabs() {
  const strip = document.querySelector('#tabs');
  strip.replaceChildren();
  for (const tab of tabs) {
    const item = document.createElement('div');
    item.className = 'browser-tab';
    const select = document.createElement('button');
    select.type = 'button';
    select.textContent = tab.stack[tab.position]?.hostname ?? 'New tab';
    select.setAttribute('aria-current', String(tab === activeTab));
    select.disabled = Boolean(navigation);
    select.onclick = () => switchTab(tab);
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '×';
    close.setAttribute('aria-label', 'Close ' + select.textContent);
    close.disabled = tabs.length === 1 || Boolean(navigation);
    close.onclick = () => {
      const index = tabs.indexOf(tab);
      tabs.splice(index, 1);
      if (tab === activeTab) switchTab(tabs[Math.min(index, tabs.length - 1)]);
      else { renderTabs(); saveTabs(); }
    };
    item.append(select, close);
    strip.append(item);
  }
  document.querySelector('#new-tab').disabled = Boolean(navigation) || tabs.length >= 12;
}

function switchTab(tab) {
  if (navigation || tab === activeTab) return;
  activeTab.position = position;
  activeTab = tab;
  stack = tab.stack;
  position = tab.position;
  saveTabs();
  updateControls();
  if (position >= 0) navigate(stack[position], position);
  else {
    pageVisible = false;
    address.value = '';
    status.textContent = 'Search Google or enter an address.';
    showScene('New tab', 'Search Google or enter a website address.', true);
    address.focus();
  }
}

document.querySelector('#new-tab').onclick = () => {
  const tab = { stack: [], position: -1 };
  tabs.push(tab);
  switchTab(tab);
};
let zoom = 100;
let resizeSurface;
let nativeZoom = false;
let zoomDocumentReady = false;

function updateControls() {
  const ready = !address.disabled && !navigation;
  go.disabled = !ready;
  back.disabled = !ready || position <= 0;
  forward.disabled = !ready || position >= stack.length - 1;
  reload.disabled = !ready || position < 0;
  renderTabs();
}

back.addEventListener('click', () => navigate(stack[position - 1], position - 1));
forward.addEventListener('click', () => navigate(stack[position + 1], position + 1));
reload.addEventListener('click', () => navigate(stack[position], position));
document.querySelector('#history').addEventListener('click', () => {
  historyList.replaceChildren();
  for (const url of visits.toReversed()) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    const host = document.createElement('strong');
    host.textContent = url.hostname;
    const preview = document.createElement('span');
    preview.className = 'history-preview';
    preview.textContent = url.pathname + url.search;
    button.title = url.href;
    button.append(host, preview);
    button.disabled = go.disabled;
    button.addEventListener('click', () => {
      historyDialog.close();
      navigate(url);
    });
    item.append(button);
    historyList.append(item);
  }
  historyDialog.showModal();
});

async function changeZoom(value) {
  zoom = Math.max(50, Math.min(200, value));
  zoomReset.textContent = zoom + '%';
  zoomOut.disabled = zoom === 50;
  zoomIn.disabled = zoom === 200;
  saveTabs();
  try { await resizeSurface(); }
  catch (error) { status.textContent = 'Could not change zoom: ' + error.message; }
}

zoomOut.addEventListener('click', () => changeZoom(zoom - 10));
zoomIn.addEventListener('click', () => changeZoom(zoom + 10));
zoomReset.addEventListener('click', () => changeZoom(100));

const passphrase = document.querySelector('#profile-passphrase');
const showPassphrase = document.querySelector('#show-passphrase');
const resumeBrowser = document.querySelector('#resume-browser');
function setPassphraseVisibility(visible) {
  passphrase.type = visible ? 'text' : 'password';
  showPassphrase.textContent = visible ? 'Hide passphrase' : 'Show passphrase';
  showPassphrase.setAttribute('aria-pressed', String(visible));
}
showPassphrase.onclick = () => setPassphraseVisibility(passphrase.type === 'password');
resumeBrowser.onclick = () => {
  passphrase.value = '';
  setPassphraseVisibility(false);
  start.click();
};
const profileFile = document.querySelector('#profile-file');
const exitBrowser = document.querySelector('#exit-browser');
let sessionCookieCapability = false;
async function saveSessionForRestart() {
  saveTabs();
  await Promise.all([sessionWrite, historyWrite]);
  if (sessionWriteError) throw Error('Could not save open tabs. Keep the browser open and try again.');
  if (!sessionCookieCapability)
    throw Error('This browser build cannot save session logins. Reload OUTPOST to update it.');
  if (await gecko.evalChrome('outpost:session-cookie-save') !== 'ok')
    throw Error('Could not save session logins. Keep the browser open and try again.');
}
async function reportSessionSaveFailure(error) {
  let message = error.message || 'Could not save the browser session.';
  try { await clearSessionCookieSnapshot(); }
  catch { message += ' A temporary session snapshot could not be removed.'; }
  status.textContent = message;
}
restartRelay.onclick = async () => {
  restartRelay.disabled = true;
  exitBrowser.disabled = true;
  status.textContent = 'Saving your browser session…';
  try {
    await saveSessionForRestart();
    sessionStorage.setItem(relayRestartKey, document.querySelector('#relay-url').value);
    const url = new URL(location.href);
    url.hash = 'relay-restart';
    history.replaceState(null, '', url);
    location.reload();
  } catch (error) {
    try { sessionStorage.removeItem(relayRestartKey); } catch {}
    await reportSessionSaveFailure(error);
    restartRelay.disabled = false;
    exitBrowser.disabled = false;
  }
};
exitBrowser.onclick = async () => {
  if (temporaryProfile) {
    location.replace(location.pathname + '?launch=direct');
    return;
  }
  exitBrowser.disabled = true;
  restartRelay.disabled = true;
  status.textContent = 'Saving your browser session…';
  try {
    await saveSessionForRestart();
    const url = new URL(location.href);
    url.hash = 'export-profile';
    history.replaceState(null, '', url);
    location.reload();
  } catch (error) {
    await reportSessionSaveFailure(error);
    exitBrowser.disabled = false;
    restartRelay.disabled = false;
  }
};
if (location.hash === '#export-profile') {
  history.replaceState(null, '', location.pathname + location.search);
  document.querySelector('#profile-options').open = true;
  resumeBrowser.hidden = false;
  status.textContent = 'Browser closed. Enter a passphrase and export your saved profile.';
  passphrase.focus();
}
const clearPrompt = document.querySelector('#confirm-profile-clear');
document.querySelector('#cancel-profile-clear').onclick = () => { clearPrompt.hidden = true; };
document.querySelector('#clear-profile').onclick = async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await clearBrowserProfiles();
    clearPrompt.hidden = true;
    status.textContent = 'OUTPOST browser profiles cleared from this address.';
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
};
for (const action of ['export', 'export-clear', 'import']) {
  document.querySelector('#' + action + '-profile').addEventListener('click', async () => {
    clearPrompt.hidden = true;
    try {
      if (action !== 'import') {
        const blob = await exportProfile(passphrase.value);
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = 'outpost-gecko.outpost';
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        status.textContent = 'Encrypted profile exported.';
        clearPrompt.hidden = action !== 'export-clear';
      } else {
        const file = profileFile.files[0];
        if (!file) throw Error('Choose an encrypted OUTPOST profile.');
        await importProfile(file, passphrase.value);
        status.textContent = 'Profile restored. Start the browser to use it.';
      }
    } catch (error) {
      status.textContent = error.message;
    } finally {
      passphrase.value = '';
      setPassphraseVisibility(false);
    }
  });
}

function surfaceSize() {
  if (privateDevice) return {width: privateDevice.width, height: privateDevice.height};
  const scale = (window.devicePixelRatio || 1) * (nativeZoom ? 1 : 100 / zoom);
  return {
    width: Math.max(1, Math.round(viewport.clientWidth * scale)),
    height: Math.max(1, Math.round(viewport.clientHeight * scale)),
  };
}

Promise.all(['/workstation.html', '/build.json'].map(url => fetch(url, { method: 'HEAD' }))).then(responses => {
  const available = responses.every(response => response.ok);
  document.querySelector('#workspace-link').hidden = !available;
  document.querySelector('#workspace-tools').hidden = !available;
}).catch(() => {});

document.querySelector('#fullscreen').addEventListener('click', async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch {
    console.error('OUTPOST could not change full screen.');
  }
});

function finishNavigation(message, errorTitle, canView = false) {
  if (!navigation) return;
  clearTimeout(navigation.timer);
  navigation = undefined;
  status.textContent = message;
  releaseFrame();
  pageVisible = message.startsWith('Loaded ');
  if (pageVisible) scene.hidden = true;
  else {
    showScene(errorTitle ?? 'Could not open page', message, true, canView);
    sceneInspection.hidden = errorTitle !== 'HTTPS certificate could not be verified' ||
      !directLaunch || temporaryProfile;
  }
  updateControls();
}

function reportEngineMessage(message) {
  const result = /^xul_render: load (stop|FAILED) status=(0x[0-9a-f]+).*? req=(https?:\/\/\S+)/i.exec(message);
  if (!result) return;
  if (!navigation) {
    // The shipping engine truncates the request name after 60 bytes.
    if (pageVisible && result[1] === 'stop' && result[2] === '0x00000000' && result[3].length < 60) {
      const url = URL.parse(result[3]);
      if (url && !url.username && !url.password && url.href !== stack[position]?.href) {
        stack.splice(position + 1, stack.length, url);
        activeTab.position = position = stack.length - 1;
        address.value = url.href;
        recordVisit(url);
        saveTabs();
        updateControls();
      }
    }
    return;
  }
  const requested = navigation.url.href;
  let matches = result[3] === requested ||
    (result[3].length === 60 && requested.startsWith(result[3]));
  if (!matches && result[1] === 'stop' && result[2] === '0x00000000') {
    const redirected = URL.parse(result[3]);
    if (redirected && redirected.origin === navigation.url.origin && !redirected.username && !redirected.password) {
      matches = true;
      if (result[3].length < 60) navigation.finalUrl = redirected;
    }
  }
  if (!matches) return;
  const host = navigation.url.hostname;
  if (result[2] === '0x804b0003') return; // The document channel hands off to the network channel.
  if (result[2] === '0x804b0002') {
    // Redirects commonly cancel the original request before opening its replacement.
    return;
  }
  if (result[1] === 'stop' && result[2] === '0x00000000') {
    const visited = navigation.finalUrl ?? navigation.url;
    address.value = visited.href;
    if (navigation.position === undefined) {
      stack.splice(position + 1, stack.length, visited);
      position = stack.length - 1;
      recordVisit(visited);
    } else {
      position = navigation.position;
      stack[position] = visited;
    }
    activeTab.position = position;
    saveTabs();
    finishNavigation('Loaded ' + host);
  } else if (isCertificateError(result[2])) {
    const hint = directLaunch
      ? ' Antivirus or workplace HTTPS inspection can cause this. If it also happens on other sites, ask your device administrator.'
      : '';
    finishNavigation('Gecko could not verify the HTTPS certificate for ' + host + '.' + hint,
      'HTTPS certificate could not be verified');
  } else {
    const code = result[2].toLowerCase();
    if (code === '0x804b000e' || code === '0x804b0055') {
      finishNavigation(host + ' did not respond. The site or a network filter may be dropping the connection.',
        'Connection timed out');
    } else if (code === '0x804b001e') {
      finishNavigation('The address for ' + host + ' could not be resolved. Check the address or your network.',
        'Site address not found');
    } else {
      finishNavigation('OUTPOST could not reach ' + host +
        '. The site may be offline, or a firewall or proxy may be blocking it. You can edit the address and try another site.',
        'Network connection failed');
    }
  }
}

document.querySelector('#navigation').addEventListener('submit', event => {
  event.preventDefault();
  if (go.disabled) return;
  let url;
  try {
    const value = address.value.trim();
    if (!value) return;
    if (/^https?:\/\//i.test(value)) {
      url = new URL(value);
    } else if (/^(?:localhost|\[[a-f\d:]+\]|[\w-]+(?:\.[\w-]+)+)(?::\d+)?(?:[/?#]\S*)?$/i.test(value)) {
      url = new URL('https://' + value);
    } else {
      url = new URL('https://www.google.com/search');
      url.searchParams.set('q', value);
    }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw Error();
  } catch {
    status.textContent = 'Enter an HTTP or HTTPS address without credentials.';
    return;
  }
  navigate(url);
});

async function navigate(url, targetPosition) {
  if (!url || go.disabled) return;
  if (privateMode && url.protocol !== 'https:') {
    const message = 'Enter an HTTPS address to browse in this private session.';
    status.textContent = message;
    showScene('HTTPS required', message, true);
    return;
  }
  address.value = url.href;
  address.blur();
  status.textContent = 'Opening ' + url.hostname + '…';
  if (pageVisible) {
    holdFrame();
  } else showScene('Opening website', url.hostname);
  const request = { url, position: targetPosition };
  navigation = request;
  request.timer = setTimeout(() => {
    if (navigation === request) {
      recovery.hidden = false;
      finishNavigation(url.hostname + ' did not respond in time. A firewall or proxy may be blocking the connection. Try another address or restart OUTPOST if the browser is stuck.',
        'Connection timed out', true);
    }
  }, 20000);
  updateControls();
  try {
    await gecko.load(url.href);
    zoomDocumentReady = true;
    if (nativeZoom) await resizeSurface();
    if (navigation === request || pageVisible) canvas.focus();
  } catch {
    console.error('OUTPOST could not open the page.');
    if (navigation === request) finishNavigation('OUTPOST could not open ' + url.hostname +
      '. Try another address. If the browser is unresponsive, use the recovery controls.');
  }
}

start.addEventListener('click', async () => {
  if (gecko) { location.reload(); return; }
  start.disabled = true;
  startError.hidden = true;
  if (!crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') {
    startError.textContent = 'Open OUTPOST at its HTTPS address or use localhost to start the browser.';
    startError.hidden = false;
    start.disabled = false;
    return;
  }

  status.textContent = 'Loading the local Gecko build…';
  welcome.hidden = true;
  viewport.hidden = false;
  showScene('Starting OUTPOST', 'Loading the browser engine on this device.');
  let releaseProfile;
  try {
    let inspectionProfile, inspectionCertificate, preparedInspectionTrust = false;
    if (inspectionMode) {
      let digest;
      const file = document.querySelector('#inspection-ca').files[0];
      const useConfigured = configuredInspection && !file;
      if (useConfigured) digest = configuredInspection.fingerprint;
      else {
        if (!file || file.size > 34000) throw Error('Approve the configured authority or choose a single approved PEM certificate authority.');
        const pem = /^-----BEGIN CERTIFICATE-----\s+([A-Za-z0-9+/=\r\n]+)\s+-----END CERTIFICATE-----$/.exec((await file.text()).trim());
        if (!pem) throw Error('Choose a single approved PEM certificate authority.');
        inspectionCertificate = pem[1].replace(/[\r\n]/g, '');
        const der = Uint8Array.from(atob(inspectionCertificate), c => c.charCodeAt(0));
        digest = new Uint8Array(await crypto.subtle.digest('SHA-256', der)).toHex();
      }
      const { MemoryProfile } = await import('./inspection-memory.mjs');
      inspectionProfile = new MemoryProfile();
      const prepared = await fetch('./inspection-cert-db?sha256=' + digest, {cache:'no-store'});
      if (prepared.ok) {
        const database = new Uint8Array(await prepared.arrayBuffer());
        if (!database.length || database.length > 1024 * 1024) throw Error('Invalid prepared certificate database.');
        await inspectionProfile.writeFile('cert9.db', database);
        preparedInspectionTrust = true;
      } else if (useConfigured || prepared.status !== 404) throw Error('Could not load the approved certificate database.');
    }
    const acquired = await new Promise((resolve, reject) => {
      navigator.locks.request(profileLock, { ifAvailable: true }, lock => {
        resolve(Boolean(lock));
        if (lock) return new Promise(release => { releaseProfile = release; });
      }).catch(reject);
    });
    if (!acquired) throw Error('Close the other OUTPOST browser tab and try again.');
    if (privateMode) {
      const { MemoryProfile } = await import('./inspection-memory.mjs');
      inspectionProfile = new MemoryProfile();
    }
    const custom = privateMode ? '' : document.querySelector('#relay-url').value.trim();
    const relay = privateMode ? new URL('ws://' + location.host + '/tor-network/') :
      custom ? new URL(custom) : new URL('/network/', location.href);
    if (!custom && !privateMode) relay.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    if (custom && (relay.protocol !== 'wss:' || relay.username || relay.password || relay.hash)) {
      throw Error('Enter a secure wss:// relay URL without credentials or a fragment.');
    }
    const { Gecko } = await import('./engine/gecko-input-v7.js');
    const initial = surfaceSize();
    gecko = new Gecko({
      canvas,
      width: initial.width,
      height: initial.height,
      wispUrl: relay.href,
      print: reportEngineMessage,
      printErr: reportEngineMessage,
      wasm: { url: new URL('./engine/gecko-input-v7.wasm.zst', import.meta.url).href, compressed: true },
      profile: inspectionProfile ?? profileName(),
      privateCpuCount: privateDevice?.cpus,
      env: privateMode ? { GECKO_NOWASMJIT: '1', GECKO_DARK: '0', TZ: 'UTC' } : { GECKO_NOWASMJIT: '1' },
    });
    optimizeWheelQueue(gecko, canvas);
    await gecko.init();
    if (privateMode) await configurePrivateGecko(gecko);
    if (inspectionMode && !preparedInspectionTrust && await gecko.evalChrome('outpost:inspection-ca:' + inspectionCertificate) !== 'ok') {
      throw Error('This Gecko build could not enable inspection compatibility. The certificate was not accepted for browsing.');
    }
    watchEngine(gecko, { show: () => { recovery.hidden = false; }, hide: () => { recovery.hidden = true; } });
    sessionCookieCapability = await gecko.evalChrome('outpost:session-cookie-capability') === 'outpost-session-cookies-v1';
    if (!temporaryProfile && await hasSessionCookieSnapshot()) {
      if (!sessionCookieCapability || await gecko.evalChrome('outpost:session-cookie-restore') !== 'ok')
        throw Error('Could not restore session logins. Your saved profile has not been removed.');
      await clearSessionCookieSnapshot();
    }
    if (!temporaryProfile) await restoreTabs().catch(() => console.warn('Could not restore tabs.'));
    const savedHistory = temporaryProfile ? [] : await readBrowserHistory().catch(() => {
      console.warn('Could not read history.');
      return [];
    });
    for (const value of savedHistory) {
      try {
        const url = new URL(value);
        if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) visits.push(url);
      } catch {}
    }
    clearHistory.disabled = temporaryProfile;
    // This engine paints native page zoom at device resolution. Delay setting
    // the scale until a document exists, including for restored sessions.
    nativeZoom = true;
    let appliedScale;
    const drawSize = async () => {
      const size = surfaceSize();
      if (nativeZoom && zoomDocumentReady) {
        const scale = privateMode ? 1000 : Math.round((window.devicePixelRatio || 1) * zoom * 10);
        if (scale !== appliedScale) {
          const result = await gecko.evalChrome('outpost:zoom:' + scale);
          if (result !== 'ok') throw Error('Gecko rejected native zoom.');
          appliedScale = scale;
        }
      }
      if (size.width !== canvas.width || size.height !== canvas.height) {
        await gecko.resize(size.width, size.height);
      }
    };
    let resizePending = false;
    resizeSurface = async () => {
      resizePending = true;
      if (resizing) return;
      resizing = true;
      holdFrame();
      try {
        while (resizePending) {
          resizePending = false;
          await drawSize();
        }
      } finally {
        resizing = false;
        releaseFrame();
      }
    };
    await resizeSurface();
    const resize = () => resizeSurface().catch(() => console.error('OUTPOST could not resize the browser.'));
    new ResizeObserver(resize).observe(viewport);
    window.addEventListener('resize', resize);
    status.textContent = 'Search Google or enter an address.';
    showScene('Ready to browse', 'Search Google or enter a website address.', true);
    address.disabled = false;
    exitBrowser.disabled = false;
    if (inspectionMode) exitBrowser.textContent = 'End temporary session';
    document.querySelector('#tab-strip').hidden = false;
    updateControls();
    zoomOut.disabled = privateMode || zoom === 50;
    zoomIn.disabled = privateMode || zoom === 200;
    zoomReset.disabled = privateMode;
    if (position >= 0 && !resumingAfterRelay) navigate(stack[position], position);
    else if (resumingAfterRelay) {
      status.textContent = 'Browser restarted. Check the last action before retrying.';
      showScene('Browser restarted', 'Check whether your last action completed before opening a page or trying again.', true);
      address.value = position >= 0 ? stack[position].href : '';
      address.focus();
    }
    else address.focus();
  } catch (error) {
    console.error('OUTPOST could not start the browser.');
    if (gecko) {
      gecko.destroy();
      start.textContent = 'Reload OUTPOST';
    } else {
      releaseProfile?.();
    }
    viewport.hidden = true;
    welcome.hidden = false;
    start.disabled = false;
    const reason = error.message || 'Reload OUTPOST and try again.';
    status.textContent = reason;
    startError.textContent = reason;
    startError.hidden = false;
  }
});
if (resumingAfterRelay && relaySettingsRestored) start.click();
else if (resumingAfterRelay) {
  startError.textContent = 'Relay settings could not be restored. Check network settings before starting.';
  startError.hidden = false;
  status.textContent = startError.textContent;
  document.querySelector('#relay-url').closest('details').open = true;
} else if (directLaunch) {
  const relayField = document.querySelector('#relay-url');
  relayField.value = '';
  relayField.closest('details').hidden = true;
  if (privateMode) {
    viewport.classList.add('private-viewport');
    viewport.style.setProperty('--guest-aspect', `${privateDevice.width} / ${privateDevice.height}`);
    document.querySelector('#private-mode-label').hidden = false;
    document.querySelector('#browser-files-link').hidden = true;
    document.querySelector('#history').hidden = true;
    document.querySelector('#zoom-controls').hidden = true;
    exitBrowser.textContent = 'End session';
    document.querySelector('#welcome-title').textContent = 'Private Tor session';
    document.querySelector('#welcome-description').textContent =
      'Connect Tor Browser first and keep it open. This session starts with a fresh profile.';
    document.querySelector('#private-session-note').hidden = false;
    document.querySelector('#profile-options').hidden = true;
    document.querySelector('#restart-relay').hidden = true;
    start.textContent = 'Start Tor session';
  } else if (inspectionMode) {
    document.querySelector('#inspection-options').hidden = false;
    document.querySelector('#profile-options').hidden = true;
    document.querySelector('#restart-relay').hidden = true;
    start.textContent = 'Start and allow HTTPS inspection';
    const input = document.querySelector('#inspection-ca');
    const refreshLabel = () => {
      start.textContent = configuredInspection && !input.files.length
        ? 'Allow ' + configuredInspection.name + ' and start'
        : 'Start and allow HTTPS inspection';
    };
    input.addEventListener('change', refreshLabel);
    fetch('./inspection-authority', {cache:'no-store'}).then(async response => {
      if (!response.ok) return;
      const authority = await response.json();
      if (typeof authority.subject !== 'string' || !/^[0-9a-f]{64}$/.test(authority.fingerprint)) return;
      const name = authority.subject.split('\n').find(entry => entry.startsWith('CN='))?.slice(3) ?? authority.subject;
      configuredInspection = {...authority, name};
      const description = document.querySelector('#configured-inspection-authority');
      description.textContent = name + ' can inspect HTTPS traffic in this temporary session.';
      description.hidden = false;
      document.querySelector('#inspection-setup-help').hidden = true;
      document.querySelector('#inspection-file-options').open = false;
      refreshLabel();
    }).catch(() => {});
  } else {
    document.querySelector('#private-session-link').hidden = false;
    start.click();
  }
}
