// ═══════════════════════════════════════════════════════════════════════
// Direct playback — standalone playback without the streaming server.
// ═══════════════════════════════════════════════════════════════════════
// WHY THIS EXISTS (all points verified in the source of this repo):
//
//  1. The player route passes the core's streaming-server transportUrl to
//     the video layer whether or not the server is reachable
//     (routes/player.js: `streamingServerURL: o2`). That makes the video
//     layer wrap the engine in withStreamingServer.
//  2. withStreamingServer asks `canPlayStream` for a direct URL. In the
//     HTMLVideo engine that is a cross-origin `fetch(url, {method:'HEAD'})`
//     (module 6224) and ANY rejection (CORS, HEAD not allowed, TLS, timeout)
//     is turned into `false`. `false` means "transcode through the server":
//     the URL is rewritten to <server>/hlsv2/<id>/master.m3u8.
//  3. With the server offline that rewritten URL cannot load. Chromium
//     reports a failed main-resource load as MediaError code 4, which the
//     video layer maps to code 83 "Video is not supported", and
//     error-messages.js then rendered it as "codec not supported".
//
// This module closes that gap with ONE decision point, called from a single
// surgical chunk edit in withStreamingServer:
//
//   decide(url, loadArgs) -> Promise<true | null>
//     true  = play the URL directly in the plain <video>/hls.js engine
//     null  = no opinion, keep the upstream behaviour (server probe etc.)
//
// It only ever answers `true` when (a) the URL is a plain direct http(s) URL
// (not a server /proxy/ or /hlsv2/ URL, not magnet/torrent/blob), and (b)
// the streaming server is NOT reachable. If the server is online the
// upstream logic is untouched, so the Mac-server workflow behaves as before.
//
// It also records a small playback trace and turns the generic MediaError
// into an honest message, and exposes everything to Playback Diagnostics.
(function() {
    'use strict';

    var RT = window.__vidaaRuntime;
    var log = RT.logger('direct-play');
    var LS_KEY = 'stremio_direct_first';
    var DEFAULT_SERVER = 'http://127.0.0.1:11470';
    var REACH_TTL_MS = 15000;

    function enabled() { return RT.store.getBool(LS_KEY, true); }

    // ── Trace ring buffer (what the diagnostics were missing) ───────────
    var events = [];
    var last = { load: null, route: null, error: null };
    function note(type, data) {
        var e = { t: new Date().toISOString().substr(11, 12), type: type };
        for (var k in (data || {})) if (Object.prototype.hasOwnProperty.call(data, k)) e[k] = data[k];
        events.push(e);
        if (events.length > 40) events.shift();
        try { log(type, JSON.stringify(data || {})); } catch (x) {}
        return e;
    }

    // Host + extension only. Paths and queries carry debrid tokens: never logged.
    function describe(url) {
        try {
            var u = new URL(url, location.href);
            var m = u.pathname.toLowerCase().match(/\.([a-z0-9]{2,5})$/);
            return {
                scheme: u.protocol.replace(':', ''),
                host: u.host,
                ext: m ? m[1] : null,
                hls: /\.m3u8$/i.test(u.pathname) || /\/hlsv2\//.test(u.pathname),
                mixedContent: location.protocol === 'https:' && u.protocol === 'http:' &&
                    u.hostname !== '127.0.0.1' && u.hostname !== 'localhost'
            };
        } catch (e) { return { scheme: null, host: null, ext: null, hls: false, mixedContent: false }; }
    }

    // ── Server reachability (short, cached) ─────────────────────────────
    function serverBase() {
        var u = '';
        try { u = (window.__serverUrl && window.__serverUrl.get()) || window.__STREMIO_SERVER_URL__ || DEFAULT_SERVER; } catch (e) { u = DEFAULT_SERVER; }
        return String(u).replace(/\/+$/, '');
    }
    function serverOrigin() {
        try { return new URL(serverBase()).origin; } catch (e) { return null; }
    }
    var reach = { at: 0, ok: null, detail: null, base: null };
    var generation = 0;
    function serverReachable() {
        var base = serverBase();
        if (reach.base === base && reach.ok !== null && Date.now() - reach.at < REACH_TTL_MS) return Promise.resolve(reach.ok);
        return RT.fetchTimeout(base + '/settings', 2500).then(function(r) {
            if (r.body && r.body.cancel) r.body.cancel().catch(function() {});
            return { ok: r.ok === true, detail: r.ok === true ? 'HTTP success' : 'HTTP failure' };
        }).catch(function() { return { ok: false, detail: 'request failed' }; }).then(function(result) {
            if (serverBase() === base) reach = { at: Date.now(), ok: result.ok, detail: result.detail, base: base };
            return result.ok;
        });
    }

    function isDirect(url) {
        if (typeof url !== 'string' || !/^https?:/i.test(url)) return false;
        if (/\/webtorrent\//.test(url)) return false;
        var so = serverOrigin();
        try { if (so && new URL(url).origin === so) return false; } catch (e) { return false; }
        return true;
    }

    // ── The decision ────────────────────────────────────────────────────
    function decide(url /*, loadArgs, caps */) {
        var d = describe(url);
        var attempt = ++generation;
        last.load = d;
        last.error = null;
        last.route = null;
        if (!enabled()) {
            last.route = { decision: 'defer', reason: 'setting-off' };
            note('route', { decision: 'defer', reason: 'setting-off', host: d.host, ext: d.ext });
            return Promise.resolve(null);
        }
        if (!isDirect(url)) {
            last.route = { decision: 'defer', reason: 'not-a-plain-direct-url (server/proxy/torrent)' };
            note('route', { decision: 'defer', reason: last.route.reason, host: d.host, ext: d.ext });
            return Promise.resolve(null);
        }
        return serverReachable().then(function(ok) {
            if (attempt !== generation || !enabled()) return null;
            if (ok) {
                last.route = { decision: 'defer', reason: 'server-online (upstream probe decides)' };
                note('route', { decision: 'defer', reason: last.route.reason, host: d.host, ext: d.ext });
                return null;
            }
            last.route = { decision: 'direct', reason: 'server-unreachable', serverDetail: reach.detail };
            note('route', { decision: 'direct', reason: 'server-unreachable', serverDetail: reach.detail,
                host: d.host, ext: d.ext, scheme: d.scheme, mixedContent: d.mixedContent });
            return true;
        }).catch(function() { return null; });
    }

    // ── Container / codec sniffing of the first bytes (when CORS allows) ─
    function ascii(u8, from, to) {
        var s = '';
        for (var i = from; i < to && i < u8.length; i++) s += (u8[i] >= 32 && u8[i] < 127) ? String.fromCharCode(u8[i]) : '.';
        return s;
    }
    function sniff(buf) {
        var u8 = new Uint8Array(buf), head = ascii(u8, 0, Math.min(u8.length, 4096));
        var out = { container: 'unknown', codecHints: [] };
        if (u8.length >= 4 && u8[0] === 0x1A && u8[1] === 0x45 && u8[2] === 0xDF && u8[3] === 0xA3) {
            out.container = /webm/.test(head) ? 'webm' : 'matroska (mkv)';
        } else if (head.substr(4, 4) === 'ftyp') {
            out.container = 'iso-bmff (mp4/mov)';
        } else if (head.indexOf('#EXTM3U') === 0) {
            out.container = 'hls playlist';
        } else if (u8.length > 188 && u8[0] === 0x47 && u8[188] === 0x47) {
            out.container = 'mpeg-ts';
        } else if (head.indexOf('RIFF') === 0 && head.substr(8, 4) === 'AVI ') {
            out.container = 'avi';
        } else if (head.indexOf('OggS') === 0) {
            out.container = 'ogg';
        }
        var tags = ['avc1', 'hvc1', 'hev1', 'dvh1', 'dvhe', 'av01', 'vp09', 'mp4a', 'ec-3', 'ac-3', 'Opus', 'V_MPEGH/ISO/HEVC', 'V_MPEG4/ISO/AVC', 'V_AV1', 'A_AC3', 'A_EAC3', 'A_DTS', 'A_TRUEHD'];
        for (var i = 0; i < tags.length; i++) if (head.indexOf(tags[i]) !== -1) out.codecHints.push(tags[i]);
        if (!out.codecHints.length) out.codecHintNote = 'no codec tags in first 4 KB (moov/tracks may be later in the file)';
        return out;
    }

    // Distinguish "network could not load it" from "loaded but cannot decode it".
    function probeFailedUrl(src, rec) {
        // No secondary media requests: signed URLs may be single-use, and
        // Range can be ignored. Record browser evidence without downloading.
        rec.probe = 'No secondary request; browser error is not proof of codec incompatibility';
        return Promise.resolve();
    }

    // Capture phase: runs BEFORE the video layer's onerror handler, which
    // unloads the element (clearing video.error and src) in the same tick.
    document.addEventListener('error', function(ev) {
        var v = ev && ev.target;
        if (!v || v.tagName !== 'VIDEO') return;
        var src = v.currentSrc || v.src || '';
        var rec = {
            at: new Date().toISOString(),
            mediaErrorCode: v.error ? v.error.code : null,
            mediaErrorMessage: null,
            networkState: v.networkState,
            readyState: v.readyState,
            src: describe(src),
            onServer: (function() { try { return new URL(src).origin === serverOrigin(); } catch (e) { return false; } })(),
            route: last.route
        };
        last.error = rec;
        note('media-error', { code: rec.mediaErrorCode, msg: rec.mediaErrorMessage, host: rec.src.host, ext: rec.src.ext, onServer: rec.onServer });
        if (src) probeFailedUrl(src, rec).then(function() { if (last.error !== rec) return; note('probe', { result: rec.probe, container: rec.sniff && rec.sniff.container }); });
    }, true);

    // ── Honest user-facing message (replaces "codec not supported") ─────
    function explain(err) {
        if (!err) return null;
        var code = err.code, rec = last.error;
        var streamUrl = (err.stream && err.stream.url) || (rec && '') || '';
        var onServer = false;
        try { onServer = !!streamUrl && new URL(streamUrl).origin === serverOrigin(); } catch (e) {}
        if (!streamUrl && rec && rec.onServer) onServer = true;
        var host = describe(serverBase()).host || 'configured server';

        if (code === 60 && reach.ok === false && reach.base === serverBase()) {
            return 'This stream needs the streaming server (torrent, magnet or transcoding) and ' + host +
                ' is not reachable. Compatible direct HTTPS links may play without it. Details: Settings \u2192 Playback Diagnostics.';
        }
        if ((code === 83 || code === 81 || code === 2 || code === 3) && onServer && reach.ok === false && reach.base === serverBase()) {
            return 'The stream was routed through the streaming server (' + host + '), which is offline. ' +
                'Server connectivity failed; codec compatibility is unconfirmed. Turn on \u201cDirect Playback When Server Offline\u201d or start the server.';
        }
        if (code === 83 && rec && rec.mediaErrorMessage) {
            var m = rec.mediaErrorMessage;
            if (/DEMUXER|NO_SUPPORTED_STREAMS|DECODER_ERROR_NOT_SUPPORTED|AUDIO_RENDERER|COULD_NOT_OPEN/i.test(m)) {
                return 'The TV browser could not open this container/codec (' + m.substr(0, 60) + '). Playback Diagnostics shows the detected container.';
            }
            if (/Format error|NETWORK|DNS|Failed to load/i.test(m)) {
                return 'The TV could not load this URL (network, TLS, mixed content or expired link). This is not necessarily a codec problem. See Playback Diagnostics.';
            }
        }
        return null;
    }

    // ── Audio graph safety for direct cross-origin media ────────────────
    // createMediaElementSource() on cross-origin media that was NOT fetched
    // with CORS (our <video> has no crossorigin attribute) produces silence
    // per the Web Audio spec. Only applied to non-server cross-origin media,
    // so existing server-URL behaviour is unchanged.
    var toastShown = false;
    function audioTapBlocked(video) {
        try {
            var src = video.currentSrc || video.src;
            if (!src || src.indexOf('blob:') === 0) return false;
            var u = new URL(src, location.href);
            if (u.origin === location.origin || u.origin === serverOrigin() || video.crossOrigin) return false;
            note('audio-graph-skipped', { host: u.host, reason: 'cross-origin media without CORS would be silenced' });
            if (!toastShown) { toastShown = true; try { RT.toast('Force Stereo/delay skipped for this direct stream'); } catch (e) {} }
            return true;
        } catch (e) { return false; }
    }

    // ── Diagnostics snapshot: what the TV can actually do, no guessing ──
    function capabilityMatrix() {
        var v = document.createElement('video'), out = { canPlayType: {}, mseIsTypeSupported: {} };
        var types = {
            'mp4 h264+aac': 'video/mp4; codecs="avc1.640028,mp4a.40.2"',
            'mp4 hevc+aac': 'video/mp4; codecs="hvc1.1.6.L120.90,mp4a.40.2"',
            'mp4 av1': 'video/mp4; codecs="av01.0.08M.08"',
            'mp4 h264+ac3': 'video/mp4; codecs="avc1.640028,ac-3"',
            'mp4 h264+eac3': 'video/mp4; codecs="avc1.640028,ec-3"',
            'webm vp9+opus': 'video/webm; codecs="vp9,opus"',
            'matroska': 'video/x-matroska',
            'hls (native)': 'application/vnd.apple.mpegurl'
        };
        for (var k in types) {
            try { out.canPlayType[k] = v.canPlayType(types[k]) || 'no'; } catch (e) { out.canPlayType[k] = 'error'; }
            try { out.mseIsTypeSupported[k] = (typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported) ? MediaSource.isTypeSupported(types[k]) : null; } catch (e) { out.mseIsTypeSupported[k] = 'error'; }
        }
        return out;
    }

    function snapshot() {
        return {
            enabled: enabled(),
            serverBase: describe(serverBase()),
            serverReachableCache: { ok: reach.ok, detail: reach.detail, ageMs: reach.at ? Date.now() - reach.at : null },
            vidaaDetected: !!window.__VIDAA_DEVICE__,
            nativeBridgePresent: (function() { try { return typeof omi_platform !== 'undefined' && typeof omi_platform.sendPlatformMessage === 'function'; } catch (e) { return false; } })(),
            lastLoad: last.load,
            lastRoute: last.route,
            lastMediaError: last.error,
            capabilities: capabilityMatrix(),
            events: events.slice()
        };
    }

    window.__directPlay = {
        decide: decide,
        explain: explain,
        snapshot: snapshot,
        audioTapBlocked: audioTapBlocked,
        isDirect: isDirect,
        _sniff: sniff,
        _describe: describe
    };

    RT.onRegistryReady(function() {
        if (!window.__registerVidaaSettingsItem) return;
        window.__registerVidaaSettingsItem({
            id: 'direct-first-toggle',
            type: 'toggle',
            label: 'Direct Playback When Server Offline',
            description: 'When the streaming server cannot be reached, play plain HTTPS links straight in the TV browser instead of routing them through the offline server. Torrent and magnet streams still need a server. Turn off to restore the original behaviour.',
            lsKey: LS_KEY,
            defaultValue: true
        });
    });

    log('module ready (direct-first ' + (enabled() ? 'on' : 'off') + ')');
})();
