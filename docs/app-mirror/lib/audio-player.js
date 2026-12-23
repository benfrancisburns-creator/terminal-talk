// Audio playback component extracted from renderer.js. Owns the <audio>
// lifecycle, scrubber controls/animation, stall recovery, device rebinding,
// media-session pause handoff, and the public playback-control methods used
// by toolbar buttons and voice commands.

(function (root, factory) {
  'use strict';
  const api = factory(
    typeof module === 'object' && module.exports
      ? require('./component')
      : { Component: root.TT_COMPONENT }
  );
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.TT_AUDIO_PLAYER = api.AudioPlayer;
  }
}(typeof self !== 'undefined' ? self : this, function (componentModule) {
  'use strict';

  const { Component } = componentModule;

  const MASCOT_W = 20;
  const STALL_RECOVERY_MS = 3000;
  const PLAY_START_TIMEOUT_MS = 5000;

  class AudioPlayer extends Component {
    constructor(deps = {}) {
      super(deps);
      const {
        // DOM refs
        audio, playPauseBtn, playIcon, pauseIcon,
        back10Btn, fwd10Btn,
        scrubber, scrubberWrap, scrubberMascot, scrubberJarvis, timeEl,

        // Config getters (live refs; change at runtime)
        getPlaybackSpeed = () => 1.0,
        getAutoContinueAfterClick = () => true,

        // Queue state accessors
        getQueue = () => [],
        getHeardPaths = () => new Set(),

        // Queue state mutators
        markPlayed = () => {},
        markHeard = () => {},
        markManualPlayed = () => {},
        removePending = () => {},

        // Pure helpers
        fmt = (s) => String(Math.floor(s || 0)),
        fileUrl = (p) => p,
        isPathSessionMuted = () => false,
        isPathSessionStale = () => false,
        clipPaths,                     // { isClipFile, extractSessionShort }
        // Resolves a clip path to the session's palette key (e.g. "03")
        // or null for J-clips / neutral / unknown sessions. Used to
        // recolour the mascot per playing session. Injected from renderer
        // so audio-player stays decoupled from the live sessionAssignments
        // map.
        resolveSessionPaletteKey = () => null,
        randomVerb = () => 'walking',
        setDynamicStyle = () => {},

        // Callbacks
        onPlayStart = () => {},
        onClipEnded = () => {},
        onPlaybackStop = () => {},
        onPlayNextPending = () => {},
        onRenderDots = () => {},
        // Session recap: fired whenever the playlist ends, with the paths
        // that were still unplayed plus the clip that was playing
        // ({ remaining, current, next, reason }). The renderer prunes
        // leftover staged copies so a cancelled recap doesn't leave replay
        // dots lying around (`next` = the replacing playlist, if any).
        onRecapEnd = () => {},
        // Session recap: does the renderer hold a priority (J) clip that
        // has not played yet? Checked before every recap advance so a
        // second highlight-to-speak chunk is never starved by the playlist.
        hasPriorityPending = () => false,

        // AudioContext factory — injectable for pause-tone tests.
        audioContextFactory = null,
      } = deps;

      this._audio = audio;
      this._playPauseBtn = playPauseBtn;
      this._playIcon = playIcon;
      this._pauseIcon = pauseIcon;
      this._back10Btn = back10Btn;
      this._fwd10Btn = fwd10Btn;
      this._scrubber = scrubber;
      this._scrubberWrap = scrubberWrap;
      this._scrubberMascot = scrubberMascot;
      this._scrubberJarvis = scrubberJarvis;
      this._timeEl = timeEl;

      this._getPlaybackSpeed = getPlaybackSpeed;
      this._getAutoContinueAfterClick = getAutoContinueAfterClick;
      this._getQueue = getQueue;
      this._getHeardPaths = getHeardPaths;
      this._markPlayed = markPlayed;
      this._markHeard = markHeard;
      this._markManualPlayed = markManualPlayed;
      this._removePending = removePending;

      this._fmt = fmt;
      this._fileUrl = fileUrl;
      this._isPathSessionMuted = isPathSessionMuted;
      this._isPathSessionStale = isPathSessionStale;
      this._clipPaths = clipPaths;
      this._resolveSessionPaletteKey = resolveSessionPaletteKey;
      this._randomVerb = randomVerb;
      this._setDynamicStyle = setDynamicStyle;

      this._onPlayStart = onPlayStart;
      this._onClipEnded = onClipEnded;
      this._onPlaybackStop = onPlaybackStop;
      this._onPlayNextPending = onPlayNextPending;
      this._onRenderDots = onRenderDots;
      this._onRecapEnd = onRecapEnd;
      this._hasPriorityPending = hasPriorityPending;
      this._audioContextFactory = audioContextFactory || (() => {
        const Ctor = (typeof window !== 'undefined')
          && (window.AudioContext || window.webkitAudioContext);
        return Ctor ? new Ctor() : null;
      });

      // Persistent output graph (2026-11-23, Windows audiodg handle leak).
      // Without it, every clip makes Chromium open and then tear down a
      // fresh OS audio output stream (src = clip, play, then src = '').
      // Windows' audio engine (audiodg.exe) kept ~6-7 kernel handles per
      // stream cycle and never freed them: 66k handles and a 5.5 GB kernel
      // paged pool after four days of narration. Routing the <audio> element through
      // ONE AudioContext created on first play keeps a single long-lived
      // OS stream for the app's lifetime; measured in TT's Electron 41
      // runtime: 20 clips +132 handles direct vs +10 through the graph,
      // and the file:// clip stays audible (not CORS-tainted). Built
      // lazily so tests and non-browser hosts are untouched; any failure
      // before the element is captured disables it and playback falls back
      // to the element's own output.
      this._outputGraph = null;           // { ctx, source } once built
      this._outputGraphDisabled = false;  // set after a failed build
      this._graphCtx = null;              // context made, element not yet captured
      this._graphStarting = false;        // first resume of _graphCtx in flight
      this._graphResuming = false;        // resume of the built graph in flight

      // Instance state (previously renderer module globals).
      this._currentPath = null;
      this._currentIsManual = false;
      this._currentIsUserClick = false;
      this._userScrubbing = false;
      // Session recap playlist (see startRecap). null = no recap running;
      // an array = the queue paths still to play after the current one.
      this._recap = null;
      // Separate mic-capture and media-session pause flags; each source
      // clears only its own flag. isSystemAutoPaused() reports their union.
      this._micCaptured = false;
      this._systemAutoPaused = false;

      // User-adjustable master volume (settings panel → Playback → Volume).
      // Multiplied into every clip's base volume so the heartbeat/body
      // ratio (0.45 / 1.0) is preserved at any master level. Live-updated
      // by setMasterVolume() so dragging the slider mid-clip is audible.
      this._masterVolume = 1.0;

      // Scrubber + animation internal state.
      this._scrubberRafId = null;
      this._nextVerbEmitAt = 0;
      this._spinnerWordCounter = 0;
      this._lastScrubberValue = 0;
      this._scrubDirTimer = null;
      this._stallRecoveryTimer = null;
      this._playStartTimer = null;
      this._playStartPath = null;
    }

    // Surface play() rejections instead of swallowing them. play() can
    // reject for autoplay-blocked, AbortError mid-load, NotAllowedError
    // mid-teardown, etc. — silently dropping these masks real failures
    // (see Lane 1 audit 2026-04-29). Routes through main's
    // log-renderer-error sink with a console.error fallback for
    // non-Electron contexts.
    _handlePlayError(p, e) {
      const detail = e && e.message ? e.message : String(e);
      const message = `audio play failed for ${p}: ${detail}`;
      if (typeof window !== 'undefined' && window.api && window.api.logRendererError) {
        window.api.logRendererError({ type: 'audio', message, source: p })
          .catch((logErr) => console.error('[audio-player] error-log failed', logErr));
      } else {
        console.error('[audio-player]', message);
      }
    }

    // Close a context that the output graph will not use, so it keeps no
    // OS audio stream open. Never throws.
    _closeUnusedContext(ctx) {
      if (!ctx || typeof ctx.close !== 'function') return;
      try {
        const r = ctx.close();
        if (r && typeof r.catch === 'function') r.catch(() => {});
      } catch {}
    }

    // Build the persistent output graph once (see constructor note), then
    // make sure the shared context is running before any play(). Called
    // on every play path; cheap after the first call. Never throws.
    //
    // Order matters. An element can be captured by only one
    // MediaElementAudioSourceNode and no API releases it, so once captured
    // its sound reaches the speakers only through this context. The element
    // is therefore captured only into a context that is already running:
    // a new context that starts suspended is resumed first, this clip plays
    // through the element's own output, and the graph is built at the next
    // play. If that first resume is refused, the context is closed, the
    // error is logged and playback stays on the element's own output.
    _ensureOutputGraph() {
      if (this._outputGraphDisabled || !this._audio) return null;
      if (!this._outputGraph) {
        if (!this._graphCtx) {
          let made = null;
          try {
            made = this._audioContextFactory();
          } catch (e) {
            this._outputGraphDisabled = true;
            this._handlePlayError(this._currentPath, e);
            return null;
          }
          if (!made || typeof made.createMediaElementSource !== 'function') {
            this._outputGraphDisabled = true;
            this._closeUnusedContext(made);
            return null;
          }
          this._graphCtx = made;
        }
        const ctx = this._graphCtx;
        if (ctx.state !== 'running') {
          this._startGraphContext(ctx);
          return null;
        }
        try {
          const source = ctx.createMediaElementSource(this._audio);
          // connect() to this context's own destination with the default
          // indices cannot throw: the Web Audio spec throws only for a node
          // of another context (InvalidAccessError) or an index out of range
          // (IndexSizeError). If it ever did, the element would already be
          // captured by a graph that reaches no speaker; the catch below
          // closes that context and logs the error.
          source.connect(ctx.destination);
          this._outputGraph = { ctx, source };
          this._graphCtx = null;
        } catch (e) {
          // e.g. the element was already captured by another context.
          // Fall back to direct element output for the rest of the run,
          // and close the context this attempt made so no stream stays open.
          this._outputGraphDisabled = true;
          this._graphCtx = null;
          this._closeUnusedContext(ctx);
          this._handlePlayError(this._currentPath, e);
          return null;
        }
        return ctx;
      }
      const { ctx } = this._outputGraph;
      if (ctx.state === 'suspended') this._resumeOutputGraph(ctx);
      return ctx;
    }

    // First resume of a new context, before the element is captured. A
    // refusal is the one point where falling back is still possible:
    // close the context, log it, and keep the element's own output.
    _startGraphContext(ctx) {
      if (this._graphStarting) return;
      const refused = (e) => {
        this._graphStarting = false;
        this._outputGraphDisabled = true;
        this._graphCtx = null;
        this._closeUnusedContext(ctx);
        const detail = e && e.message ? e.message : String(e);
        this._handlePlayError(this._currentPath, new Error(`audio output did not start, playing directly instead: ${detail}`));
      };
      if (typeof ctx.resume !== 'function') { refused(new Error('no resume()')); return; }
      this._graphStarting = true;
      try {
        const r = ctx.resume();
        if (r && typeof r.then === 'function') r.then(() => { this._graphStarting = false; }, refused);
        else this._graphStarting = false;
      } catch (e) { refused(e); }
    }

    // Resume the built graph. With autoplay allowed (main.js) a running
    // context is suspended only if something calls suspend(), which this
    // player never does, so this is defensive. A refusal is logged; the
    // element cannot go back to its own output (see _ensureOutputGraph),
    // so the next play tries the resume again.
    _resumeOutputGraph(ctx) {
      if (this._graphResuming || typeof ctx.resume !== 'function') return;
      const refused = (e) => {
        this._graphResuming = false;
        const detail = e && e.message ? e.message : String(e);
        this._handlePlayError(this._currentPath, new Error(`audio output could not resume: ${detail}`));
      };
      this._graphResuming = true;
      try {
        const r = ctx.resume();
        if (r && typeof r.then === 'function') r.then(() => { this._graphResuming = false; }, refused);
        else this._graphResuming = false;
      } catch (e) { refused(e); }
    }

    // ---- Public API ---------------------------------------------------

    getCurrentPath() { return this._currentPath; }
    isCurrentManual() { return this._currentIsManual; }

    isIdle() {
      const a = this._audio;
      if (!a) return true;
      if (!this._currentPath) return !a.src || a.ended || a.paused;
      // Once a clip has been selected, treat it as busy until it ends,
      // errors, is aborted, or play() rejects. During Chromium's local
      // file load gap `paused` can still be true at currentTime=0; calling
      // this idle let renderer queue updates start another clip, producing
      // active-dot flashes with no audible playback.
      return !a.src || a.ended;
    }

    isUserScrubbing() { return this._userScrubbing; }

    // HB4 — exposes whether the audio element is currently paused
    // because an external app (Wispr Flow / Voice Access / VoIP) grabbed
    // the mic. Renderer's heartbeat + transcript-watcher check this so
    // no new ambient clips get synthesised WHILE the user is dictating
    // — otherwise those clips pile up in the queue and all burst-play
    // the moment the user releases the dictation hotkey.
    isSystemAutoPaused() { return !!(this._micCaptured || this._systemAutoPaused); }

    // Master volume (0.0–1.0). Applies to every subsequent play AND the
    // currently-playing clip if any. Heartbeat clips stay at 0.45× the
    // master, body/tool clips at 1.0× the master, so the relative mix
    // stays sane across the full range.
    setMasterVolume(v) {
      const clamped = Math.max(0, Math.min(1, Number(v)));
      if (!Number.isFinite(clamped)) return;
      this._masterVolume = clamped;
      if (this._audio && this._audio.src) {
        const fn = this._currentPath ? this._currentPath.split(/[\\/]/).pop() : '';
        const isHeartbeat = !!fn && this._clipPaths
          && typeof this._clipPaths.isHeartbeatClip === 'function'
          && this._clipPaths.isHeartbeatClip(fn);
        this._audio.volume = (isHeartbeat ? 0.45 : 1.0) * clamped;
      }
    }

    // Another app has the mic. Suppress new playback even if nothing is
    // currently playing, and pause any in-flight clip.
    systemAutoPause() {
      // mic-watcher source — owns _micCaptured exclusively. Don't touch
      // _systemAutoPaused (that's mediaSession territory).
      this._micCaptured = true;
      this._clearPlayStartTimeout();
      // Pause the in-flight clip if there is one. Guarded because
      // pausing an ended / src-less <audio> is a no-op in Chromium
      // but pause() throws NotAllowedError mid-teardown in rare races.
      if (!this._audio || !this._audio.src || this._audio.ended) return;
      if (this._audio.paused) return;
      try { this._audio.pause(); } catch {}
    }

    // Mic released: resume the paused clip or drain clips that arrived
    // while playback was suppressed.
    systemAutoResume() {
      // mic-watcher source — clears its own flag only. If mediaSession
      // independently paused us during the mic window, leave that state
      // alone (don't hijack an OS-level pause).
      if (!this._micCaptured) return;
      this._micCaptured = false;
      if (this._systemAutoPaused) return;  // OS pause still active — respect it
      if (this._audio && this._audio.src && this._audio.paused && !this._audio.ended) {
        try {
          const p = this._currentPath;
          this._armPlayStartTimeout(p);
          this._ensureOutputGraph();
          const r = this._audio.play();
          if (r && typeof r.then === 'function') {
            r.then(() => this._clearPlayStartTimeout(p))
              .catch((e) => this._handlePlayError(p, e));
          }
        } catch (e) { this._handlePlayError(this._currentPath, e); }
      } else {
        // Nothing was mid-clip when the mic grab happened — drain any
        // queue that accumulated during the window.
        try { this._onPlayNextPending(); } catch {}
      }
    }

    playPath(p, manual = false, userClick = false) {
      const queue = this._getQueue();
      const idx = queue.findIndex((f) => f.path === p);
      if (idx < 0) return false;
      // A real dot / transcript click replaces a running recap — the user
      // changed their mind about what to hear. Recap clips themselves play
      // with (manual=false, userClick=true) and priority J clips with
      // (manual=true, userClick=false), so neither trips this.
      if (manual && userClick) this._endRecap('user-click');
      if (userClick) {
        // A real user action should unstick a stale OS/media-session pause.
        // Mic capture remains authoritative via _micCaptured.
        this._systemAutoPaused = false;
      }
      // Suppress passive arrivals while another app owns audio focus; an
      // explicit user click still wins.
      if ((this._micCaptured || this._systemAutoPaused) && !userClick) {
        return false;
      }
      this._onPlayStart(p, { manual, userClick });  // triggers cancelAutoDelete
      this._currentPath = p;
      this._currentIsManual = manual;
      this._currentIsUserClick = userClick;
      this._audio.src = this._fileUrl(p);
      this._audio.currentTime = 0;
      this._audio.playbackRate = this._getPlaybackSpeed();
      // HB3 — heartbeat clips (H- prefix) play quieter than body /
      // tool-narration clips. They're ambient filler during silent
      // stretches, not primary content, and should fade into the
      // background rather than compete with the response audio.
      // Tool narrations (T- prefix) stay at full volume — they describe
      // real activity the user wants to hear.
      const fn = p ? p.split(/[\\/]/).pop() : '';
      const isHeartbeat = !!fn && this._clipPaths
        && typeof this._clipPaths.isHeartbeatClip === 'function'
        && this._clipPaths.isHeartbeatClip(fn);
      this._audio.volume = (isHeartbeat ? 0.45 : 1.0) * this._masterVolume;
      // Mark heard synchronously so dots update the moment playback is requested.
      this._markPlayed(p);
      this._markHeard(p);
      if (manual) this._markManualPlayed(p);
      this._removePending(p);
      this._onRenderDots();
      const failStarted = (e) => {
        this._clearPlayStartTimeout(p);
        this._handlePlayError(p, e);
        if (this._currentPath === p) {
          try { this._audio.pause(); } catch {}
          try { this._audio.src = ''; } catch {}
          this._currentPath = null;
          this._currentIsManual = false;
          this._currentIsUserClick = false;
          try { this._onPlaybackStop(p, { reason: 'play-rejected' }); } catch {}
          if (this._continueRecap(false)) return;
          try { this._onPlayNextPending(); } catch {}
        }
      };
      this._armPlayStartTimeout(p);
      this._ensureOutputGraph();
      const playPromise = this._audio.play();
      if (playPromise && typeof playPromise.then === 'function') {
        playPromise
          .then(() => this._clearPlayStartTimeout(p))
          .catch(failStarted);
      }
      this._updateScrubberMode();
      return true;
    }

    abort() {
      // stop / cancel / mute / delete-current: the whole recap goes too.
      this._endRecap('abort');
      this._abortCurrent('abort');
    }

    // Right-click delete of the clip that is playing: during a recap, move
    // on to the next recap clip instead of killing the whole playlist.
    skipCurrent() {
      if (!this._recap) { this.abort(); return; }
      this._abortCurrent('skip');
      this._continueRecap(true);
    }

    _abortCurrent(reason) {
      const was = this._currentPath;
      this._clearPlayStartTimeout();
      try { this._audio.pause(); } catch {}
      this._audio.src = '';
      this._currentPath = null;
      this._currentIsManual = false;
      this._currentIsUserClick = false;
      if (was) this._onPlaybackStop(was, { reason });
    }

    abortIfAutoPlayed() {
      if (!this._currentPath || this._currentIsManual) return null;
      const was = this._currentPath;
      // A priority J clip interrupted a recap clip: put it back at the head
      // of the playlist so the recap resumes where it left off once the
      // J clip ends (see the _advanceRecap() call in the ended handler).
      if (this._recap) this._recap.unshift(was);
      this._clearPlayStartTimeout();
      try { this._audio.pause(); } catch {}
      this._audio.src = '';
      this._currentPath = null;
      this._currentIsManual = false;
      this._currentIsUserClick = false;
      this._onPlaybackStop(was, { reason: 'abort' });
      return was;
    }

    // ---- Public playback-control surface (used by the play/pause/back
    // toolbar buttons AND by the voice-command dispatch in
    // app/renderer.js once a 'hey jarvis play' / 'pause' / 'next' /
    // 'back' / 'stop' / 'cancel' arrives). Each method is idempotent
    // and safe to invoke when nothing is playing.

    pause() {
      this._clearPlayStartTimeout();
      if (this._audio.src && !this._audio.paused) {
        try { this._audio.pause(); } catch {}
      }
    }

    resume() {
      if (this._audio.src && this._audio.paused && !this._audio.ended) {
        this._systemAutoPaused = false;
        const p = this._currentPath;
        this._armPlayStartTimeout(p);
        this._ensureOutputGraph();
        const r = this._audio.play();
        if (r && typeof r.then === 'function') {
          r.then(() => this._clearPlayStartTimeout(p))
            .catch((e) => this._handlePlayError(p, e));
        }
        return;
      }
      // Nothing currently paused — fall through to "play next unheard".
      this._playFirstUnheard();
    }

    togglePause() {
      if (!this._audio.src) {
        this._playFirstUnheard();
        return;
      }
      if (this._audio.paused) {
        this.resume();
      } else {
        this.pause();
      }
    }

    next() {
      // Voice "next" during a recap = skip to the next recap clip.
      if (this._recap) { this.skipCurrent(); return; }
      const queue = this._getQueue();
      const heard = this._getHeardPaths();
      const unheard = queue
        .filter((f) => !heard.has(f.path))
        .sort((a, b) => a.mtime - b.mtime);
      const target = unheard[0];
      if (target) this.playPath(target.path, true, true);
    }

    back() {
      this._audio.currentTime = Math.max(0, this._audio.currentTime - 10);
    }

    forward() {
      if (!isFinite(this._audio.duration)) return;
      this._audio.currentTime = Math.min(
        this._audio.duration,
        this._audio.currentTime + 10,
      );
    }

    // Voice-command vocabulary aliases. 'stop' and 'cancel' both map
    // to abort() — distinct in the spoken grammar (user might say
    // either) but identical at the player level: cut the wire,
    // discard the in-flight clip.
    stop() { this.abort(); }
    cancel() { this.abort(); }

    // ---- Session recap playlist (2026-10-05) --------------------------
    // startRecap(paths): play `paths` (queue paths, playback order) back to
    // back. Whatever is playing now is cut off — the user asked for a
    // catch-up. Each clip plays with manual=false / userClick=true: the
    // small auto-dot visual, but user-click semantics (mic-capture bypass,
    // and once the playlist is exhausted the normal auto-continue picks up
    // anything that arrived meanwhile). The playlist survives a priority
    // J-clip interruption and is dropped by any real user action (dot
    // click, stop / cancel, next).
    startRecap(paths) {
      const queue = this._getQueue();
      const list = (Array.isArray(paths) ? paths : [])
        .filter((p) => typeof p === 'string' && queue.some((f) => f.path === p));
      if (!list.length) return false;
      // A second recap while one is running replaces it. Report the
      // superseded remainder (minus anything the new playlist re-uses) so
      // the renderer can prune those staged copies — without the filter
      // the renderer would schedule deletes for clips we are about to play.
      if (this._recap) {
        const superseded = this._recap.filter((p) => !list.includes(p));
        const current = this._currentPath;
        this._recap = null;
        try { this._onRecapEnd({ remaining: superseded, current, next: list.slice(), reason: 'replaced' }); } catch {}
      }
      if (this._currentPath) this._abortCurrent('recap');
      // A highlight-to-speak clip that arrived during the staging round
      // trip goes first; the whole playlist waits and resumes after it.
      if (this._hasPriorityPending()) {
        this._recap = list.slice();
        try { this._onPlayNextPending(); } catch {}
        if (this._currentPath) return true;
      }
      this._recap = list.slice(1);
      if (this.playPath(list[0], false, true)) return true;
      return this._advanceRecap();
    }

    isRecapActive() { return this._recap !== null; }

    // Paths the recap still has to play (excludes the current clip).
    recapRemaining() { return this._recap ? this._recap.slice() : []; }

    cancelRecap() { this._endRecap('cancel'); }

    _endRecap(reason) {
      const remaining = this._recap;
      this._recap = null;
      if (!remaining) return;
      try {
        this._onRecapEnd({ remaining: remaining.slice(), current: this._currentPath, next: null, reason });
      } catch {}
    }

    // Shared "what plays now that the current clip stopped" rule for the
    // recap. Priority (J) clips always win: if the renderer holds one, hand
    // the turn to playNextPending (the playlist stays intact and resumes
    // after). Otherwise walk the playlist; when it is exhausted hand off to
    // playNextPending too. Returns false only when no recap was involved.
    _continueRecap(recapWasActive) {
      if (this._recap && this._hasPriorityPending()) {
        try { this._onPlayNextPending(); } catch {}
        // Only claim the turn if the renderer actually started the priority
        // clip (its file may have vanished); otherwise keep the playlist going.
        if (this._currentPath) return true;
      }
      if (this._advanceRecap()) return true;
      if (recapWasActive) { this._onPlayNextPending(); return true; }
      return false;
    }

    // Play the next recap clip that is still in the queue. Returns true
    // when one started; clears the playlist and returns false when it is
    // exhausted (or nothing is left on disk) so callers fall through to the
    // normal next-clip logic.
    _advanceRecap() {
      if (!this._recap) return false;
      const queue = this._getQueue();
      while (this._recap.length) {
        const next = this._recap.shift();
        if (!queue.some((f) => f.path === next)) continue;
        if (this.playPath(next, false, true)) return true;
      }
      this._endRecap('exhausted');
      return false;
    }

    _playFirstUnheard() {
      const queue = this._getQueue();
      const heard = this._getHeardPaths();
      const unheard = queue
        .filter((f) => !heard.has(f.path))
        .sort((a, b) => a.mtime - b.mtime);
      const target = unheard[0] || queue[0];
      if (target) this.playPath(target.path, true, true);
    }

    // Wraps the native AudioContext to emit a two-tone cue on listening
    // start/stop. Exposed publicly so renderer can wire onListeningState
    // straight to this method.
    playToggleTone(on) {
      try {
        // Reuse the persistent output context when it exists, so a tone is
        // not one more OS stream create/destroy cycle (same audiodg leak as
        // per-clip streams). Only a one-off context is closed afterwards.
        const shared = this._outputGraph ? this._outputGraph.ctx : null;
        const ctx = shared || this._audioContextFactory();
        if (!ctx) return;
        const play = (freq, start, duration) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'sine';
          osc.frequency.value = freq;
          gain.gain.setValueAtTime(0, ctx.currentTime + start);
          gain.gain.linearRampToValueAtTime(0.15, ctx.currentTime + start + 0.01);
          gain.gain.linearRampToValueAtTime(0, ctx.currentTime + start + duration);
          osc.connect(gain).connect(ctx.destination);
          osc.start(ctx.currentTime + start);
          osc.stop(ctx.currentTime + start + duration);
        };
        if (on) { play(660, 0, 0.12); play(880, 0.1, 0.14); }
        else    { play(880, 0, 0.12); play(440, 0.1, 0.16); }
        if (!shared) setTimeout(() => ctx.close(), 500);
      } catch {}
    }

    positionScrubberMascot() { this._positionScrubberMascot(); }

    emitDemoSpinnerVerbCloud(now = performance.now(), options = {}) {
      this._emitSpinnerVerbCloud(now, { force: true, ...options });
    }

    // ---- Mount / Unmount ---------------------------------------------

    _onMount() {
      this._wireButtons();
      this._wireAudioPlayState();
      this._wireAudioEnded();
      this._wireAudioError();
      this._wireStallRecovery();
      this._wireDeviceChange();
      this._wireScrubberRafHooks();
      this._wireScrubberInput();
      this._wireWindowResize();
      // Initial position on load.
      this._positionScrubberMascot();
    }

    _onUnmount() {
      if (this._scrubberRafId !== null) {
        cancelAnimationFrame(this._scrubberRafId);
        this._scrubberRafId = null;
      }
      if (this._stallRecoveryTimer) {
        clearTimeout(this._stallRecoveryTimer);
        this._stallRecoveryTimer = null;
      }
      this._clearPlayStartTimeout();
      if (this._scrubDirTimer) {
        clearTimeout(this._scrubDirTimer);
        this._scrubDirTimer = null;
      }
    }

    // ---- Buttons ------------------------------------------------------

    _wireButtons() {
      // Button handlers delegate to the same public methods that
      // voice-command dispatch in app/renderer.js calls. Single source
      // of truth for "what does play / pause / back / forward do".
      if (this._playPauseBtn) {
        this._on(this._playPauseBtn, 'click', () => this.togglePause());
      }
      if (this._back10Btn) {
        this._on(this._back10Btn, 'click', () => this.back());
      }
      if (this._fwd10Btn) {
        this._on(this._fwd10Btn, 'click', () => this.forward());
      }
    }

    // ---- Play / pause icons ------------------------------------------

    _setPlayPauseIcons(isPlaying) {
      if (this._playIcon)  this._playIcon.classList.toggle('hidden', isPlaying);
      if (this._pauseIcon) this._pauseIcon.classList.toggle('hidden', !isPlaying);
    }

    _wireAudioPlayState() {
      this._on(this._audio, 'play',  () => {
        this._clearPlayStartTimeout(this._currentPath);
        this._setPlayPauseIcons(true);
      });
      this._on(this._audio, 'playing', () => this._clearPlayStartTimeout(this._currentPath));
      this._on(this._audio, 'pause', () => this._setPlayPauseIcons(false));
    }

    _clearPlayStartTimeout(path = null) {
      if (path && this._playStartPath && this._playStartPath !== path) return;
      if (this._playStartTimer) {
        clearTimeout(this._playStartTimer);
        this._playStartTimer = null;
      }
      this._playStartPath = null;
    }

    _armPlayStartTimeout(p) {
      if (!p) return;
      this._clearPlayStartTimeout();
      this._playStartPath = p;
      this._playStartTimer = setTimeout(() => {
        this._playStartTimer = null;
        this._playStartPath = null;
        if (this._currentPath !== p) return;
        if (!this._audio || !this._audio.src || this._audio.ended) return;
        if (!this._audio.paused || this._audio.currentTime > 0) return;
        this._handlePlayError(p, new Error(`playback did not start within ${PLAY_START_TIMEOUT_MS}ms`));
        try { this._audio.pause(); } catch {}
        try { this._audio.src = ''; } catch {}
        this._currentPath = null;
        this._currentIsManual = false;
        this._currentIsUserClick = false;
        this._onRenderDots();
        this._updateScrubberMode();
        try { this._onPlaybackStop(p, { reason: 'play-start-timeout' }); } catch {}
        if (this._continueRecap(false)) return;
        try { this._onPlayNextPending(); } catch {}
      }, PLAY_START_TIMEOUT_MS);
      if (typeof this._playStartTimer.unref === 'function') this._playStartTimer.unref();
    }

    // ---- End / error / stall -----------------------------------------

    _wireAudioEnded() {
      this._on(this._audio, 'ended', () => {
        this._setPlayPauseIcons(false);
        const justPlayed = this._currentPath;
        const wasManual = this._currentIsManual;
        const wasUserClick = this._currentIsUserClick;
        // Measured length, handed to the recap archive via onClipEnded so
        // "last N minutes" uses real durations rather than byte estimates.
        const durationSec = Number.isFinite(this._audio.duration) && this._audio.duration > 0
          ? this._audio.duration
          : null;
        this._clearPlayStartTimeout(justPlayed);
        this._currentPath = null;
        this._currentIsManual = false;
        this._currentIsUserClick = false;
        this._onRenderDots();
        this._updateScrubberMode();
        // Both auto-played and manually-played clips get auto-deleted
        // now — only the delay differs. Previously auto-played clips
        // accumulated indefinitely, flooding the toolbar.
        if (justPlayed) this._onClipEnded(justPlayed, { manual: wasManual, durationSec });

        // Session recap: keep walking the playlist before any other
        // continuation rule. Also resumes a recap that a priority J clip
        // interrupted (abortIfAutoPlayed re-queued the cut-off clip). When
        // the playlist is exhausted go to playNextPending, NOT the
        // forward-in-time continuation below: the staged copies carry
        // fresh mtimes, so "everything newer than the clip that just ended"
        // would replay the whole recap a second time.
        if (this._continueRecap(this._recap !== null)) return;

        // v0.3.6 — user-click continuation. When a clip started by a
        // user click ends, and auto_continue_after_click is on, play
        // the next clip strictly forward in time (mtime > justPlayed's)
        // regardless of played state. Chains so the continuation keeps
        // honouring the setting for the whole run.
        //
        // Why not go through playNextPending's fallback branch? Fallback
        // filters out played clips — so after a full queue has been
        // heard once, fallback finds nothing and the continuation dies
        // on the first clip. Users then face a "click exercise" to
        // re-listen. This branch reads "forward in time" instead of
        // "any unplayed", so State C (everything already heard, click
        // one to replay) works.
        //
        // State B (interrupt during auto-play by clicking mid-queue)
        // also routes here: click #3 mid-#1 → #3 plays → ended fires
        // with wasUserClick=true → next forward is #4 → plays → … →
        // #N. Clips #1/#2 stay unplayed; the user explicitly chose to
        // start from #3.
        //
        // Priority (hey-jarvis) clips set currentIsManual=true but
        // userClick=false, so they always fall through to
        // playNextPending to preserve the existing priority-drain-then-
        // resume behaviour — unless a recap is running, in which case
        // _continueRecap above resumed the playlist (after draining any
        // further priority clips first).
        if (wasUserClick && this._getAutoContinueAfterClick()) {
          const queue = this._getQueue();
          const justPlayedClip = queue.find((f) => f.path === justPlayed);
          if (justPlayedClip) {
            const next = queue
              .filter((f) =>
                f.mtime > justPlayedClip.mtime
                && !this._isPathSessionMuted(f.path)
                && !this._isPathSessionStale(f.path))
              .sort((a, b) => a.mtime - b.mtime)[0];
            if (next) {
              // Pass manual=false so the dot-size differential (#42) shows
              // the SMALL inner dot for the continuation — only the user's
              // initial click is "manual" in the visual sense; everything
              // chained after is autoplay-from-queue. userClick=true is
              // preserved so the auto-continue-after-click chain keeps
              // chaining (the wasUserClick check on the next ended event
              // reads from _currentIsUserClick, not _currentIsManual).
              this.playPath(next.path, false, true);
              return;
            }
            // No more forward clips — chain complete, stop cleanly.
            return;
          }
        }

        // Always call playNextPending: it picks from priority → pending
        // → fallback scan of unplayed clips still sitting in queue. The
        // old gate skipped the fallback entirely when both explicit
        // queues were empty, leaving unplayed arrivals stranded after a
        // manually-started clip ended.
        this._onPlayNextPending();
      });
    }

    _wireAudioError() {
      this._on(this._audio, 'error', () => {
        this._setPlayPauseIcons(false);
        const failed = this._currentPath;
        this._clearPlayStartTimeout(failed);
        try { this._audio.pause(); } catch {}
        try { this._audio.src = ''; } catch {}
        this._currentPath = null;
        this._currentIsManual = false;
        this._currentIsUserClick = false;
        this._onRenderDots();
        this._updateScrubberMode();
        if (failed) this._onPlaybackStop(failed, { reason: 'error' });
        if (failed && this._continueRecap(false)) return;
        this._onPlayNextPending();
      });
    }

    _wireStallRecovery() {
      // Audit R21: the browser fires `stalled` when the media element
      // hasn't received data for a while, and `waiting` when readyState
      // drops below HAVE_FUTURE_DATA. Under normal desktop conditions
      // (local .mp3 files) these are rare — but they DO happen when the
      // clip file is being written on a slow disk, or when a USB audio
      // device is reconnecting, or when antivirus software briefly
      // blocks reads. Without these handlers the toolbar just stops
      // mid-clip with no visible recovery.
      //
      // Strategy: wait ~3 s for the stall to resolve on its own (file
      // might be mid-flush); if we're still stuck, skip to the next
      // clip so the user isn't stranded.
      const arm = () => this._armStallRecovery();
      const cancel = () => this._cancelStallRecovery();
      this._on(this._audio, 'stalled', arm);
      this._on(this._audio, 'waiting', arm);
      this._on(this._audio, 'playing', cancel);
      this._on(this._audio, 'canplay', cancel);
      this._on(this._audio, 'ended',   cancel);
    }

    _armStallRecovery() {
      if (this._stallRecoveryTimer) return;  // already armed
      this._stallRecoveryTimer = setTimeout(() => {
        this._stallRecoveryTimer = null;
        // Only act if we're still playing the same clip and haven't
        // made forward progress.
        if (this._audio.src && this._audio.paused === false && this._audio.readyState < 3) {
          const p = this._currentPath;
          this._clearPlayStartTimeout(p);
          try { this._audio.pause(); } catch {}
          this._audio.src = '';
          this._currentPath = null;
          this._currentIsManual = false;
          if (p) this._markPlayed(p);  // don't loop on the same broken clip
          this._onRenderDots();
          if (p) this._onPlaybackStop(p, { reason: 'stall' });
          if (p && this._continueRecap(false)) return;
          this._onPlayNextPending();
        }
      }, STALL_RECOVERY_MS);
    }

    _cancelStallRecovery() {
      if (this._stallRecoveryTimer) {
        clearTimeout(this._stallRecoveryTimer);
        this._stallRecoveryTimer = null;
      }
    }

    // ---- Device change -----------------------------------------------

    _wireDeviceChange() {
      // Audit R30: devicechange fires when the user plugs / unplugs
      // headphones, switches default audio device, starts a Bluetooth
      // session, etc. The <audio> element binds to whatever output was
      // default at play() time — so if we're mid-clip when the device
      // changes, the audio can either keep playing out of a now-hidden
      // endpoint OR go silent. Re-bind by nudging currentTime; Chromium
      // re-picks the default output on the next frame.
      try {
        if (typeof navigator !== 'undefined'
            && navigator.mediaDevices
            && typeof navigator.mediaDevices.addEventListener === 'function') {
          this._on(navigator.mediaDevices, 'devicechange', () => {
            // Nudge currentTime so Chromium re-binds to whatever the new
            // default output device is (headphone plug-in, BT session,
            // etc.). DON'T force .play() here — a device-change event
            // also fires when another app claims the microphone for
            // communications (Wispr Flow dictation, VoIP call, Windows
            // Voice Access). If Chromium's audio-focus subsystem decides
            // to pause us on that grab, a forced play() would fight the
            // pause: user hears audio bleeding over their dictation.
            if (!this._audio.src || this._audio.ended || this._audio.paused) return;
            const ct = this._audio.currentTime;
            try {
              this._audio.currentTime = Math.max(0, ct - 0.001);
            } catch {}
          });
        }
      } catch {}

      // Declare our audio category so Chromium applies the right focus
      // policy when another app claims audio (comms dictation tools, VoIP,
      // etc.). 'playback' tells Chromium we're long-form media that
      // should yield to communications audio. Newer Chromium honours
      // this by auto-pausing our <audio> on comms-focus loss and
      // auto-resuming on focus gain — exactly the push-to-talk UX.
      try {
        if (typeof navigator !== 'undefined' && navigator.audioSession) {
          navigator.audioSession.type = 'playback';
        }
      } catch {}

      // MediaSession action handlers — Chromium's audio-focus subsystem
      // surfaces via these when the OS asks the page to pause/resume
      // (hardware media keys, notification-shelf controls, communications
      // focus changes). We distinguish system-initiated pauses (remember
      // to auto-resume) from user-initiated ones (stay paused).
      try {
        if (typeof navigator !== 'undefined'
            && navigator.mediaSession
            && typeof navigator.mediaSession.setActionHandler === 'function') {
          navigator.mediaSession.setActionHandler('pause', () => {
            if (!this._audio.src || this._audio.ended || this._audio.paused) return;
            this._systemAutoPaused = true;
            this._clearPlayStartTimeout();
            try { this._audio.pause(); } catch {}
          });
          navigator.mediaSession.setActionHandler('play', () => {
            // Only auto-resume if WE paused via the system handler.
            // Don't hijack a user-intended play button from the OS shelf
            // when audio is already running or explicitly user-paused.
            if (!this._systemAutoPaused) return;
            if (!this._audio.src || !this._audio.paused) return;
            this._systemAutoPaused = false;
            try {
              const p = this._currentPath;
              this._armPlayStartTimeout(p);
              this._ensureOutputGraph();
              const r = this._audio.play();
              if (r && typeof r.then === 'function') {
                r.then(() => this._clearPlayStartTimeout(p))
                  .catch((e) => this._handlePlayError(p, e));
              }
            } catch (e) { this._handlePlayError(this._currentPath, e); }
          });
        }
      } catch {}
    }

    // ---- Scrubber: mascot position + Jarvis mode ---------------------

    _positionScrubberMascot() {
      if (!this._scrubberMascot) return;
      const pct = Number(this._scrubber.value) / Number(this._scrubber.max || 1000);
      const rail = this._scrubber.getBoundingClientRect();
      const wrap = this._scrubberWrap.getBoundingClientRect();
      const usable = Math.max(0, rail.width - MASCOT_W);
      const xInRail = (MASCOT_W / 2) + pct * usable;
      const leftPx = (rail.left - wrap.left) + xInRail;
      this._setDynamicStyle('#scrubberMascot', `left: ${leftPx}px;`);
      // Keep the Jarvis badge on the same rail position — one of the two
      // is always hidden by the .jarvis-mode class, so positioning both
      // is cheap.
      if (this._scrubberJarvis) this._setDynamicStyle('#scrubberJarvis', `left: ${leftPx}px;`);
    }

    // The mascot is reserved for assistant response clips. When the
    // currently-playing audio originated from a highlight-to-speak
    // trigger ("hey jarvis" or Ctrl+Shift+S) — identified by the
    // `-clip-` filename segment — swap the mascot for a plain "J" badge
    // so manual read-aloud clips stay visually distinct. Called whenever
    // currentPath changes.
    _updateScrubberMode() {
      if (!this._scrubberWrap) return;
      const name = this._currentPath ? this._currentPath.split(/[\\/]/).pop() : '';
      const jarvis = !!name && this._clipPaths && this._clipPaths.isClipFile(name);
      this._scrubberWrap.classList.toggle('jarvis-mode', jarvis);

      // Recolour the mascot to the session's primary palette colour
      // while its clip plays. Cleared (falls back to CSS default orange)
      // for J-clips or when nothing is playing, so the Claude-Code homage
      // colour is restored at rest.
      // Typeof guards: test fixtures use stub objects that don't
      // implement the full DOM element API; real browser elements always
      // do. Skipping silently keeps tests passing without special-casing.
      const mascot = this._scrubberMascot;
      if (mascot && typeof mascot.setAttribute === 'function') {
        const key = !jarvis && this._currentPath
          ? this._resolveSessionPaletteKey(this._currentPath)
          : null;
        if (key) {
          mascot.setAttribute('data-palette', key);
        } else if (typeof mascot.removeAttribute === 'function') {
          mascot.removeAttribute('data-palette');
        }
      }
    }

    // ---- Scrubber: rAF tick + verb cloud -----------------------------

    _syncScrubberFromAudio() {
      const a = this._audio;
      if (!this._userScrubbing && isFinite(a.duration) && a.duration > 0) {
        this._scrubber.value = Math.round((a.currentTime / a.duration) * 1000);
        if (this._timeEl) {
          this._timeEl.textContent = `${this._fmt(a.currentTime)} / ${this._fmt(a.duration)}`;
        }
      } else if (!this._userScrubbing) {
        if (this._timeEl) {
          this._timeEl.textContent = `${this._fmt(a.currentTime)} / 0:00`;
        }
      }
      this._positionScrubberMascot();
    }

    // Trail emission — every 850-1500 ms (jittered) while audio is
    // playing forward, drop a random spinner verb just behind the
    // mascot. The word is absolutely positioned inside scrubberWrap;
    // once placed, it stays put while the mascot continues walking
    // forward, so the words look like a trail he's leaving behind.
    // Auto-removed on animationend.
    _emitSpinnerVerbCloud(now, options = {}) {
      if (!this._scrubberWrap || !this._scrubberMascot) return;
      if (!options.force && (this._audio.paused || this._audio.ended || this._userScrubbing)) return;
      if (now < this._nextVerbEmitAt) return;
      const rail = this._scrubber.getBoundingClientRect();
      const wrap = this._scrubberWrap.getBoundingClientRect();
      if (wrap.width <= 0) return;
      const pct = Number(this._scrubber.value) / Number(this._scrubber.max || 1000);
      const usable = Math.max(0, rail.width - MASCOT_W);
      const mascotX = (rail.left - wrap.left) + (MASCOT_W / 2) + pct * usable;

      const word = document.createElement('span');
      word.className = 'scrubber-trail-word';
      word.textContent = this._randomVerb();
      // D2-9 — each word gets a unique id + a rule in the Constructable
      // Stylesheet; the animationend handler removes both the element
      // and the rule so the adopted sheet stays bounded.
      const wordId = 'sp-w-' + (++this._spinnerWordCounter);
      word.id = wordId;
      this._setDynamicStyle(`#${wordId}`, `left: ${mascotX}px;`);
      this._scrubberWrap.appendChild(word);
      word.addEventListener('animationend', () => {
        word.remove();
        this._setDynamicStyle(`#${wordId}`, null);
      }, { once: true });

      const fixedIntervalMs = Number(options.intervalMs);
      this._nextVerbEmitAt = now + (
        Number.isFinite(fixedIntervalMs) && fixedIntervalMs > 0
          ? fixedIntervalMs
          : 850 + Math.random() * 650
      );
    }

    _scrubberTick() {
      this._syncScrubberFromAudio();
      this._emitSpinnerVerbCloud(performance.now());
      if (!this._audio.paused && !this._audio.ended) {
        this._scrubberRafId = requestAnimationFrame(() => this._scrubberTick());
      } else {
        this._scrubberRafId = null;
      }
    }

    _startScrubberRaf() {
      if (this._scrubberRafId === null) {
        this._scrubberRafId = requestAnimationFrame(() => this._scrubberTick());
      }
    }

    _wireScrubberRafHooks() {
      // Scrubber + time-readout smooth updater. Built-in `timeupdate`
      // only fires ~4×/sec → the mascot visibly jumped in 250 ms chunks.
      // Drive it from requestAnimationFrame for buttery motion. rAF
      // auto-pauses on hidden windows (no CPU wasted when the bar isn't
      // visible).
      this._on(this._audio, 'play', () => {
        if (this._scrubberWrap) this._scrubberWrap.classList.add('walking');
        this._startScrubberRaf();
      });
      this._on(this._audio, 'playing', () => {
        if (this._scrubberWrap) this._scrubberWrap.classList.add('walking');
        this._startScrubberRaf();
      });
      this._on(this._audio, 'pause', () => {
        if (this._scrubberWrap) this._scrubberWrap.classList.remove('walking');
        this._syncScrubberFromAudio();
      });
      this._on(this._audio, 'ended', () => {
        if (this._scrubberWrap) this._scrubberWrap.classList.remove('walking');
        this._syncScrubberFromAudio();
      });
      this._on(this._audio, 'seeking', () => this._syncScrubberFromAudio());
      this._on(this._audio, 'timeupdate', () => {
        if (this._scrubberRafId === null) this._syncScrubberFromAudio();
      });
      this._on(this._audio, 'loadedmetadata', () => {
        if (this._timeEl) {
          this._timeEl.textContent = `0:00 / ${this._fmt(this._audio.duration)}`;
        }
      });
    }

    // ---- Scrubber input + direction detection ------------------------

    _clearScrubDir() {
      if (this._scrubberWrap) {
        this._scrubberWrap.classList.remove('scrubbing', 'scrubbing-forward', 'scrubbing-backward');
      }
      this._scrubDirTimer = null;
    }

    _setScrubDir(dir) {
      if (!this._scrubberWrap) return;
      this._scrubberWrap.classList.add('scrubbing');
      if (dir > 0) {
        this._scrubberWrap.classList.add('scrubbing-forward');
        this._scrubberWrap.classList.remove('scrubbing-backward');
      } else if (dir < 0) {
        this._scrubberWrap.classList.add('scrubbing-backward');
        this._scrubberWrap.classList.remove('scrubbing-forward');
      }
      if (this._scrubDirTimer) clearTimeout(this._scrubDirTimer);
      this._scrubDirTimer = setTimeout(() => this._clearScrubDir(), 160);
    }

    _wireScrubberInput() {
      if (!this._scrubber) return;
      this._on(this._scrubber, 'mousedown', () => {
        this._userScrubbing = true;
        this._lastScrubberValue = Number(this._scrubber.value);
      });
      this._on(this._scrubber, 'mouseup', () => {
        if (isFinite(this._audio.duration)) {
          this._audio.currentTime = (this._scrubber.value / 1000) * this._audio.duration;
        }
        this._userScrubbing = false;
        this._clearScrubDir();
        this._positionScrubberMascot();
      });
      this._on(this._scrubber, 'input', () => {
        const newVal = Number(this._scrubber.value);
        const dir = newVal - this._lastScrubberValue;
        if (dir !== 0) this._setScrubDir(dir);
        this._lastScrubberValue = newVal;
        if (isFinite(this._audio.duration)) {
          const t = (this._scrubber.value / 1000) * this._audio.duration;
          if (this._timeEl) {
            this._timeEl.textContent = `${this._fmt(t)} / ${this._fmt(this._audio.duration)}`;
          }
        }
        this._positionScrubberMascot();
      });
      // Keyboard arrows fire 'change' not 'input' on some Chromium
      // builds — catch both so keyboard seeking also flips the mascot
      // correctly.
      this._on(this._scrubber, 'change', () => this._positionScrubberMascot());
    }

    _wireWindowResize() {
      // Re-position on window resize (bar resizes when settings panel
      // opens).
      if (typeof window !== 'undefined') {
        this._on(window, 'resize', () => this._positionScrubberMascot());
      }
    }
  }

  return { AudioPlayer };
}));
