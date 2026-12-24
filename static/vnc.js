// Must come first: fills in crypto.subtle (AES only) on plain-http pages,
// before noVNC needs it for the macOS login.
import '/static/subtle_aes_fallback.js';
import RFB from '/static/vendor/novnc/core/rfb.js';
import { PENDING_CREDENTIALS_KEY } from '/static/vnc_shared.js';

const statusEl = document.getElementById('status');
const screenEl = document.getElementById('vnc-screen');
const cadBtn = document.getElementById('cad-btn');
const reconnectBtn = document.getElementById('reconnect-btn');
const loginForm = document.getElementById('vnc-login');
const loginTitle = document.getElementById('vnc-login-title');
const usernameInput = document.getElementById('vnc-username');
const passwordInput = document.getElementById('vnc-password');

// Two URL shapes:
//   /vnc/<name>/          a host from vnc_hosts.json; relay at /vnc/<name>/ws
//   /vnc/?host=<ip>&port= any VNC server (devices page's "Open remote
//                         device"); relay at /vnc/ws?host=...&port=...
// Either can add ?devicename=... to label the page (else the configured name
// or the host), and ?username=...&password=... to sign in automatically.
const params = new URLSearchParams(location.search);
// Embedded tiles start in view-only mode on every connection.
const monitor = params.get('monitor') === '1';
if (monitor) {
  cadBtn.hidden = true;
  document.getElementById('vnc-back-link').hidden = true;
}
const pathName = decodeURIComponent(location.pathname.split('/')[2] || '');
const wsBase = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`;
let wsUrl;
if (pathName) {
  wsUrl = `${wsBase}/vnc/${encodeURIComponent(pathName)}/ws`;
} else {
  const target = new URLSearchParams({ host: params.get('host') || '' });
  if (params.get('port')) target.set('port', params.get('port'));
  wsUrl = `${wsBase}/vnc/ws?${target}`;
}
const deviceName = params.get('devicename');
const name = deviceName || pathName || params.get('host');
document.title = `Entangle - ${name}`;

let rfb = null;
let connected = false;

// Credentials, if given, come from the URL (username only matters for
// macOS) or, from the devices page's form, via sessionStorage -- which keeps
// them out of browser history. URL ones are taken out of the address bar
// right away so they aren't left on screen or in a bookmark; the browser's
// history still records the URL as it was opened, though.
let urlCredentials = null;
try {
  const handedOver = !monitor && sessionStorage.getItem(PENDING_CREDENTIALS_KEY);
  if (handedOver) {
    sessionStorage.removeItem(PENDING_CREDENTIALS_KEY);
    urlCredentials = JSON.parse(handedOver);
  }
} catch { /* storage blocked: fall back to the form */ }
if (params.has('username') || params.has('password')) {
  urlCredentials = urlCredentials || {};
  if (params.has('username')) urlCredentials.username = params.get('username');
  if (params.has('password')) urlCredentials.password = params.get('password');
  params.delete('username');
  params.delete('password');
  const query = params.toString();
  history.replaceState(null, '', location.pathname + (query ? `?${query}` : '') + location.hash);
}

// Only direct monitoring tiles have a stable target address. Never send
// credentials to the embedding page, even when it requests a reset.
const remember = document.getElementById('remember-login');
const rememberLabel = document.getElementById('remember-label');
const loginKey = monitor && !pathName ? 'entangle.monitor.' + JSON.stringify([
  params.get('host'), params.get('port') || '5900', deviceName
]) : null;
let pendingLogin = null;

function savedLogin() {
  if (!loginKey) return null;
  try {
    const login = JSON.parse(sessionStorage.getItem(loginKey));
    return login && typeof login.password === 'string' ? login : null;
  } catch { return null; }
}

function forgetLogin() {
  pendingLogin = null;
  remember.checked = false;
  if (!loginKey) return;
  try { sessionStorage.removeItem(loginKey); }
  catch { return; }
  window.parent.postMessage('entangle-monitor-forgotten', '*');
}

if (loginKey) {
  try {
    sessionStorage.getItem(loginKey);
    rememberLabel.hidden = false;
  } catch { /* storage blocked: offer normal sign-in only */ }
  window.addEventListener('message', event => {
    if (event.source === window.parent && event.data === 'entangle-forget-login') forgetLogin();
  });
}

// The dashboard shares our hostname and protocol but can run on a different port.
if (monitor && window.parent !== window) {
  window.addEventListener('message', event => {
    if (event.source !== window.parent || event.origin === 'null' || !rfb || !connected) return;
    const sender = new URL(event.origin);
    if (sender.hostname !== location.hostname || sender.protocol !== location.protocol) return;
    if (!['entangle-control-start', 'entangle-control-stop'].includes(event.data)) return;
    const enabled = event.data === 'entangle-control-start';
    rfb.viewOnly = !enabled;
    rfb.focusOnClick = enabled;
    cadBtn.hidden = cadBtn.disabled = !enabled;
    if (enabled) rfb.focus();
    else rfb.blur();
    window.parent.postMessage(enabled ? 'entangle-control-active' : 'entangle-control-stopped', event.origin);
  });
}

function setStatus(text, isError = false) {
  statusEl.textContent = text;
  statusEl.style.color = isError ? '#e88' : '';
}

function connect() {
  reconnectBtn.hidden = true;
  setStatus(`Connecting to ${name}...`);

  rfb = new RFB(screenEl, wsUrl, { shared: true, credentials: urlCredentials || savedLogin() || {} });
  rfb.scaleViewport = true;
  if (monitor) {
    rfb.viewOnly = true;
    rfb.focusOnClick = false;
    window.parent.postMessage('entangle-monitor-ready', '*');
  }
  rfb.background = '#111';

  rfb.addEventListener('connect', () => {
    connected = true;
    if (pendingLogin) {
      try { sessionStorage.setItem(loginKey, JSON.stringify(pendingLogin)); }
      catch { /* storage unavailable: continue without saving */ }
      pendingLogin = null;
    }
    if (savedLogin()) window.parent.postMessage('entangle-monitor-saved', '*');
    if (monitor) window.parent.postMessage('entangle-monitor-live', '*');
    loginForm.hidden = true;
    cadBtn.disabled = monitor;
    setStatus(name);
    statusEl.hidden = monitor;
    if (!monitor) rfb.focus();
  });

  rfb.addEventListener('desktopname', (e) => {
    if (deviceName) return;  // explicitly named: keep that
    document.title = `Entangle - ${e.detail.name}`;
    setStatus(e.detail.name);
  });

  rfb.addEventListener('credentialsrequired', (e) => {
    if (monitor) window.parent.postMessage('entangle-monitor-login', '*');
    const types = e.detail.types;
    usernameInput.hidden = !types.includes('username');
    // URL gave only some of what's needed (e.g. password without username).
    if (urlCredentials && urlCredentials.username && !usernameInput.value) {
      usernameInput.value = urlCredentials.username;
    }
    loginTitle.textContent = `Sign in to ${name}`;
    loginForm.hidden = false;
    setStatus('Waiting for credentials...');
    if (!monitor) (usernameInput.hidden ? passwordInput : usernameInput).focus();
  });

  rfb.addEventListener('securityfailure', (e) => {
    forgetLogin();
    // Wrong URL credentials: don't retry them on Reconnect, ask instead.
    urlCredentials = null;
    const reason = e.detail.reason ? `: ${e.detail.reason}` : '';
    setStatus(`Authentication failed${reason}`, true);
  });

  rfb.addEventListener('disconnect', (e) => {
    connected = false;
    if (monitor) {
      cadBtn.hidden = true;
      window.parent.postMessage('entangle-monitor-offline', '*');
    }
    pendingLogin = null;
    statusEl.hidden = false;
    cadBtn.disabled = true;
    loginForm.hidden = true;
    reconnectBtn.hidden = false;
    // A securityfailure or showFatal() already set a more specific message.
    if (!/^(Authentication failed|Error:)/.test(statusEl.textContent)) {
      setStatus(e.detail.clean ? 'Disconnected' : `Can't reach VNC server on ${name}`, true);
    }
    rfb = null;
  });
}

loginForm.addEventListener('submit', (e) => {
  e.preventDefault();
  if (!rfb) return;
  const creds = { password: passwordInput.value };
  if (!usernameInput.hidden) creds.username = usernameInput.value;
  passwordInput.value = '';
  loginForm.hidden = true;
  setStatus('Authenticating...');
  if (loginKey && remember.checked) pendingLogin = { ...creds };
  else if (loginKey) forgetLogin();
  rfb.sendCredentials(creds);
});

cadBtn.addEventListener('click', () => {
  if (rfb) {
    rfb.sendCtrlAltDel();
    rfb.focus();
  }
});

reconnectBtn.addEventListener('click', connect);

// noVNC's async auth steps don't route failures to a 'disconnect' event,
// so without this a crash there just leaves the page on "Authenticating...".
function showFatal(err) {
  const message = (err && err.message) || String(err);
  setStatus(`Error: ${message}`, true);
  reconnectBtn.hidden = false;
  if (rfb) {
    try { rfb.disconnect(); } catch { /* already torn down */ }
  }
}
window.addEventListener('unhandledrejection', (e) => showFatal(e.reason));
window.addEventListener('error', (e) => showFatal(e.error || e.message));

connect();
