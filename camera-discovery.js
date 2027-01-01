const os = require('os');
const net = require('net');
const dgram = require('dgram');
const crypto = require('crypto');

const MAX_SCAN_IPS = 1024;
const DEFAULT_PORTS = [554];

function ipToInt(ip) {
  const parts = String(ip || '').trim().split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    num = (num * 256) + n;
  }
  return num >>> 0;
}

function intToIp(num) {
  const n = num >>> 0;
  return [
    (n >>> 24) & 255,
    (n >>> 16) & 255,
    (n >>> 8) & 255,
    n & 255
  ].join('.');
}

function netmaskToPrefix(netmask) {
  const m = ipToInt(netmask);
  if (m === null) return 24;
  let bits = 0;
  for (let i = 31; i >= 0; i--) {
    if ((m & (1 << i)) !== 0) bits++;
    else break;
  }
  return bits;
}

function isVirtualOrVpnAdapter(name, ip) {
  const n = String(name || '').toLowerCase();
  if (/(tailscale|zerotier|wireguard|vethernet|vmware|virtualbox|vbox|docker|wsl|hamachi|openvpn|radmin|loopback|hyper-v|tun|tap)/.test(n)) {
    return true;
  }
  const s = String(ip || '');
  // Skip APIPA / Link-Local (169.254.x.x) and CGNAT Tailscale (100.64.0.0/10)
  if (s.startsWith('169.254.')) return true;
  const parts = s.split('.').map(Number);
  if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  return false;
}

function scoreSubnetPriority(item) {
  let score = 0;
  const n = String(item.name || '').toLowerCase();
  const ip = String(item.ip || '');
  if (ip.startsWith('192.168.')) score += 30;
  else if (ip.startsWith('10.')) score += 20;
  else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) score += 15;
  if (/(ethernet|lan|local area)/.test(n)) score += 10;
  else if (/(wi-fi|wifi|wlan)/.test(n)) score += 5;
  return score;
}

function getLocalSubnets() {
  const ifaces = os.networkInterfaces();
  const out = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!Array.isArray(addrs)) continue;
    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (isVirtualOrVpnAdapter(name, addr.address)) continue;
      const ipInt = ipToInt(addr.address);
      const maskInt = ipToInt(addr.netmask);
      if (ipInt === null || maskInt === null) continue;
      const prefix = netmaskToPrefix(addr.netmask);
      const networkInt = (ipInt & maskInt) >>> 0;
      const broadcastInt = (networkInt | (~maskInt >>> 0)) >>> 0;
      const firstHost = prefix <= 30 ? (networkInt + 1) >>> 0 : networkInt;
      const lastHost = prefix <= 30 ? (broadcastInt - 1) >>> 0 : broadcastInt;
      const totalHosts = lastHost >= firstHost ? (lastHost - firstHost + 1) : 1;
      // Cap suggested scan range to /24 around host IP if local mask is wider than /22
      let scanStart = firstHost;
      let scanEnd = lastHost;
      if (totalHosts > MAX_SCAN_IPS) {
        const slash24Net = (ipInt & 0xFFFFFF00) >>> 0;
        scanStart = (slash24Net + 1) >>> 0;
        scanEnd = (slash24Net + 254) >>> 0;
      }
      out.push({
        name,
        ip: addr.address,
        netmask: addr.netmask,
        prefix,
        cidr: `${intToIp(networkInt)}/${prefix}`,
        rangeStart: intToIp(scanStart),
        rangeEnd: intToIp(scanEnd),
        totalHosts
      });
    }
  }
  out.sort((a, b) => scoreSubnetPriority(b) - scoreSubnetPriority(a));
  return out;
}

function parseIpRange({ cidr, startIp, endIp } = {}) {
  let sInt = null;
  let eInt = null;

  const cidrStr = String(cidr || '').trim();
  if (cidrStr) {
    const m = cidrStr.match(/^(\d+\.\d+\.\d+\.\d+)\/(\d{1,2})$/);
    if (!m) return { ok: false, error: 'Format CIDR tidak valid (contoh: 192.168.1.0/24).' };
    const baseInt = ipToInt(m[1]);
    const prefix = Number(m[2]);
    if (baseInt === null || prefix < 16 || prefix > 32) {
      return { ok: false, error: 'CIDR tidak valid atau prefix di luar jangkauan (/16 - /32).' };
    }
    const maskInt = prefix === 0 ? 0 : ((0xFFFFFFFF << (32 - prefix)) >>> 0);
    const networkInt = (baseInt & maskInt) >>> 0;
    const broadcastInt = (networkInt | (~maskInt >>> 0)) >>> 0;
    sInt = prefix <= 30 ? (networkInt + 1) >>> 0 : networkInt;
    eInt = prefix <= 30 ? (broadcastInt - 1) >>> 0 : broadcastInt;
  } else {
    const sStr = String(startIp || '').trim();
    const eStr = String(endIp || sStr).trim();
    if (!sStr) return { ok: false, error: 'Start IP atau CIDR wajib diisi.' };
    sInt = ipToInt(sStr);
    eInt = ipToInt(eStr);
    if (sInt === null || eInt === null) {
      return { ok: false, error: 'Format IP tidak valid (contoh: 192.168.1.100).' };
    }
  }

  if (sInt > eInt) {
    return { ok: false, error: 'Start IP harus lebih kecil atau sama dengan End IP.' };
  }

  const count = (eInt - sInt) + 1;
  if (count > MAX_SCAN_IPS) {
    return { ok: false, error: `Range terlalu besar (${count} IP). Maksimal ${MAX_SCAN_IPS} IP per scan.` };
  }

  const ips = [];
  for (let cur = sInt; cur <= eInt; cur++) {
    ips.push(intToIp(cur));
  }
  return {
    ok: true,
    startIp: intToIp(sInt),
    endIp: intToIp(eInt),
    count,
    ips
  };
}

function inferBrand(text) {
  const s = String(text || '').toLowerCase();
  if (s.includes('hikvision') || s.includes('ds-2cd') || s.includes('isapi')) return 'hikvision';
  if (s.includes('dahua') || s.includes('dh-') || s.includes('ipc-hdw') || s.includes('ipc-hfw')) return 'dahua';
  if (s.includes('uniview') || s.includes('unv')) return 'uniview';
  if (s.includes('tp-link') || s.includes('tapo') || s.includes('vigi')) return 'tplink';
  if (s.includes('ezviz')) return 'ezviz';
  if (s.includes('imou')) return 'imou';
  return 'onvif';
}

function buildRtspCandidates(brand, ip, port = 554) {
  const host = `${ip}:${port}`;
  const byBrand = {
    hikvision: [
      { main: `rtsp://{AUTH}${host}/Streaming/Channels/101`, sub: `rtsp://{AUTH}${host}/Streaming/Channels/102` },
      { main: `rtsp://{AUTH}${host}/h264/ch1/main/av_stream`, sub: `rtsp://{AUTH}${host}/h264/ch1/sub/av_stream` }
    ],
    dahua: [
      { main: `rtsp://{AUTH}${host}/cam/realmonitor?channel=1&subtype=0`, sub: `rtsp://{AUTH}${host}/cam/realmonitor?channel=1&subtype=1` }
    ],
    imou: [
      { main: `rtsp://{AUTH}${host}/cam/realmonitor?channel=1&subtype=0`, sub: `rtsp://{AUTH}${host}/cam/realmonitor?channel=1&subtype=1` }
    ],
    uniview: [
      { main: `rtsp://{AUTH}${host}/media/video1`, sub: `rtsp://{AUTH}${host}/media/video2` }
    ],
    tplink: [
      { main: `rtsp://{AUTH}${host}/stream1`, sub: `rtsp://{AUTH}${host}/stream2` }
    ],
    ezviz: [
      { main: `rtsp://{AUTH}${host}/h264_stream`, sub: `rtsp://{AUTH}${host}/h264_stream` }
    ],
    onvif: [
      { main: `rtsp://{AUTH}${host}/Streaming/Channels/101`, sub: `rtsp://{AUTH}${host}/Streaming/Channels/102` },
      { main: `rtsp://{AUTH}${host}/cam/realmonitor?channel=1&subtype=0`, sub: `rtsp://{AUTH}${host}/cam/realmonitor?channel=1&subtype=1` },
      { main: `rtsp://{AUTH}${host}/stream1`, sub: `rtsp://{AUTH}${host}/stream2` },
      { main: `rtsp://{AUTH}${host}/live/ch0`, sub: `rtsp://{AUTH}${host}/live/ch1` },
      { main: `rtsp://{AUTH}${host}/`, sub: `rtsp://{AUTH}${host}/` }
    ]
  };
  return byBrand[brand] || byBrand.onvif;
}

function formatAuthPrefix(username, password) {
  if (!username) return '';
  const u = encodeURIComponent(username);
  const p = password ? encodeURIComponent(password) : '';
  return p ? `${u}:${p}@` : `${u}@`;
}

function applyAuthToTemplate(template, username, password) {
  const auth = formatAuthPrefix(username, password);
  return String(template || '').replace('{AUTH}', auth);
}

function parseOnvifProbeResponse(xml, remoteIp) {
  const text = String(xml || '');
  if (!text.includes('ProbeMatches') && !text.includes('ProbeMatch')) return null;

  const xaddrsMatch = text.match(/<[^:>]*:?XAddrs[^>]*>([^<]+)<\/[^:>]*:?XAddrs>/i);
  const scopesMatch = text.match(/<[^:>]*:?Scopes[^>]*>([^<]+)<\/[^:>]*:?Scopes>/i);

  const xaddrs = xaddrsMatch ? xaddrsMatch[1].trim().split(/\s+/) : [];
  const scopesRaw = scopesMatch ? scopesMatch[1].trim().split(/\s+/) : [];

  let name = '';
  let hardware = '';
  for (const sc of scopesRaw) {
    let decoded = sc;
    try {
      decoded = decodeURIComponent(sc.replace(/\+/g, ' '));
    } catch { }
    const nm = decoded.match(/onvif:\/\/www\.onvif\.org\/name\/(.+)/i);
    if (nm) name = nm[1];
    const hw = decoded.match(/onvif:\/\/www\.onvif\.org\/hardware\/(.+)/i);
    if (hw) hardware = hw[1];
  }

  let onvifUrl = xaddrs[0] || '';
  let ip = remoteIp;
  if (onvifUrl) {
    try {
      const parsed = new URL(onvifUrl);
      if (parsed.hostname) ip = parsed.hostname;
    } catch {}
  }

  const brand = inferBrand(`${name} ${hardware} ${scopesRaw.join(' ')} ${onvifUrl}`);
  return {
    ip,
    onvif: true,
    onvifUrl,
    name: name || hardware || '',
    hardware,
    brand
  };
}

function discoverOnvifOnInterface(bindIp, timeoutMs = 2000) {
  return new Promise(resolve => {
    const found = new Map();
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let closed = false;

    const finish = () => {
      if (closed) return;
      closed = true;
      try { sock.close(); } catch {}
      resolve(Array.from(found.values()));
    };

    const timer = setTimeout(finish, timeoutMs);

    sock.on('error', () => {
      clearTimeout(timer);
      finish();
    });

    sock.on('message', (msg, rinfo) => {
      const parsed = parseOnvifProbeResponse(msg.toString('utf8'), rinfo.address);
      if (parsed && parsed.ip) {
        found.set(parsed.ip, parsed);
      }
    });

    const msgId = `uuid:${crypto.randomUUID()}`;
    const probeXml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope" ' +
      'xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing" ' +
      'xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" ' +
      'xmlns:dn="http://www.onvif.org/ver10/network/wsdl">' +
      '<e:Header>' +
      `<w:MessageID>${msgId}</w:MessageID>` +
      '<w:To>urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To>' +
      '<w:Action>http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action>' +
      '</e:Header>' +
      '<e:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></e:Body>' +
      '</e:Envelope>';

    sock.bind(0, bindIp || '0.0.0.0', () => {
      try {
        sock.setBroadcast(true);
        if (bindIp) {
          try { sock.setMulticastInterface(bindIp); } catch {}
        }
        const buf = Buffer.from(probeXml, 'utf8');
        sock.send(buf, 0, buf.length, 3702, '239.255.255.250');
      } catch {
        clearTimeout(timer);
        finish();
      }
    });
  });
}

async function discoverOnvif(timeoutMs = 2000) {
  const subnets = getLocalSubnets();
  const bindIps = subnets.length ? subnets.map(s => s.ip) : ['0.0.0.0'];
  const batches = await Promise.all(bindIps.map(ip => discoverOnvifOnInterface(ip, timeoutMs)));
  const merged = new Map();
  for (const list of batches) {
    for (const item of list) {
      if (!merged.has(item.ip)) merged.set(item.ip, item);
    }
  }
  return Array.from(merged.values());
}

function isValidRtspResponse(res) {
  return /^RTSP\/\d\.\d\s+\d{3}\b/i.test(String(res || '').trim());
}

function probeRtspPort(ip, port, timeoutMs = 600) {
  return new Promise(resolve => {
    const socket = new net.Socket();
    let done = false;
    let connected = false;
    let chunks = '';
    const finish = (open, optRes = '') => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch {}
      resolve({
        open,
        rtspResponsive: open && isValidRtspResponse(optRes),
        optRes
      });
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      connected = true;
      // After TCP connect, give the host enough time to reply to RTSP OPTIONS
      // so false-positive TCP proxies/firewalls that accept SYN but never speak RTSP are filtered out.
      socket.setTimeout(Math.max(800, timeoutMs));
      const req =
        `OPTIONS rtsp://${ip}:${port}/ RTSP/1.0\r\n` +
        'CSeq: 1\r\n' +
        'User-Agent: PackTrack/1.0\r\n\r\n';
      socket.write(req);
    });
    socket.on('data', buf => {
      chunks += buf.toString('utf8');
      if (chunks.includes('\r\n\r\n')) {
        finish(true, chunks);
      }
    });
    socket.once('timeout', () => finish(connected, chunks));
    socket.once('error', () => finish(connected && chunks.length > 0, chunks));
    socket.once('end', () => finish(connected, chunks));
    socket.connect(port, ip);
  });
}

function sendRtspRequest(ip, port, requestText, timeoutMs = 1500) {
  return new Promise(resolve => {
    const socket = new net.Socket();
    let done = false;
    let chunks = '';
    const finish = res => {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch {}
      resolve(res);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      socket.write(requestText);
    });
    socket.on('data', buf => {
      chunks += buf.toString('utf8');
      if (chunks.includes('\r\n\r\n')) {
        const headerEnd = chunks.indexOf('\r\n\r\n');
        const head = chunks.slice(0, headerEnd);
        const clMatch = head.match(/Content-Length:\s*(\d+)/i);
        const contentLen = clMatch ? Number(clMatch[1]) : 0;
        const bodyLen = Buffer.byteLength(chunks.slice(headerEnd + 4), 'utf8');
        if (bodyLen >= contentLen) {
          finish(chunks);
        }
      }
    });
    socket.once('timeout', () => finish(chunks || ''));
    socket.once('error', () => finish(chunks || ''));
    socket.once('end', () => finish(chunks || ''));
    socket.connect(port, ip);
  });
}

function md5(str) {
  return crypto.createHash('md5').update(str).digest('hex');
}

function buildDigestHeader({ username, password, method, uri, wwwAuth }) {
  const realmMatch = wwwAuth.match(/realm="([^"]+)"/i);
  const nonceMatch = wwwAuth.match(/nonce="([^"]+)"/i);
  if (!realmMatch || !nonceMatch) return null;
  const realm = realmMatch[1];
  const nonce = nonceMatch[1];
  const qopMatch = wwwAuth.match(/qop="([^"]+)"/i);
  const opaqueMatch = wwwAuth.match(/opaque="([^"]+)"/i);
  const ha1 = md5(`${username}:${realm}:${password}`);
  const ha2 = md5(`${method}:${uri}`);

  if (qopMatch && qopMatch[1].split(',').map(s => s.trim().toLowerCase()).includes('auth')) {
    const nc = '00000001';
    const cnonce = crypto.randomBytes(8).toString('hex');
    const response = md5(`${ha1}:${nonce}:${nc}:${cnonce}:auth:${ha2}`);
    let hdr = `Digest username="${username}", realm="${realm}", nonce="${nonce}", uri="${uri}", qop=auth, nc=${nc}, cnonce="${cnonce}", response="${response}"`;
    if (opaqueMatch) hdr += `, opaque="${opaqueMatch[1]}"`;
    return hdr;
  }

  const response = md5(`${ha1}:${nonce}:${ha2}`);
  let hdr = `Digest username="${username}", realm="${realm}", nonce="${nonce}", uri="${uri}", response="${response}"`;
  if (opaqueMatch) hdr += `, opaque="${opaqueMatch[1]}"`;
  return hdr;
}

async function testRtspDescribe(ip, port, rtspUrl, username, password, timeoutMs = 1500) {
  const cleanUrl = rtspUrl.replace(/:\/\/[^@]+@/, '://');
  const req1 =
    `DESCRIBE ${cleanUrl} RTSP/1.0\r\n` +
    'CSeq: 2\r\n' +
    'Accept: application/sdp\r\n' +
    'User-Agent: PackTrack/1.0\r\n\r\n';
  const res1 = await sendRtspRequest(ip, port, req1, timeoutMs);
  if (!res1) return { ok: false, status: 0 };
  if (/^RTSP\/1\.\d\s+200\b/i.test(res1)) return { ok: true, status: 200 };

  if (/^RTSP\/1\.\d\s+401\b/i.test(res1) && username) {
    const authLine = res1.match(/WWW-Authenticate:\s*([^\r\n]+)/i);
    const challenge = authLine ? authLine[1] : '';
    let authHeader = '';
    if (/^Digest/i.test(challenge)) {
      authHeader = buildDigestHeader({
        username,
        password: password || '',
        method: 'DESCRIBE',
        uri: cleanUrl,
        wwwAuth: challenge
      }) || '';
    } else if (/^Basic/i.test(challenge)) {
      authHeader = 'Basic ' + Buffer.from(`${username}:${password || ''}`).toString('base64');
    }
    if (!authHeader) return { ok: false, status: 401 };
    const req2 =
      `DESCRIBE ${cleanUrl} RTSP/1.0\r\n` +
      'CSeq: 3\r\n' +
      'Accept: application/sdp\r\n' +
      `Authorization: ${authHeader}\r\n` +
      'User-Agent: PackTrack/1.0\r\n\r\n';
    const res2 = await sendRtspRequest(ip, port, req2, timeoutMs);
    if (/^RTSP\/1\.\d\s+200\b/i.test(res2)) return { ok: true, status: 200 };
    const m2 = res2.match(/^RTSP\/1\.\d\s+(\d{3})/i);
    return { ok: false, status: m2 ? Number(m2[1]) : 401 };
  }

  const m1 = res1.match(/^RTSP\/1\.\d\s+(\d{3})/i);
  return { ok: false, status: m1 ? Number(m1[1]) : 0 };
}

async function probeRtspHost(ip, port, { brandHint = '', username = '', password = '', timeoutMs = 1200, prefetchedOptRes = '' } = {}) {
  let optRes = prefetchedOptRes;
  if (!optRes) {
    const optReq =
      `OPTIONS rtsp://${ip}:${port}/ RTSP/1.0\r\n` +
      'CSeq: 1\r\n' +
      'User-Agent: PackTrack/1.0\r\n\r\n';
    optRes = await sendRtspRequest(ip, port, optReq, timeoutMs);
  }
  const rtspResponsive = isValidRtspResponse(optRes);
  const serverMatch = optRes.match(/Server:\s*([^\r\n]+)/i);
  const serverBanner = serverMatch ? serverMatch[1].trim() : '';
  const detectedBrand = brandHint && brandHint !== 'onvif'
    ? brandHint
    : inferBrand(`${serverBanner} ${optRes}`);

  const candidates = buildRtspCandidates(detectedBrand, ip, port);
  let chosenMain = applyAuthToTemplate(candidates[0].main, username || 'admin', password || 'PackTrack2026');
  let chosenSub = applyAuthToTemplate(candidates[0].sub, username || 'admin', password || 'PackTrack2026');
  let rtspVerified = false;
  let rtspAuthStatus = 0;

  if (rtspResponsive && username) {
    for (const cand of candidates) {
      const urlMain = applyAuthToTemplate(cand.main, username, password);
      const test = await testRtspDescribe(ip, port, urlMain, username, password, timeoutMs);
      rtspAuthStatus = test.status || rtspAuthStatus;
      if (test.ok) {
        chosenMain = urlMain;
        chosenSub = applyAuthToTemplate(cand.sub, username, password);
        rtspVerified = true;
        break;
      }
      // Stop immediately on 401 after auth attempt to avoid triggering camera account lockout
      if (test.status === 401) {
        break;
      }
    }
  }

  return {
    rtspResponsive,
    serverBanner,
    brand: detectedBrand,
    rtsp: chosenMain,
    rtsp_sub: chosenSub,
    rtspVerified,
    rtspAuthStatus
  };
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const cur = idx++;
      if (cur >= items.length) break;
      results[cur] = await worker(items[cur], cur);
    }
  });
  await Promise.all(workers);
  return results;
}

async function discoverCameras(options = {}) {
  const startedAt = Date.now();
  const mode = ['auto', 'onvif', 'range'].includes(options.mode) ? options.mode : 'auto';
  const ports = Array.isArray(options.ports) && options.ports.length
    ? options.ports.map(Number).filter(p => Number.isInteger(p) && p > 0 && p <= 65535)
    : DEFAULT_PORTS;
  const targetPorts = ports.length ? ports : DEFAULT_PORTS;
  const timeoutMs = Math.max(250, Math.min(3000, Number(options.timeoutMs) || 600));
  const concurrency = Math.max(5, Math.min(64, Number(options.concurrency) || 40));
  const username = String(options.username || '').trim();
  const password = String(options.password || '');

  const subnets = getLocalSubnets();
  const byIp = new Map();

  // 1. ONVIF WS-Discovery on local L2 switch
  if (mode === 'auto' || mode === 'onvif' || options.includeOnvif !== false) {
    const onvifList = await discoverOnvif(Math.max(1500, timeoutMs * 2));
    for (const item of onvifList) {
      byIp.set(item.ip, {
        ip: item.ip,
        brand: item.brand || 'onvif',
        name: item.name || '',
        hardware: item.hardware || '',
        onvif: true,
        onvifUrl: item.onvifUrl || '',
        openPorts: [],
        rtspPort: 554,
        rtsp: '',
        rtsp_sub: '',
        rtspVerified: false,
        rtspAuthStatus: 0,
        source: ['onvif']
      });
    }
  }

  // 2. TCP Port Scan on specified range or auto-detected local subnet(s)
  let scannedRange = null;
  let ipsToScan = [];

  if (mode === 'range') {
    const parsed = parseIpRange({
      cidr: options.cidr,
      startIp: options.startIp,
      endIp: options.endIp
    });
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    ipsToScan = parsed.ips;
    scannedRange = { startIp: parsed.startIp, endIp: parsed.endIp, count: parsed.count };
  } else if (mode === 'auto') {
    const ipSet = new Set();
    const scannedIfaces = [];
    for (const sub of subnets) {
      const parsed = parseIpRange({ startIp: sub.rangeStart, endIp: sub.rangeEnd });
      if (!parsed.ok) continue;
      for (const ip of parsed.ips) {
        if (ipSet.size >= MAX_SCAN_IPS) break;
        ipSet.add(ip);
      }
      scannedIfaces.push(sub.name);
      if (ipSet.size >= MAX_SCAN_IPS) break;
    }
    ipsToScan = Array.from(ipSet);
    if (subnets[0]) {
      scannedRange = {
        startIp: subnets[0].rangeStart,
        endIp: subnets[0].rangeEnd,
        count: ipsToScan.length,
        iface: scannedIfaces.join(', ')
      };
    }
  }

  // Also ensure ONVIF-discovered IPs get their RTSP ports checked even in onvif-only mode
  const extraOnvifIps = Array.from(byIp.keys()).filter(ip => !ipsToScan.includes(ip));
  const allScanIps = [...ipsToScan, ...extraOnvifIps];

  if (allScanIps.length > 0) {
    await runWithConcurrency(allScanIps, concurrency, async ip => {
      const openPorts = [];
      const optResByPort = {};
      for (const port of targetPorts) {
        const probe = await probeRtspPort(ip, port, timeoutMs);
        if (probe.rtspResponsive) {
          openPorts.push(port);
          optResByPort[port] = probe.optRes;
        }
      }
      if (openPorts.length > 0) {
        const existing = byIp.get(ip);
        const rtspPort = openPorts.includes(554) ? 554 : openPorts[0];
        if (existing) {
          existing.openPorts = openPorts;
          existing.rtspPort = rtspPort;
          existing._optResByPort = optResByPort;
          if (!existing.source.includes('tcp')) existing.source.push('tcp');
        } else {
          byIp.set(ip, {
            ip,
            brand: 'onvif',
            name: '',
            hardware: '',
            onvif: false,
            onvifUrl: '',
            openPorts,
            rtspPort,
            rtsp: '',
            rtsp_sub: '',
            rtspResponsive: true,
            rtspVerified: false,
            rtspAuthStatus: 0,
            source: ['tcp'],
            _optResByPort: optResByPort
          });
        }
      }
    });
  }

  // 3. Probe RTSP OPTIONS/DESCRIBE for discovered hosts that have RTSP port open (or ONVIF)
  const candidates = Array.from(byIp.values());
  await runWithConcurrency(candidates, 16, async cam => {
    const port = cam.openPorts.includes(554) ? 554 : (cam.openPorts[0] || 554);
    let prefetchedOptRes = (cam._optResByPort && cam._optResByPort[port]) || '';
    delete cam._optResByPort;

    if (!cam.openPorts.length) {
      if (!cam.onvif) return;
      const probe554 = await probeRtspPort(cam.ip, 554, timeoutMs);
      if (probe554.rtspResponsive) {
        cam.openPorts.push(554);
        cam.rtspPort = 554;
        prefetchedOptRes = probe554.optRes;
      } else {
        cam.rtspResponsive = false;
        return;
      }
    }

    const rtspInfo = await probeRtspHost(cam.ip, port, {
      brandHint: cam.brand,
      username,
      password,
      timeoutMs: Math.max(1000, timeoutMs * 2),
      prefetchedOptRes
    });
    cam.brand = rtspInfo.brand || cam.brand;
    cam.rtsp = rtspInfo.rtsp;
    cam.rtsp_sub = rtspInfo.rtsp_sub;
    cam.rtspResponsive = rtspInfo.rtspResponsive;
    cam.rtspVerified = rtspInfo.rtspVerified;
    cam.rtspAuthStatus = rtspInfo.rtspAuthStatus;
    cam.serverBanner = rtspInfo.serverBanner || '';
  });

  const filteredCandidates = candidates.filter(cam => cam.onvif || cam.rtspResponsive);

  // Sort by IP numeric order
  filteredCandidates.sort((a, b) => (ipToInt(a.ip) || 0) - (ipToInt(b.ip) || 0));

  return {
    ok: true,
    durationMs: Date.now() - startedAt,
    subnets,
    scannedRange,
    cameras: filteredCandidates
  };
}

module.exports = {
  getLocalSubnets,
  parseIpRange,
  discoverOnvif,
  discoverCameras
};
