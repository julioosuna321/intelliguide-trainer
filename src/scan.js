// Station QR scanning (v2.1). The wearer looks at the QR code on a station and the matching
// training opens. Uses the glasses camera through getUserMedia (Meta's Dec 2026 Web Apps update,
// subject to developer verification). Decodes with BarcodeDetector when the browser has it,
// otherwise with jsQR (vendor/jsQR.js, loaded on first use).

// A station code is a normal link, so a phone camera opens the same training in a browser:
//   https://<app>/?procedure=s1-xarm850&station=S1
// Short forms are accepted too: "intelliguide:s1-xarm850" or just "s1-xarm850".
export function parseStationCode(text, knownIds) {
  if (typeof text !== 'string') return null;
  const raw = text.trim();
  let id = null, station = null;
  if (/^https?:\/\//i.test(raw)) {
    try { const u = new URL(raw); id = u.searchParams.get('procedure'); station = u.searchParams.get('station'); } catch (_) { return null; }
  } else {
    const m = /^(?:intelliguide:)?([a-z0-9-]{2,40})$/i.exec(raw);
    if (m) id = m[1].toLowerCase();
  }
  if (!id || !knownIds.includes(id)) return null;
  if (!station) { const s = /^s(\d)-/.exec(id); station = s ? `S${s[1]}` : 'Desk'; }
  return { procedureId: id, station };
}

let jsqrPromise = null;
function loadJsQR() {
  if (window.jsQR) return Promise.resolve(window.jsQR);
  return (jsqrPromise ||= new Promise((ok, fail) => {
    const s = document.createElement('script');
    s.src = 'vendor/jsQR.js?v=1.4.0';
    s.onload = () => (window.jsQR ? ok(window.jsQR) : fail(new Error('jsQR did not load')));
    s.onerror = () => fail(new Error('jsQR did not load'));
    document.head.appendChild(s);
  }));
}

/**
 * Start the camera and look for a QR code.
 * @returns {Promise<{ stop(): void }>} rejects with { code: 'NO_CAMERA' | 'DENIED' | 'CAMERA_ERROR', message }
 * onCode(text) is called for every decoded code; return true to stop scanning.
 */
export async function startScan({ video, onCode, intervalMs = 200 }) {
  if (!navigator.mediaDevices?.getUserMedia)
    throw { code: 'NO_CAMERA', message: 'This browser gives Web Apps no camera.' };
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
  } catch (e) {
    const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
    throw { code: denied ? 'DENIED' : (e && e.name === 'NotFoundError' ? 'NO_CAMERA' : 'CAMERA_ERROR'), message: (e && e.message) || String(e) };
  }
  video.srcObject = stream;
  video.muted = true; video.setAttribute('playsinline', '');
  await video.play().catch(() => {});

  let detector = null;
  try {
    if ('BarcodeDetector' in window && (await window.BarcodeDetector.getSupportedFormats()).includes('qr_code'))
      detector = new window.BarcodeDetector({ formats: ['qr_code'] });
  } catch (_) { detector = null; }
  const jsQR = detector ? null : await loadJsQR();

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  let stopped = false, timer = null, busy = false;

  async function tick() {
    if (stopped || busy || video.readyState < 2) return;
    busy = true;
    try {
      let text = null;
      if (detector) {
        const found = await detector.detect(video);
        text = found[0]?.rawValue || null;
      } else {
        const w = 640, h = Math.round(w * (video.videoHeight || 360) / (video.videoWidth || 640));
        canvas.width = w; canvas.height = h;
        ctx.drawImage(video, 0, 0, w, h);
        const img = ctx.getImageData(0, 0, w, h);
        text = jsQR(img.data, w, h, { inversionAttempts: 'attemptBoth' })?.data || null;
      }
      if (text && onCode(text)) stop();
    } catch (_) { /* keep trying */ }
    busy = false;
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    stream.getTracks().forEach(t => t.stop());
    video.srcObject = null;
  }
  timer = setInterval(tick, intervalMs);
  return { stop, decoder: detector ? 'BarcodeDetector' : 'jsQR' };
}
