import { authoritativePosition } from './playback-core.mjs?v=1.5.0';
import { OVERLAY_STYLE, PANEL_ENTRY_STYLE } from './styles.mjs?v=1.5.0';

export function splitConnectionAddress(address) {
  const url = new URL(address.includes('://') ? address : `tcp://${address}`);
  const port = url.port || ({ 'ws:': '80', 'wss:': '443' })[url.protocol] || '';
  const host = url.protocol === 'tcp:' ? url.hostname : `${url.protocol}//${url.hostname}${url.pathname}`;
  return { host, port };
}

export function formatConnectionAddress(hostInput, portInput) {
  const host = hostInput.trim();
  const port = portInput.trim();
  if (!host) throw new Error('请输入 IP 或域名');
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error('端口必须为 1-65535');
  if (/^(?:tcp|wss?):\/\//i.test(host)) {
    const url = new URL(host);
    if (!url.hostname || url.username || url.password) throw new Error('请输入有效的 IP 或域名');
    url.port = port;
    return url.toString();
  }
  if (/[\s/@?#\\]/.test(host)) throw new Error('请输入有效的 IP 或域名');
  const hostname = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${new URL(`tcp://${hostname}:${port}`).hostname}:${port}`;
}

export function parsePastedConnectionAddress(text) {
  const match = /^(\[[^\]\s]+\]|[^:\s/?#@\\]+):(\d{1,5})$/.exec(text.trim());
  if (!match) return null;
  const [, host, port] = match;
  try { formatConnectionAddress(host, port); }
  catch { return null; }
  return { host, port };
}

export function shouldShowPresence(connectionState, hasMembers, wasVisible) {
  return ['connected', 'reconnecting', 'disconnected'].includes(connectionState) && (hasMembers || wasVisible);
}

export function memberPresenceState(member, room, connected, switching) {
  if (switching) return 'switching';
  if (member.status === 'error') return 'error';
  if (connected && room.currentTrackId) {
    if (room.playing) return 'playing';
    if (room.status === 'paused') return 'paused';
  }
  return member.status || 'idle';
}

const node = (tag, className, text) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
};

const button = (className, text, action) => {
  const element = node('button', className, text);
  element.type = 'button';
  if (action) element.addEventListener('click', action);
  return element;
};

const themeAccent = (theme) => typeof theme?.accentColor === 'string' && theme.accentColor.trim()
  ? theme.accentColor.trim()
  : '#00f5d4';

const colorChannels = (color) => {
  const value = String(color || '').trim();
  const shortHex = /^#([\da-f])([\da-f])([\da-f])$/i.exec(value);
  if (shortHex) return shortHex.slice(1).map((part) => Number.parseInt(`${part}${part}`, 16));
  const hex = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})/i.exec(value);
  if (hex) return hex.slice(1).map((part) => Number.parseInt(part, 16));
  const rgb = /^rgba?\(\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)/i.exec(value);
  return rgb ? rgb.slice(1).map((part) => Math.max(0, Math.min(255, Math.round(Number(part))))) : [0, 245, 212];
};

const applyTheme = (root, ctx) => {
  const theme = ctx.getTheme?.() || {};
  const accent = themeAccent(theme);
  const channels = colorChannels(accent);
  const luminance = (channels[0] * 299 + channels[1] * 587 + channels[2] * 114) / 255000;
  root.dataset.daylight = String(!!theme.isDaylight);
  root.style.setProperty('--tl-accent', accent);
  root.style.setProperty('--home-accent-rgb', channels.join(','));
  root.style.setProperty('--tl-on-accent', luminance > .58 ? '#17171a' : '#ffffff');
};

const initials = (name) => Array.from(String(name || '听')).slice(0, 1).join('').toUpperCase();
const avatarClass = (avatar) => /^default:(?:signal|rose|mono|mint)$/.test(avatar || '') ? avatar.replace(':', '-') : '';

function renderAvatar(element, avatar, name) {
  element.replaceChildren();
  element.classList.remove('default-signal', 'default-rose', 'default-mono', 'default-mint');
  const preset = avatarClass(avatar || 'default:signal');
  if (preset) element.classList.add(preset);
  if (/^(?:https:\/\/|data:image\/(?:png|jpeg|webp);base64,)/i.test(avatar || '')) {
    const image = document.createElement('img');
    image.src = avatar;
    image.alt = '';
    element.append(image);
  } else {
    element.append(node('span', '', initials(name)));
  }
}

function memberStatusText(state) {
  const labels = {
    idle: '在线', loading: '正在加载', ready: '已准备', playing: '正在播放', paused: '已暂停',
    seeking: '正在定位', switching: '正在切歌', buffering: '正在缓冲', waiting: '等待对方', error: '播放异常',
  };
  return labels[state] || '在线';
}

export function renderPresenceStatus(label, outgoing, text, animate) {
  const previous = label.textContent;
  if (previous === text) return;
  for (const element of [label, outgoing]) {
    for (const animation of element.getAnimations()) animation.cancel();
  }
  label.textContent = text;
  if (!animate) return;
  outgoing.textContent = previous;
  const options = { duration: 260, easing: 'cubic-bezier(.22,1,.36,1)' };
  outgoing.animate([
    { opacity: 1, transform: 'translateY(0)' }, { opacity: 0, transform: 'translateY(-5px)' },
  ], options);
  label.animate([
    { opacity: 0, transform: 'translateY(5px)' }, { opacity: 1, transform: 'translateY(0)' },
  ], options);
}

export function mountTogetherOverlay(folium, bridge, container, ctx, controller) {
  const style = node('style', '', OVERLAY_STYLE);
  const root = node('div', 'together-overlay-root');
  root.innerHTML = `
    <div class="together-control" data-role="control">
      <div class="together-switch-notice" data-role="switch-notice" role="status" aria-live="polite" hidden><i aria-hidden="true"></i>正在切歌</div>
      <div class="together-modal-mask" data-role="menu" aria-hidden="true">
        <section class="together-panel" data-role="panel" role="dialog" aria-modal="false" aria-labelledby="together-panel-title">
          <header class="together-panel-head"><div><h2 id="together-panel-title">一起听</h2><p>双人联机大厅</p></div><button class="together-icon-btn" data-action="close-menu" type="button" title="关闭" aria-label="关闭">×</button></header>
          <div class="together-message" data-role="message" aria-live="polite"></div>
          <div class="together-lobby-view" data-view="lobby">
            <section class="together-section together-profile-section">
              <div class="together-section-head"><h3>我的联机资料</h3></div>
              <div class="together-profile-summary"><div class="together-profile-avatar default-signal" data-role="profile-avatar" role="img" aria-label="账号头像"></div><div class="together-profile-copy"><strong data-role="profile-name"></strong><p>自动同步 Folia 账号 · 网易云优先，其次 QQ</p></div></div>
            </section>
            <section class="together-section together-create-section">
              <div class="together-section-head"><div><h3>创建一起听世界</h3><p>在本机开启一个双人同步服务器</p></div></div>
              <div class="together-form-row"><label><span>服务器名称</span><input data-role="create-name" maxlength="64" value="我的 Folia"></label><label><span>TCP 监听端口</span><input data-role="create-port" inputmode="numeric" value="17861"></label><button class="together-primary-btn" data-action="create" type="button">创建</button></div>
            </section>
            <section class="together-section together-discover-section">
              <div class="together-section-head"><div><h3>局域网服务器</h3><p>点击房间填入地址，不会自动加入</p></div><button class="together-secondary-btn" data-action="discover" type="button">刷新</button></div>
              <div class="together-list" data-role="lan-list"><div class="together-empty">点击刷新查找附近服务器</div></div>
            </section>
            <section class="together-section together-connect-section">
              <div class="together-section-head"><div><h3>直接连接</h3><p>可粘贴完整地址；授权码需手动填写</p></div></div>
              <div class="together-connect-grid"><label><span>IP / 域名</span><input data-role="address-host" placeholder="192.168.1.20" spellcheck="false"></label><label><span>端口</span><input data-role="address-port" inputmode="numeric" maxlength="5" placeholder="17861"></label><label class="together-connect-auth"><span>6 位授权码</span><input data-role="auth" inputmode="numeric" autocomplete="off" maxlength="6" placeholder="请输入房主提供的授权码"></label></div>
              <div class="together-action-row"><button class="together-primary-btn" data-action="connect" type="button">加入服务器</button><button class="together-secondary-btn" data-action="save-address" type="button">保存地址</button></div>
            </section>
            <section class="together-section together-saved-section">
              <div class="together-section-head"><div><h3>已保存服务器</h3><p>只保存地址，不保存授权码</p></div></div>
              <div class="together-list" data-role="saved-list"><div class="together-empty">尚未保存服务器</div></div>
            </section>
          </div>
          <div class="together-room-view" data-view="room" hidden>
            <section class="together-room-summary"><div><h3 data-role="room-name">一起听服务器</h3><p data-role="room-state">0/2 · idle</p></div><div class="together-room-meta"><span class="together-network-quality" data-role="quality" data-quality="measuring"><i></i><span data-role="quality-text">检测线路</span></span><div class="together-members" data-role="members-label">等待成员</div></div></section>
            <section class="together-host-info" data-role="host" hidden><div class="together-host-details"><span>TCP 一起听服务器已开启 · 加入均需授权码</span><code data-role="host-address"></code><small>FRP 必须使用 type=tcp</small></div><div class="together-host-code"><span>授权码</span><strong data-role="host-code">------</strong></div><div class="together-host-actions"><button class="together-secondary-btn" data-action="copy-address" type="button">复制地址</button><button class="together-secondary-btn" data-action="copy-code" type="button">复制授权码</button></div></section>
            <section class="together-now-playing"><div class="together-now-copy"><span>当前同步状态</span><h3 data-role="track-title">未播放</h3><p data-role="track-artist"></p></div><div class="together-room-progress"><i data-role="progress"></i></div></section>
            <div class="together-room-footer"><span>断线后将自动重连并获取最新状态</span><button class="together-danger-btn" data-action="leave" type="button">断开连接</button></div>
          </div>
        </section>
      </div>
    <section class="together-presence-space" data-role="presence" inert aria-hidden="true" aria-label="一起听成员空间">
      <div class="together-presence-pair">
        <article class="together-presence-member" data-presence-slot="0"><button class="together-presence-avatar together-presence-avatar-editable default-signal" data-role="presence-avatar" type="button" title="更换我的头像" aria-label="更换我的头像"></button><strong data-role="presence-name">等待成员</strong><small><span class="together-presence-status-stack"><span data-role="presence-status">连接中</span><span data-role="presence-status-outgoing" aria-hidden="true"></span></span></small><p class="together-expression" data-role="presence-expression" hidden></p></article>
        <div class="together-presence-link" aria-hidden="true"><i></i><span>♪</span></div>
        <article class="together-presence-member" data-presence-slot="1"><div class="together-presence-avatar default-mono" data-role="presence-avatar"></div><strong data-role="presence-name">等待好友</strong><small><span class="together-presence-status-stack"><span data-role="presence-status">未连接</span><span data-role="presence-status-outgoing" aria-hidden="true"></span></span></small><p class="together-expression" data-role="presence-expression" hidden></p></article>
      </div>
      <div class="together-expression-controls" data-role="chat"><button class="together-expression-toggle" data-action="chat-toggle" type="button" aria-expanded="true" title="收起聊天输入" aria-label="收起聊天输入"><span data-icon="chat-toggle"></span></button><form class="together-expression-form" data-role="chat-form"><input data-role="chat-input" maxlength="50" autocomplete="off" placeholder="分享此刻感受…" aria-label="发送一句感受"><button type="submit" title="发送" aria-label="发送"><span data-icon="send">发送</span></button></form></div>
    </section>
    </div>`;
  const presencePlaceholder = root.querySelector('[data-role=presence]');
  const presenceState = controller.presenceState ||= { element: presencePlaceholder, avatarKeys: [] };
  if (presenceState.element !== presencePlaceholder) presencePlaceholder.replaceWith(presenceState.element);
  container.append(style, root);

  const paintTheme = () => applyTheme(root, ctx);
  const unsubscribeView = bridge.subscribe(() => {
    root.dataset.subdued = String(['home', 'search', 'library', 'lattice'].includes(bridge.view));
  });
  const unsubscribeTheme = ctx.onChange?.(paintTheme) || (() => {});
  paintTheme();

  const control = root.querySelector('[data-role=control]');
  const menu = root.querySelector('[data-role=menu]');
  const q = (selector) => root.querySelector(selector) || controller.panelHost?.querySelector(selector) || null;
  const qa = (selector) => [
    ...root.querySelectorAll(selector),
    ...(controller.panelHost?.querySelectorAll(selector) || []),
  ];
  let profileAvatarKey = '';
  const memberAvatarKeys = presenceState.avatarKeys;
  const presenceListeners = new AbortController();
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let rooms = [];
  let busy = false;
  let menuOpen = false;
  let chatExpanded = !q('[data-role=chat]').classList.contains('is-collapsed');
  let lastMessageKey = '';
  let messageAudioContext = null;
  let displayedTrack = null;
  let displayedPosition = 0;
  let displayedSession = '';

  const setMenuOpen = (open) => {
    if (menu.classList.contains('is-native-panel')) return;
    menuOpen = !!open;
    control.classList.toggle('open', menuOpen);
    menu.setAttribute('aria-hidden', String(!menuOpen));
  };
  const attachPanel = (host) => {
    if (!host?.isConnected) return;
    menuOpen = false;
    control.classList.remove('open');
    menu.classList.add('is-native-panel');
    menu.setAttribute('aria-hidden', 'false');
    controller.panelHost = host;
    host.append(menu);
  };
  const detachPanel = (host) => {
    if (controller.panelHost !== host) return;
    menu.classList.remove('is-native-panel');
    menu.setAttribute('aria-hidden', 'true');
    control.prepend(menu);
    controller.panelHost = null;
  };
  controller.attachPanel = attachPanel;
  controller.detachPanel = detachPanel;
  controller.open = () => {
    if (!controller.nativePanel) setMenuOpen(true);
    else controller.pending = true;
  };
  if (controller.panelHost) attachPanel(controller.panelHost);
  if (controller.pending) {
    controller.pending = false;
    if (!controller.nativePanel) setMenuOpen(true);
  }

  const showMessage = (message = '', kind = '') => {
    q('[data-role=message]').textContent = message;
    q('[data-role=message]').dataset.kind = kind;
  };

  const run = async (action) => {
    if (busy) return;
    busy = true;
    q('[data-role=panel]').classList.add('is-busy');
    qa('[data-role=panel] button').forEach((item) => { item.disabled = true; });
    try {
      await action();
      showMessage();
    } catch (error) {
      showMessage(error instanceof Error ? error.message : String(error), 'error');
    } finally {
      busy = false;
      q('[data-role=panel]').classList.remove('is-busy');
      qa('[data-role=panel] button').forEach((item) => { item.disabled = false; });
      render();
    }
  };

  const makeServerRow = (item, onSelect, deletable = false) => {
    const row = button(deletable ? 'together-saved-row' : 'together-server-row');
    const copy = node('span');
    copy.append(node('strong', '', item.name || '一起听服务器'), node('small', '', `${item.address}${item.latencyMs != null ? ` · ${item.latencyMs}ms` : ''}`));
    row.append(copy, node('em', '', item.members != null ? `${item.members}/2` : (item.lastStatus || '')));
    row.addEventListener('click', onSelect);
    if (!deletable) return row;
    const wrap = node('div', 'together-saved-wrap');
    const remove = button('together-remove-btn', '×', (event) => {
      event.stopPropagation();
      run(async () => {
        await bridge.call('deleteServer', item.id);
        bridge.status.savedServers = await bridge.call('listSaved');
      });
    });
    remove.title = '删除';
    remove.setAttribute('aria-label', `删除 ${item.name || item.address}`);
    wrap.append(row, remove);
    return wrap;
  };

  const renderMember = (slot, member, fallback, room, connected, switching) => {
    const target = q(`[data-presence-slot="${slot}"]`);
    const previousState = target.dataset.memberState;
    const state = member ? memberPresenceState(member, room, connected, switching) : (slot ? 'offline' : 'connecting');
    target.dataset.memberState = state;
    const avatar = member?.avatar || (slot ? 'default:mono' : 'default:signal');
    const name = member?.name || fallback;
    const avatarKey = JSON.stringify([avatar, avatarClass(avatar) ? initials(name) : '']);
    if (memberAvatarKeys[slot] !== avatarKey) {
      memberAvatarKeys[slot] = avatarKey;
      renderAvatar(target.querySelector('[data-role=presence-avatar]'), avatar, name);
    }
    target.querySelector('[data-role=presence-name]').textContent = member?.name || fallback;
    const statusLabel = target.querySelector('[data-role=presence-status]');
    const statusText = member
      ? memberStatusText(state)
      : (slot ? '未连接' : '连接中');
    const outgoing = target.querySelector('[data-role=presence-status-outgoing]');
    renderPresenceStatus(statusLabel, outgoing, statusText,
      !!previousState && !reducedMotion.matches && q('[data-role=presence]').classList.contains('is-visible'));
    const expression = target.querySelector('[data-role=presence-expression]');
    const active = member?.expression && Number(member.expression.expiresAt) > Date.now();
    expression.hidden = !active;
    const key = active ? `${member.senderId}:${member.expression.time}:${member.expression.text}` : '';
    if (active && expression.dataset.expressionKey !== key) {
      expression.textContent = member.expression.text;
      expression.dataset.expressionKey = key;
      expression.classList.toggle('is-peer-expression', member.senderId !== bridge.status.clientId);
      expression.style.setProperty('--together-expression-duration', `${Math.max(1200, Number(member.expression.expiresAt) - Date.now())}ms`);
    } else if (!active) {
      expression.textContent = '';
      expression.dataset.expressionKey = '';
      expression.classList.remove('is-peer-expression');
      expression.style.removeProperty('--together-expression-duration');
    }
  };

  const playMessageTone = () => {
    try {
      const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextCtor) return;
      if (!messageAudioContext) messageAudioContext = new AudioContextCtor();
      const now = messageAudioContext.currentTime;
      const oscillator = messageAudioContext.createOscillator();
      const gain = messageAudioContext.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.setValueAtTime(560, now);
      oscillator.frequency.exponentialRampToValueAtTime(430, now + .16);
      gain.gain.setValueAtTime(.0001, now);
      gain.gain.exponentialRampToValueAtTime(.035, now + .018);
      gain.gain.exponentialRampToValueAtTime(.0001, now + .18);
      oscillator.connect(gain);
      gain.connect(messageAudioContext.destination);
      oscillator.start(now);
      oscillator.stop(now + .2);
    } catch (_) { }
  };

  const render = () => {
    const status = bridge.status || {};
    const connected = status.connectionState === 'connected';
    const room = bridge.room || status.room || {};
    const switching = connected && bridge.session.isSwitching();
    q('[data-role=switch-notice]').hidden = !switching;
    q('[data-view=lobby]').hidden = connected || status.connectionState === 'reconnecting';
    q('[data-view=room]').hidden = !connected && status.connectionState !== 'reconnecting';

    const profile = status.profile || { name: 'Folia 听众', avatar: 'default:signal' };
    const profileName = q('[data-role=profile-name]');
    profileName.textContent = profile.name || 'Folia 听众';
    const avatarKey = JSON.stringify([profile.avatar, profile.name]);
    // Keep the image node across status refreshes; account changes still refresh it.
    if (avatarKey !== profileAvatarKey) {
      profileAvatarKey = avatarKey;
      renderAvatar(q('[data-role=profile-avatar]'), profile.avatar || 'default:signal', profile.name);
    }

    const saved = status.savedServers || [];
    q('[data-role=saved-list]').replaceChildren(...(saved.length ? saved.map((item) => makeServerRow(item, () => {
      try { fillAddress(splitConnectionAddress(item.address), item.id); }
      catch { showMessage('保存的地址格式无效，请手动填写', 'error'); }
    }, true)) : [node('div', 'together-empty', '尚未保存服务器')]));
    q('[data-role=lan-list]').replaceChildren(...(rooms.length ? rooms.map((item) => makeServerRow(item, () => {
      fillAddress(item);
    })) : [node('div', 'together-empty', '未发现局域网服务器')]));

    const presence = q('[data-role=presence]');
    const presenceVisible = shouldShowPresence(status.connectionState, !!room.members?.length, presence.classList.contains('is-visible'));
    if (presenceVisible && room.members?.length) {
      const members = [...room.members].sort((a, b) => a.senderId === status.clientId ? -1 : b.senderId === status.clientId ? 1 : 0);
      renderMember(0, members[0], '等待成员', room, connected, switching);
      renderMember(1, members[1], '等待好友', room, connected, switching);
    }
    presence.classList.toggle('is-visible', presenceVisible);
    presence.inert = !presenceVisible;
    presence.setAttribute('aria-hidden', String(!presenceVisible));
    presence.dataset.connectionState = status.connectionState || 'idle';
    presence.dataset.playbackState = room.transition && room.transition.phase !== 'go' ? 'waiting' : (room.playing ? 'playing' : 'paused');
    if (!connected && status.connectionState !== 'reconnecting') return;

    q('[data-role=room-name]').textContent = room.name || '一起听服务器';
    q('[data-role=room-state]').textContent = `${room.members?.length || 0}/2 · ${room.status || 'idle'}`;
    q('[data-role=quality-text]').textContent = `${status.transport?.label || '连接线路'}${status.latencyMs ? ` · ${Math.round(status.latencyMs)}ms` : ''} · ${status.transport?.qualityLabel || '检测中'}`;
    q('[data-role=quality]').dataset.quality = status.transport?.quality || 'measuring';
    q('[data-role=members-label]').textContent = (room.members || []).map((member) => member.name).join(' · ') || '等待成员';
    const host = status.hosting && status.host ? status.host : null;
    q('[data-role=host]').hidden = !host;
    if (host) {
      q('[data-role=host-address]').textContent = host.connectionAddresses?.[0] || host.localAddress || '';
      q('[data-role=host-code]').textContent = host.authorizationCode || '------';
    }
    const sessionKey = `${room.serverId || ''}:${room.sessionEpoch || ''}`;
    if (displayedSession !== sessionKey) {
      displayedSession = sessionKey;
      displayedTrack = null;
      displayedPosition = 0;
    }
    // Keep the panel on the last committed track until the GO operation has applied locally.
    if (!switching) {
      displayedTrack = room.queue && room.currentIndex >= 0 ? room.queue[room.currentIndex] : null;
      displayedPosition = authoritativePosition(room);
    }
    q('[data-role=track-title]').textContent = displayedTrack?.name || '未播放';
    let trackDetail = displayedTrack?.artist || '';
    if (!displayedTrack) {
      if (switching) trackDetail = '正在同步曲目…';
      else if (connected && !bridge.session.isWaitingForFirstTrack()) trackDetail = '好友加入后即可开始一起听。';
    }
    q('[data-role=track-artist]').textContent = trackDetail;
    q('[data-role=progress]').style.width = `${displayedTrack?.duration ? Math.min(100, displayedPosition / displayedTrack.duration * 100) : 0}%`;
    const message = bridge.lastMessage;
    const messageKey = message ? `${message.operationId}:${message.userId}:${message.time}` : '';
    if (messageKey && messageKey !== lastMessageKey) {
      lastMessageKey = messageKey;
      if (message.userId && message.userId !== status.clientId) playMessageTone();
    }
  };

  q('[data-action=close-menu]').addEventListener('click', () => setMenuOpen(false));
  const addressHost = q('[data-role=address-host]');
  const addressPort = q('[data-role=address-port]');
  const auth = q('[data-role=auth]');
  let savedServerId;
  const fillAddress = ({ host, port }, id) => {
    addressHost.value = host;
    addressPort.value = port;
    savedServerId = id;
    auth.value = '';
    showMessage();
    auth.focus();
  };
  for (const input of [addressHost, addressPort]) {
    input.addEventListener('input', () => {
      savedServerId = undefined;
      auth.value = '';
    });
    input.addEventListener('paste', (event) => {
      const target = parsePastedConnectionAddress(event.clipboardData?.getData('text/plain') || '');
      if (!target) return;
      event.preventDefault();
      fillAddress(target);
    });
  }
  const readAddress = () => formatConnectionAddress(addressHost.value, addressPort.value);
  auth.addEventListener('input', () => { auth.value = auth.value.replace(/\D/g, '').slice(0, 6); });
  q('[data-action=connect]').addEventListener('click', () => run(async () => {
    const target = readAddress();
    if (!/^\d{6}$/.test(auth.value)) throw new Error('请输入服务器显示的 6 位授权码');
    bridge.status = await bridge.call('connect', target, { authorizationCode: auth.value, savedServerId });
    auth.value = '';
  }));
  q('[data-action=create]').addEventListener('click', () => run(async () => {
    bridge.status = await bridge.call('createRoom', { name: q('[data-role=create-name]').value.trim(), port: q('[data-role=create-port]').value.trim() });
  }));
  q('[data-action=leave]').addEventListener('click', () => run(async () => {
    bridge.status = await bridge.call('leave', { stopHost: !!bridge.status.hosting });
  }));
  q('[data-action=discover]').addEventListener('click', () => run(async () => { rooms = await bridge.call('discover'); }));
  q('[data-action=save-address]').addEventListener('click', () => run(async () => {
    const value = readAddress();
    await bridge.call('saveServer', { name: value, address: value });
    bridge.status.savedServers = await bridge.call('listSaved');
  }));
  q('[data-presence-slot="0"] [data-role=presence-avatar]').disabled = true;
  q('[data-action=copy-address]').addEventListener('click', () => run(async () => {
    await navigator.clipboard.writeText(q('[data-role=host-address]').textContent);
    showMessage('地址已复制', 'ok');
  }));
  q('[data-action=copy-code]').addEventListener('click', () => run(async () => {
    await navigator.clipboard.writeText(q('[data-role=host-code]').textContent);
    showMessage('授权码已复制', 'ok');
  }));
  q('[data-role=chat-form]').addEventListener('submit', (event) => {
    event.preventDefault();
    const input = q('[data-role=chat-input]');
    const text = Array.from(input.value.trim()).slice(0, 50).join('');
    if (!text) return;
    run(async () => {
      await bridge.send('MESSAGE_SEND', { text, time: Date.now() });
      input.value = '';
    });
  }, { signal: presenceListeners.signal });
  q('[data-action=chat-toggle]').addEventListener('click', (event) => {
    chatExpanded = !chatExpanded;
    q('[data-role=chat]').classList.toggle('is-collapsed', !chatExpanded);
    event.currentTarget.setAttribute('aria-expanded', String(chatExpanded));
    event.currentTarget.setAttribute('aria-label', chatExpanded ? '收起聊天输入' : '展开聊天输入');
    event.currentTarget.setAttribute('title', chatExpanded ? '收起聊天输入' : '展开聊天输入');
    if (chatExpanded) q('[data-role=chat-input]').focus();
  }, { signal: presenceListeners.signal });

  Promise.all([
    ['send', q('[data-icon=send]'), 13],
    ['chevron-up', q('[data-icon=chat-toggle]'), 14],
  ].map(async ([name, target, size]) => {
    const icon = await folium.ui.icon(name, { size, strokeWidth: 1.8 });
    if (icon && target.isConnected) target.replaceChildren(icon);
  })).catch(() => {});

  const onWindowPointerDown = (event) => {
    if (!menuOpen || event.composedPath().includes(q('[data-role=control]'))) return;
    setMenuOpen(false);
  };
  const onWindowKeyDown = (event) => {
    if (event.key === 'Escape' && menuOpen) setMenuOpen(false);
  };
  window.addEventListener('pointerdown', onWindowPointerDown);
  window.addEventListener('keydown', onWindowKeyDown);
  const unsubscribe = bridge.subscribe(render);
  ctx.every(1000, () => {
    bridge.correctProgress();
    render();
  });
  render();

  return () => {
    if (controller.panelHost) detachPanel(controller.panelHost);
    controller.open = () => { controller.pending = true; };
    controller.attachPanel = (host) => { controller.panelHost = host; };
    controller.detachPanel = (host) => { if (controller.panelHost === host) controller.panelHost = null; };
    window.removeEventListener('pointerdown', onWindowPointerDown);
    window.removeEventListener('keydown', onWindowKeyDown);
    if (messageAudioContext) messageAudioContext.close().catch(() => {});
    presenceListeners.abort();
    unsubscribeTheme();
    unsubscribeView();
    unsubscribe();
    root.remove();
    style.remove();
  };
}

export function mountTogetherPanelEntry(folium, bridge, container, ctx, controller) {
  const style = node('style', '', `${OVERLAY_STYLE}\n${PANEL_ENTRY_STYLE}`);
  const root = node('section', 'together-overlay-root together-native-root');
  container.append(style, root);

  const paintTheme = () => applyTheme(root, ctx);
  const unsubscribeTheme = ctx.onChange?.(paintTheme) || (() => {});
  paintTheme();
  controller.attachPanel(root);
  controller.pending = false;
  return () => {
    controller.detachPanel(root);
    unsubscribeTheme();
    root.remove();
    style.remove();
  };
}
