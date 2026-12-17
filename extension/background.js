// ── WebSocket Connection ──

const DEFAULT_URL = 'ws://127.0.0.1:9800';

let ws = null;
let connected = false;
let reconnectDelay = 1000;
let reconnectTimer = null;
let heartbeatTimer = null;
const pending = new Map();
let bridgeInfo = {};
let msgCounter = 0;

function msgId() {
  return `msg_${Date.now()}_${++msgCounter}`;
}

async function getServerUrl() {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      const data = await chrome.storage.local.get('serverUrl');
      return data.serverUrl || DEFAULT_URL;
    }
  } catch (e) {}
  return DEFAULT_URL;
}

async function ensureConnected(timeoutMs = 8000) {
  if (ws && ws.readyState === WebSocket.OPEN) return true;
  connect();

  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (ws && ws.readyState === WebSocket.OPEN) return true;
    await new Promise(r => setTimeout(r, 200));
  }

  console.error('[WB] Failed to connect to bridge after timeout');
  return false;
}

async function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  
  const url = await getServerUrl();
  // Another call may have opened a socket while we were reading storage
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  rejectPending({ message: 'Disconnected' }); // anything still waiting belongs to the old socket
  console.log(`[WB] Connecting to ${url.split('?')[0]}`); // the query holds the token
  
  try { 
    ws = new WebSocket(url); 
  } catch (e) { 
    console.error('[WB] Failed to create WebSocket:', e.message);
    scheduleReconnect(); 
    return; 
  }
  // Events of a replaced socket must not touch the state of the new one
  const sock = ws;

  ws.onopen = () => {
    console.log('[WB] Connected to bridge');
    connected = true;
    
    // Clear all old timers first
    clearInterval(heartbeatTimer);
    clearTimeout(reconnectTimer);
    
    reconnectDelay = 1000;
    
    // Set heartbeat timer baru
    heartbeatTimer = setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        sendBridge({ type: 'ping' })
          .then(r => console.log('[WB] Ping OK'))
          .catch(err => console.error('[WB] Ping failed:', err));
      }
    }, 15000);
    
    // Send initial info request with error handling
    sendBridge({ type: 'get_info' })
      .then(r => {
        if (r && r.payload) {
          bridgeInfo = r.payload || r;
          console.log('[WB] Received server info:', bridgeInfo.version, bridgeInfo.workspace);
          
          if (bridgeInfo.workspace) {
            chrome.storage.local.set({ workspacePath: bridgeInfo.workspace });
          }
          broadcastStatus();
        }
      })
      .catch(err => console.error('[WB] Failed to get_info:', err));
  };

  ws.onmessage = (event) => {
    try { 
      const msg = JSON.parse(event.data); 
      
      if (msg.type === 'welcome') {
        bridgeInfo = msg.payload || {};
        if (bridgeInfo.workspace) {
          chrome.storage.local.set({ workspacePath: bridgeInfo.workspace });
        }
        broadcastStatus();
        return;
      }
      
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject, timeout } = pending.get(msg.id);
        clearTimeout(timeout);
        pending.delete(msg.id);
        
        console.log(`[WB] Response for ${msg.id}:`, msg.type);
        
        if (msg.type === 'error') {
          console.warn('[WB] Error response:', msg.payload.message);
          reject({ message: msg.payload.message, code: msg.payload.code });
        } else {
          resolve(msg);
        }
      }
    } catch (e) {
      console.error('[WB] Failed to parse message:', e.message, 'data:', event.data.substring(0, 200));
    }
  };

  ws.onclose = (event) => {
    if (sock !== ws) return;
    console.warn(`[WB] Connection closed: ${event.code} - ${event.reason || ''}`);
    connected = false;
    clearInterval(heartbeatTimer);
    clearTimeout(reconnectTimer);
    rejectPending({ message: 'Disconnected', code: event.code, reason: event.reason });
    broadcastStatus();
    scheduleReconnect();
  };

  ws.onerror = (error) => {
    if (sock !== ws) return;
    console.error('[WB] WebSocket error:', error.message || error);
    connected = false;
    clearInterval(heartbeatTimer);
    clearTimeout(reconnectTimer);
    rejectPending({ message: 'WebSocket error', code: error?.code });
    broadcastStatus();
    scheduleReconnect();
  };
}

function rejectPending(reason) {
  for (const { reject, timeout } of pending.values()) {
    clearTimeout(timeout);
    reject(reason);
  }
  pending.clear();
}

function scheduleReconnect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  
  clearTimeout(reconnectTimer);
  const delay = Math.min(reconnectDelay, 10000);
  console.log(`[WB] Scheduling reconnect in ${delay}ms`);
  reconnectTimer = setTimeout(() => { 
    reconnectDelay = Math.min(reconnectDelay * 2, 10000); 
    connect(); 
  }, delay);
}

async function sendBridge(msg) {
  await ensureConnected();
  
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) { 
      console.warn('[WB] Not connected, rejecting');
      reject({ message: 'Not connected' }); 
      return; 
    }
    
    const id = msg.id || msgId();
    msg.id = id;
    
    // run_command may legally run up to 120 s on the server; don't give up before it does
    // below 1000 means seconds, as in server.js
    const asked = Math.max(parseInt(msg.payload?.timeout) || 0, 0) || 30000;
    const cmdTimeout = msg.type === 'run_command' ? Math.min(asked < 1000 ? asked * 1000 : asked, 120000) : 0;
    const timeout = setTimeout(() => { 
      console.warn(`[WB] Request ${id} timed out`);
      pending.delete(id);
      reject({ message: 'Timeout', id }); 
    }, Math.max(30000, cmdTimeout + 5000));
    
    pending.set(id, { resolve, reject, timeout });
    
    try {
      ws.send(JSON.stringify(msg));
      console.log(`[WB] Sent request ${id}`);
    } catch (e) {
      clearTimeout(timeout);
      pending.delete(id);
      reject({ message: 'Failed to send', error: e.message });
    }
  });
}

function broadcastStatus() {
  chrome.tabs.query({}, (tabs) => {
    const status = { 
      type: 'wb_status', 
      connected, 
      workspace: bridgeInfo.workspace, 
      unrestricted: Boolean(bridgeInfo.unrestricted)
    };
    
    for (const tab of tabs) {
      if (tab.id && tab.id > 0) {
        try { 
          chrome.tabs.sendMessage(tab.id, status).catch(err => console.error('[WB] Failed to broadcast:', err)); 
        } catch (_) {} 
      }
    }
  });
}

// ── Message handler from content scripts ──

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  try {
    if (msg.type === 'wb_getStatus') {
      sendResponse({ 
        connected, 
        workspace: bridgeInfo.workspace, 
        unrestricted: Boolean(bridgeInfo.unrestricted), 
        version: bridgeInfo.version
      });
      return false;
    }
    
    if (msg.type === 'wb_reconnect') {
      reconnectDelay = 1000;
      connect();
      sendResponse({ ok: true });
      return false;
    }
    
    if (msg.type === 'wb_call') {
      const { command, params } = msg;
      
      try {
        console.log(`[WB] Calling ${command} with params`, params);
        
        sendBridge({ type: command, payload: params || {} })
          .then(r => {
            const result = r.payload || r;
            
            // Update bridge info if relevant
            if (command === 'set_unrestricted') {
              bridgeInfo.unrestricted = result.unrestricted;
              broadcastStatus();
            } else if (command === 'set_workspace' && result.workspace) {
              bridgeInfo.workspace = result.workspace;
              broadcastStatus();
            }
            
            sendResponse({ success: true, result });
          })
          .catch(e => {
            console.error(`[WB] ${command} failed:`, e.message);
            sendResponse({ success: false, error: e.message || String(e) });
          });
        return true;
      } catch (e) {
        console.error('[WB] Error processing message:', e);
        sendResponse({ success: false, error: e.message || String(e) });
        return true;
      }
    }
  } catch (e) {
    console.error('[WB] Unexpected error in onMessage:', e);
  }
  return false;
});

chrome.storage.onChanged.addListener((changes) => {
  if (changes.serverUrl) { 
    console.log('[WB] Server URL changed, reconnecting...');
    if (ws) ws.close();
    reconnectDelay = 1000;
    connect(); 
  }
});

// Initial connection with logging
connect();
