/* ============================================================
   Kanavu v19 — Batch 1 UI layer (staged only)
   ------------------------------------------------------------
   Loaded AFTER kanavu-social.js. index.html calls
       window.KanavuV19.init(worldApi, mp)
   right after KanavuSocial.init(worldApi, mp). If that call never
   comes, a fallback poller self-inits from window.worldApi once the
   game screen has been visible for ~3s (mp then = window.mp || null).

   Everything is guarded: no mp (guest), no worldApi, or a partial
   KanavuSocial must never throw. Social features are reached only
   through KanavuSocial.* exports, each checked before calling.

   Storage keys (all localStorage, all local-first / async-friendly):
     kanavu-feelings-v1     Feeling Hill drops (see FEELINGS below)
     kanavu-demo-seed       set once demo partner feelings are seeded
     kanavu-partner-tz      partner IANA timezone (default Asia/Tbilisi)
     kanavu-today-v1        today's question + my answer
     kanavu-ritual-v1       good morning / good night paired days
     kanavu_anniversary     existing key — days together
     kanavu-meet-date       optional next-meet date (countdown)
     kanavu-secret-code-v1  Secret Code game state
     kanavu-guess-me-v1     Guess Me game state

   Multiplayer messages (mp.sendMsg / mp.onMessage, broadcast only):
     'feeling'     { id, feeling, emoji, note, at }
     'secret-code' { action: 'set'|'guess'|'result', mode, code?,
                     guess?, hearts?, stars?, triesUsed?, won? }
     'guess-me'    { action: 'predict'|'pick', round, pairId, choice }
   Broadcast is fire-and-forget: a partner who is offline misses it.
   Real async ("they guess when they wake up") needs a persisted
   table — see the handoff notes for the exact fields.
   ============================================================ */
(function () {
  'use strict';

  /* ---------------- state ---------------- */
  var worldApi = null;
  var mp = null;
  var inited = false;
  var handlersBound = false;
  var currentTab = 'map';
  var barHoldUntil = 0;          // tap-to-restore suppresses auto-dim
  var pickedFeeling = null;      // Feeling Hill selection
  var clockTimer = null;

  /* ---------------- tiny helpers ---------------- */
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function lsGet(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      if (raw == null) return fallback;
      return JSON.parse(raw);
    } catch (e) { return fallback; }
  }
  function lsSet(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
  }
  function lsRaw(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }
  function uid() {
    return 'v19-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }
  function todayKey(d) {
    d = d || new Date();
    var m = d.getMonth() + 1, day = d.getDate();
    return d.getFullYear() + '-' + (m < 10 ? '0' : '') + m + '-' + (day < 10 ? '0' : '') + day;
  }
  function social() { return window.KanavuSocial || null; }
  function callSocial(name) {
    var s = social();
    if (s && typeof s[name] === 'function') {
      try { return s[name].apply(s, Array.prototype.slice.call(arguments, 1)); }
      catch (e) { return undefined; }
    }
    return undefined;
  }
  function hasSocial(name) {
    var s = social();
    return !!(s && typeof s[name] === 'function');
  }
  var toastTimer = null;
  function toast(msg) {
    if (hasSocial('toast')) { callSocial('toast', msg); return; }
    var t = $('v19-toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('v19-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('v19-show'); }, 2600);
  }
  function send(type, data) {
    if (mp && typeof mp.sendMsg === 'function') {
      try { return mp.sendMsg(type, data); } catch (e) { return false; }
    }
    return false;
  }
  function myName() {
    try {
      if (worldApi && worldApi.getPlayerName) return worldApi.getPlayerName() || 'You';
    } catch (e) {}
    return 'You';
  }
  function partnerName() {
    try {
      if (worldApi && worldApi.getPartnerName) return worldApi.getPartnerName() || 'Your partner';
    } catch (e) {}
    return 'Your partner';
  }
  function partnerOnline() {
    try {
      if (worldApi && typeof worldApi.isPartnerOnline === 'function') return !!worldApi.isPartnerOnline();
      if (worldApi && worldApi.phase3 && worldApi.phase3.isPartnerOnline) {
        return !!worldApi.phase3.isPartnerOnline();
      }
      if (mp && typeof mp.getPartner === 'function') return !!mp.getPartner();
    } catch (e) {}
    return false;
  }
  function spawnHearts(n) {
    try { if (worldApi && worldApi.spawnHearts) worldApi.spawnHearts(n || 8); } catch (e) {}
  }
  function relTime(at) {
    var diff = Date.now() - at;
    if (diff < 60 * 1000) return 'just now';
    if (diff < 60 * 60 * 1000) return Math.floor(diff / 60000) + ' min ago';
    if (diff < 24 * 60 * 60 * 1000) return Math.floor(diff / 3600000) + ' hr ago';
    var d = Math.floor(diff / 86400000);
    return d === 1 ? 'yesterday' : d + ' days ago';
  }

  /* ============================================================
     FEELINGS — data + storage
     kanavu-feelings-v1: [{ id, feeling, emoji, note,
                             from: 'me'|'partner', at (ms),
                             seen, responded, demo? }]
     ============================================================ */
  var FEELINGS_MAIN = [
    { id: 'happy',    label: 'Happy',    emoji: '😊' },
    { id: 'in-love',  label: 'In love',  emoji: '🥰' },
    { id: 'funny',    label: 'Funny',    emoji: '😂' },
    { id: 'sad',      label: 'Sad',      emoji: '🥺' },
    { id: 'mad',      label: 'Mad',      emoji: '😤' },
    { id: 'hug',      label: 'Hug',      emoji: '🤗' }
  ];
  var FEELINGS_FLIRTY = [
    { id: 'wink',        label: 'Wink',            emoji: '😉' },
    { id: 'blush',       label: 'Blush',           emoji: '☺️' },
    { id: 'butterflies', label: 'Butterflies',     emoji: '🦋' },
    { id: 'cheek-kiss',  label: 'Kiss on cheek',   emoji: '😘' },
    { id: 'thinking',    label: 'Thinking of you', emoji: '💭' }
  ];
  var ALL_FEELINGS = FEELINGS_MAIN.concat(FEELINGS_FLIRTY);
  function feelingById(id) {
    for (var i = 0; i < ALL_FEELINGS.length; i++) {
      if (ALL_FEELINGS[i].id === id) return ALL_FEELINGS[i];
    }
    return { id: id, label: id, emoji: '💛' };
  }
  var WEEK_MS = 7 * 24 * 60 * 60 * 1000;

  function loadFeelings() {
    var list = lsGet('kanavu-feelings-v1', []);
    return Array.isArray(list) ? list : [];
  }
  function saveFeelings(list) { lsSet('kanavu-feelings-v1', list.slice(-200)); }
  function recentFeelings(list) {
    var cut = Date.now() - WEEK_MS;
    return list.filter(function (f) { return f.at >= cut; });
  }
  function unseenCount() {
    return loadFeelings().filter(function (f) {
      return f.from === 'partner' && !f.seen;
    }).length;
  }

  /* Demo seed: so the hill is never an empty mystery on first open,
     seed 3 partner feelings ONCE — only when the list is empty and
     the kanavu-demo-seed flag has never been set. They are marked
     demo:true and age out into the journal like any other feeling. */
  function seedDemoFeelings() {
    if (lsRaw('kanavu-demo-seed')) return;
    try { localStorage.setItem('kanavu-demo-seed', '1'); } catch (e) {}
    if (loadFeelings().length) return;
    var now = Date.now();
    saveFeelings([
      { id: uid(), feeling: 'in-love', emoji: '🥰', note: 'Left this on your hill for when you wake up',
        from: 'partner', at: now - 5 * 60 * 60 * 1000, seen: false, responded: false, demo: true },
      { id: uid(), feeling: 'thinking', emoji: '💭', note: '',
        from: 'partner', at: now - 26 * 60 * 60 * 1000, seen: false, responded: false, demo: true },
      { id: uid(), feeling: 'happy', emoji: '😊', note: 'Good day here. Tell me about yours?',
        from: 'partner', at: now - 50 * 60 * 60 * 1000, seen: false, responded: false, demo: true }
    ]);
  }

  function pushPileToWorld() {
    try {
      if (worldApi && typeof worldApi.setFeelingPile === 'function') {
        worldApi.setFeelingPile(recentFeelings(loadFeelings()).slice(-30));
      }
    } catch (e) {}
  }

  function dropFeeling(feelingId, note, opts) {
    opts = opts || {};
    var def = feelingById(feelingId);
    var entry = {
      id: uid(), feeling: def.id, emoji: def.emoji,
      note: String(note || '').slice(0, 140),
      from: 'me', at: Date.now(), seen: true, responded: false
    };
    var list = loadFeelings();
    list.push(entry);
    saveFeelings(list);
    pushPileToWorld();
    send('feeling', { id: entry.id, feeling: entry.feeling, emoji: entry.emoji,
                      note: entry.note, at: entry.at });
    if (!opts.quiet) toast(def.emoji + ' Dropped on the Feeling Hill');
    updateBadges();
    return entry;
  }

  function onPartnerFeeling(data) {
    if (!data || !data.feeling) return;
    var list = loadFeelings();
    if (data.id && list.some(function (f) { return f.id === data.id; })) return;
    var def = feelingById(data.feeling);
    list.push({
      id: data.id || uid(), feeling: def.id,
      emoji: data.emoji || def.emoji,
      note: String(data.note || '').slice(0, 140),
      from: 'partner', at: data.at || Date.now(),
      seen: currentTab === 'feeling', responded: false
    });
    saveFeelings(list);
    pushPileToWorld();
    updateBadges();
    if (currentTab === 'feeling') renderFeelingHill();
    if (currentTab === 'home') refreshHome();
    toast(def.emoji + ' ' + partnerName() + ' left a feeling on the hill');
  }

  /* ============================================================
     DOM scaffold (built once)
     ============================================================ */
  var TABS = [
    { id: 'home',      icon: '🏠', label: 'Home' },
    { id: 'map',       icon: '🗺️', label: 'Map' },
    { id: 'customize', icon: '🎨', label: 'Customize' },
    { id: 'games',     icon: '🎮', label: 'Games' },
    { id: 'settings',  icon: '⚙️', label: 'Settings' }
  ];

  function buildDom() {
    if ($('v19-bar')) return;

    var bar = document.createElement('nav');
    bar.id = 'v19-bar';
    bar.setAttribute('aria-label', 'Kanavu');
    bar.innerHTML = TABS.map(function (t) {
      return '<button type="button" class="v19-tab" data-tab="' + t.id + '">' +
        '<span class="v19-tab-icon">' + t.icon + '</span>' +
        '<span>' + t.label + '</span>' +
        (t.id === 'home' ? '<span class="v19-tab-badge" id="v19-home-badge"></span>' : '') +
        '</button>';
    }).join('');
    document.body.appendChild(bar);

    ['home', 'games', 'feeling', 'secret', 'guess'].forEach(function (name) {
      var p = document.createElement('section');
      p.className = 'v19-panel';
      p.id = 'v19-panel-' + name;
      p.innerHTML = '<div class="v19-wrap" id="v19-wrap-' + name + '"></div>';
      document.body.appendChild(p);
    });

    var moments = document.createElement('div');
    moments.id = 'v19-moments';
    moments.innerHTML =
      '<div class="v19-moments-sheet">' +
        '<h3 style="margin:0;text-align:center;font-weight:normal;letter-spacing:.1em;' +
        'text-transform:uppercase;font-size:13px;color:var(--v19-gold-soft)">Moments</h3>' +
        '<button type="button" class="v19-btn v19-btn-block" data-moment="openToday">☀️ Today together</button>' +
        '<button type="button" class="v19-btn v19-btn-block" data-moment="openMood">🌈 Mood check-in</button>' +
        '<button type="button" class="v19-btn v19-btn-block" data-moment="openLetters">💌 Love letters</button>' +
        '<button type="button" class="v19-btn v19-btn-block" data-moment="openDecorate">🌸 Decorate the island</button>' +
        '<button type="button" class="v19-btn v19-btn-block" data-moment="openEmotes">🫶 Emotes</button>' +
        '<button type="button" class="v19-btn v19-btn-block" data-moment="close">Close</button>' +
      '</div>';
    document.body.appendChild(moments);

    var toastEl = document.createElement('div');
    toastEl.id = 'v19-toast';
    document.body.appendChild(toastEl);

    /* ---- bar taps ---- */
    bar.addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('.v19-tab') : null;
      /* Tapping the dimmed strip first restores the bar. */
      if (bar.classList.contains('v19-bar-dim')) {
        bar.classList.remove('v19-bar-dim');
        barHoldUntil = Date.now() + 2500;
        if (!btn) return;
      }
      if (btn) showTab(btn.getAttribute('data-tab'));
    });
    /* Swipe up from the very bottom edge restores a dimmed bar. */
    var touchY = null;
    document.addEventListener('touchstart', function (e) {
      if (e.touches && e.touches[0]) touchY = e.touches[0].clientY;
    }, { passive: true });
    document.addEventListener('touchend', function (e) {
      if (touchY == null || !e.changedTouches || !e.changedTouches[0]) return;
      var endY = e.changedTouches[0].clientY;
      if (touchY > window.innerHeight - 36 && touchY - endY > 24) {
        bar.classList.remove('v19-bar-dim');
        barHoldUntil = Date.now() + 2500;
      }
      touchY = null;
    }, { passive: true });

    moments.addEventListener('click', function (e) {
      if (e.target === moments) { moments.classList.remove('v19-open'); return; }
      var btn = e.target.closest ? e.target.closest('[data-moment]') : null;
      if (!btn) return;
      var action = btn.getAttribute('data-moment');
      moments.classList.remove('v19-open');
      if (action === 'close') return;
      if (hasSocial(action)) { closePanels(); callSocial(action); }
      else toast('That opens from the island in this build 💛');
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' || e.keyCode === 27) {
        moments.classList.remove('v19-open');
        if (currentTab !== 'map') showTab('map');
      }
    });

    /* One delegated handler for every v19 button (data-act). */
    document.addEventListener('click', onActionClick);
  }

  function updateBadges() {
    var n = unseenCount();
    var b = $('v19-home-badge');
    if (b) {
      b.textContent = n > 9 ? '9+' : String(n);
      b.classList.toggle('v19-show', n > 0);
    }
  }

  /* ============================================================
     Tab routing
     ============================================================ */
  function closePanels() {
    ['home', 'games', 'feeling', 'secret', 'guess'].forEach(function (name) {
      var p = $('v19-panel-' + name);
      if (p) p.classList.remove('v19-open');
    });
  }
  function openPanel(name) {
    closePanels();
    var p = $('v19-panel-' + name);
    if (p) { p.classList.add('v19-open'); p.scrollTop = 0; }
  }
  function markActive(tab) {
    var tabs = document.querySelectorAll('#v19-bar .v19-tab');
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].classList.toggle('v19-active', tabs[i].getAttribute('data-tab') === tab);
    }
  }

  function closeLegacyPanels() {
    var cp = $('customize-panel'); if (cp) cp.style.display = 'none';
    var sp = $('set-panel'); if (sp) sp.classList.remove('visible');
  }
  function showTab(tab) {
    currentTab = tab;
    markActive(tab);
    closeLegacyPanels(); /* v19 QA fix: no panel stacking across tabs */
    if (tab === 'home') {
      refreshHome();
      openPanel('home');
    } else if (tab === 'games') {
      renderGames();
      openPanel('games');
    } else if (tab === 'customize') {
      closePanels();
      openCustomize();
    } else if (tab === 'settings') {
      closePanels();
      var sp = $('set-panel');
      if (sp) sp.classList.add('visible');
      else toast('Settings are not on this screen yet');
    } else { /* map — just the island */
      closePanels();
      var sp2 = $('set-panel');
      if (sp2) sp2.classList.remove('visible');
    }
    updateBadges();
  }

  function openCustomize() {
    /* index.html defines openCustomizePanel() globally; prefer it.
       (#set-customize-open's own handler also pokes a #settings-panel
       that may not exist, so clicking it is only the fallback.) */
    if (typeof window.openCustomizePanel === 'function') {
      try { window.openCustomizePanel(); return; } catch (e) {}
    }
    var btn = $('set-customize-open');
    if (btn) { try { btn.click(); return; } catch (e) {} }
    var panel = $('customize-panel');
    if (panel) { panel.style.display = 'block'; return; }
    toast('Customize is not on this screen yet');
  }

  /* Dim the bar while walking; restore when still (or on tap/swipe). */
  function pollMovement() {
    var bar = $('v19-bar');
    if (!bar) return;
    /* Stay out of the way until the game screen is actually up
       (init may be called a beat before it shows). */
    var screen = $('game-screen');
    if (screen) {
      var shown = true;
      try {
        var style = window.getComputedStyle(screen);
        shown = style.display !== 'none' && style.visibility !== 'hidden' &&
          !screen.classList.contains('hidden');
      } catch (e) {}
      bar.style.display = shown ? '' : 'none';
      if (!shown) return;
    }
    var moving = false;
    try {
      var anim = worldApi && worldApi.getPlayerAnim ? worldApi.getPlayerAnim() : null;
      if (typeof anim === 'string') moving = /walk|run|move|bike|wheel/i.test(anim);
      else if (anim) {
        moving = !!(anim.moving || anim.isMoving ||
          (anim.activity && /walk|run|bike|wheel/i.test(anim.activity)));
      }
    } catch (e) {}
    if (moving && currentTab === 'map' && Date.now() > barHoldUntil) {
      bar.classList.add('v19-bar-dim');
    } else if (!moving) {
      bar.classList.remove('v19-bar-dim');
    }
  }

  /* ============================================================
     HOME
     ============================================================ */
  var QUESTIONS = [
    'What small thing made you smile today?',
    'If we had one free hour together right now, what would we do?',
    'What song has been stuck in your head lately?',
    'What is one thing you want us to do on our next call?',
    'What did you eat today that you wish I could taste?',
    'When did you think of me today?',
    'What is something kind someone did for you recently?',
    'If our island had one new place, what should it be?',
    'What are you looking forward to this week?',
    'What is a tiny dream you have for us?',
    'What made today hard, and what made it softer?',
    'Which of our memories would you relive for a day?',
    'What is one thing you are proud of this week?',
    'Tea, coffee, or something sweet — what is your mood today?'
  ];
  function todaysQuestion() {
    var now = new Date();
    var start = new Date(now.getFullYear(), 0, 0);
    var dayOfYear = Math.floor((now - start) / 86400000);
    return QUESTIONS[dayOfYear % QUESTIONS.length];
  }
  function fmtTime(tz) {
    try {
      return new Intl.DateTimeFormat([], {
        hour: 'numeric', minute: '2-digit', timeZone: tz || undefined
      }).format(new Date());
    } catch (e) {
      return new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' }).format(new Date());
    }
  }
  function fmtDay(tz) {
    try {
      return new Intl.DateTimeFormat([], { weekday: 'short', timeZone: tz || undefined }).format(new Date());
    } catch (e) { return ''; }
  }
  function partnerTz() { return lsRaw('kanavu-partner-tz') || 'Asia/Tbilisi'; }
  var TZ_CHOICES = ['Asia/Tbilisi', 'America/Vancouver', 'America/Toronto', 'Asia/Kolkata',
    'Asia/Dubai', 'Europe/London', 'Europe/Berlin', 'America/New_York',
    'America/Los_Angeles', 'Australia/Sydney', 'Asia/Singapore', 'UTC'];

  function greeting() {
    var h = new Date().getHours();
    if (h < 5) return 'Still up';
    if (h < 12) return 'Good morning';
    if (h < 17) return 'Good afternoon';
    if (h < 22) return 'Good evening';
    return 'Good night';
  }

  function ritualState() {
    var r = lsGet('kanavu-ritual-v1', { days: {} });
    if (!r || typeof r !== 'object' || !r.days) r = { days: {} };
    return r;
  }
  function pairedDays(r) {
    return Object.keys(r.days).filter(function (k) {
      return r.days[k] && r.days[k].morning && r.days[k].night;
    }).length;
  }

  function daysBetween(fromKey, toDate) {
    var parts = String(fromKey).split('-');
    if (parts.length !== 3) return null;
    var from = new Date(+parts[0], +parts[1] - 1, +parts[2]);
    if (isNaN(from.getTime())) return null;
    var to = new Date(toDate.getFullYear(), toDate.getMonth(), toDate.getDate());
    return Math.round((to - from) / 86400000);
  }

  function latestGiftOrNote() {
    var feelings = loadFeelings().filter(function (f) { return f.from === 'partner'; });
    var latestFeeling = feelings.length ? feelings[feelings.length - 1] : null;
    var letter = null;
    ['kanavu-letters', 'kanavu_letters', 'kanavu-letters-v1'].forEach(function (key) {
      if (letter) return;
      var v = lsGet(key, null);
      if (Array.isArray(v) && v.length) {
        var last = v[v.length - 1];
        if (last) letter = {
          text: last.text || last.body || last.message || '',
          at: last.at || last.time || last.createdAt || 0
        };
      }
    });
    if (letter && letter.text && (!latestFeeling || letter.at > latestFeeling.at)) {
      return { icon: '💌', title: 'Latest note from ' + partnerName(),
               body: letter.text, at: letter.at };
    }
    if (latestFeeling) {
      var def = feelingById(latestFeeling.feeling);
      return { icon: latestFeeling.emoji || def.emoji,
               title: partnerName() + ' felt ' + def.label.toLowerCase(),
               body: latestFeeling.note || '', at: latestFeeling.at };
    }
    return null;
  }

  function refreshHome() {
    var wrap = $('v19-wrap-home');
    if (!wrap) return;
    var me = myName(), partner = partnerName();
    var online = partnerOnline();
    var ownTz = '';
    try { ownTz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) {}
    var pTz = partnerTz();

    var feelings = loadFeelings();
    var recent = recentFeelings(feelings);
    var unseen = unseenCount();
    var unseenDemo = feelings.filter(function (f) { return f.from === 'partner' && !f.seen && f.demo; }).length;
    var hillFaces = recent.slice(-8).map(function (f) { return f.emoji; }).join(' ') || '🌱';

    var q = todaysQuestion();
    var today = lsGet('kanavu-today-v1', {});
    var myAnswer = (today && today.date === todayKey()) ? (today.answer || '') : '';

    var ritual = ritualState();
    var todayRitual = ritual.days[todayKey()] || {};
    var paired = pairedDays(ritual);

    var ann = lsRaw('kanavu_anniversary');
    var together = ann ? daysBetween(ann, new Date()) : null;
    var meet = lsRaw('kanavu-meet-date');
    var untilMeet = meet ? daysBetween(todayKey(), new Date(meet + 'T12:00:00')) : null;

    var latest = latestGiftOrNote();

    var tzOptions = TZ_CHOICES.map(function (tz) {
      return '<option value="' + tz + '"' + (tz === pTz ? ' selected' : '') + '>' +
        tz.replace(/_/g, ' ') + '</option>';
    }).join('');
    if (TZ_CHOICES.indexOf(pTz) === -1) {
      tzOptions = '<option value="' + esc(pTz) + '" selected>' +
        esc(pTz.replace(/_/g, ' ')) + '</option>' + tzOptions;
    }

    wrap.innerHTML =
      '<div>' +
        '<h2>' + greeting() + ', ' + esc(me) + ' 💛</h2>' +
        '<p class="v19-sub">Your little island, and ' + esc(partner) + ', are right here.</p>' +
      '</div>' +

      /* partner card + both clocks */
      '<div class="v19-card">' +
        '<div class="v19-row-between">' +
          '<div class="v19-row"><span class="v19-dot' + (online ? ' v19-online' : '') + '"></span>' +
          '<span class="v19-big">' + esc(partner) + '</span></div>' +
          '<span class="v19-small">' + (online ? 'on the island now' : 'away right now') + '</span>' +
        '</div>' +
        '<div class="v19-times">' +
          '<div class="v19-time-box"><div class="v19-clock" id="v19-clock-me">' + fmtTime() + '</div>' +
            '<div class="v19-who">You · ' + fmtDay() + (ownTz ? ' · ' + esc(ownTz.replace(/_/g, ' ')) : '') + '</div></div>' +
          '<div class="v19-time-box"><div class="v19-clock" id="v19-clock-partner">' + fmtTime(pTz) + '</div>' +
            '<div class="v19-who">' + esc(partner) + ' · ' + fmtDay(pTz) + '</div></div>' +
        '</div>' +
        '<div class="v19-row-between" style="margin-top:9px">' +
          '<span class="v19-small">' + esc(partner) + '\'s timezone</span>' +
          '<select class="v19-select" id="v19-partner-tz" aria-label="Partner timezone">' + tzOptions + '</select>' +
        '</div>' +
      '</div>' +

      /* shortcuts */
      '<div class="v19-shortcuts">' +
        shortcut('chat', '💬', 'Chat') +
        shortcut('gift', '🎁', 'Gift') +
        shortcut('hug', '🤗', 'Hug') +
        shortcut('kiss', '😘', 'Kiss') +
        shortcut('voice', '🎙️', 'Voice') +
        shortcut('moments', '✨', 'Moments') +
      '</div>' +

      /* feeling hill */
      '<button type="button" class="v19-card v19-card-tap" data-act="feeling-hill">' +
        '<div class="v19-row-between"><h3 style="margin:0">⛰️ Feeling Hill</h3>' +
          (unseen ? '<span class="v19-badge">' + unseen + ' new</span>' : '') + '</div>' +
        '<div class="v19-hill-faces" style="margin:8px 0 4px">' + esc(hillFaces) + '</div>' +
        '<p class="v19-small" style="margin:0">' +
          (unseen
            ? esc(partner) + ' left ' + (unseen === 1 ? 'a feeling' : unseen + ' feelings') +
              ' for you' + (unseenDemo === unseen ? ' (demo feelings, for preview)' : '') +
              '. Tap to see ' + (unseen === 1 ? 'it' : 'them') + '.'
            : 'Drop how you feel — ' + esc(partner) + ' will find it here when they visit.') +
        '</p>' +
      '</button>' +

      /* today's question */
      '<div class="v19-card">' +
        '<h3>☀️ Today\'s question</h3>' +
        '<p class="v19-big" style="margin:0 0 10px">' + esc(q) + '</p>' +
        '<textarea class="v19-textarea" id="v19-today-answer" maxlength="300" ' +
          'placeholder="Your answer, just for ' + esc(partner) + '…">' + esc(myAnswer) + '</textarea>' +
        '<div class="v19-row-between" style="margin-top:10px">' +
          '<span class="v19-small">' +
            (myAnswer ? 'Saved. ' + esc(partner) + '\'s answer will appear here when they reply.'
                      : esc(partner) + ' answers the same question, whenever their day allows.') +
          '</span>' +
          '<button type="button" class="v19-btn v19-btn-gold" data-act="today-save">Save</button>' +
        '</div>' +
      '</div>' +

      /* daily ritual */
      '<div class="v19-card">' +
        '<h3>🌅 Daily ritual</h3>' +
        '<div class="v19-mode-row">' +
          '<button type="button" class="v19-btn' + (todayRitual.morning ? ' v19-btn-done' : '') +
            '" data-act="ritual-morning">' + (todayRitual.morning ? '✓ ' : '') + 'Good morning</button>' +
          '<button type="button" class="v19-btn' + (todayRitual.night ? ' v19-btn-done' : '') +
            '" data-act="ritual-night">' + (todayRitual.night ? '✓ ' : '') + 'Good night</button>' +
        '</div>' +
        '<p class="v19-small" style="margin:10px 0 0">' +
          (paired > 0
            ? '☀️🌙 ' + paired + (paired === 1 ? ' paired day' : ' paired days') +
              ' together so far. Miss a day? Nothing resets — it just waits for you.'
            : 'Say both, on the same day, and it becomes a paired day. ' +
              'Miss a day and nothing is lost — no streaks to break here.') +
        '</p>' +
      '</div>' +

      /* countdown */
      '<div class="v19-card">' +
        '<h3>💛 Counting</h3>' +
        (together != null && together >= 0
          ? '<p class="v19-big" style="margin:0 0 4px"><span class="v19-gold">' + together +
            '</span> ' + (together === 1 ? 'day' : 'days') + ' together</p>'
          : '<div class="v19-row-between"><span class="v19-small">The day it all began</span>' +
            '<input type="date" class="v19-select v19-date" id="v19-anniversary"></div>') +
        (untilMeet != null && untilMeet >= 0
          ? '<p class="v19-big" style="margin:6px 0 0"><span class="v19-gold">' + untilMeet +
            '</span> ' + (untilMeet === 1 ? 'day' : 'days') + ' until you meet</p>'
          : '<div class="v19-row-between" style="margin-top:8px">' +
            '<span class="v19-small">Next time you meet (optional)</span>' +
            '<input type="date" class="v19-select v19-date" id="v19-meet-date"></div>') +
      '</div>' +

      /* latest gift / note */
      '<div class="v19-card">' +
        '<h3>' + (latest ? esc(latest.icon) + ' ' + esc(latest.title) : '💌 From ' + esc(partner)) + '</h3>' +
        (latest
          ? (latest.body ? '<p style="margin:0 0 4px;line-height:1.5">“' + esc(latest.body) + '”</p>' : '') +
            '<p class="v19-small" style="margin:0">' + relTime(latest.at) + '</p>'
          : '<p class="v19-small" style="margin:0">Nothing here yet — the next gift or note ' +
            esc(partner) + ' leaves will land right here.</p>') +
      '</div>' +

      /* quick play */
      '<div>' +
        '<h3 style="margin-bottom:9px">🎮 Play together</h3>' +
        '<div class="v19-play-grid">' +
          playCard('secret-code', '🔐', 'Secret Code', 'Crack the code, heart by heart') +
          playCard('guess-me', '💭', 'Guess Me', 'How well do you know each other?') +
          playCard('treasure', '🗺️', 'Treasure Hunt', 'Hide a gift, leave the clues') +
          playCard('more-games', '🎲', 'More games', 'Everything else on the island') +
        '</div>' +
      '</div>';

    var tzSel = $('v19-partner-tz');
    if (tzSel) tzSel.addEventListener('change', function () {
      try { localStorage.setItem('kanavu-partner-tz', tzSel.value); } catch (e) {}
      refreshHome();
    });
    var annInput = $('v19-anniversary');
    if (annInput) annInput.addEventListener('change', function () {
      if (annInput.value) {
        try { localStorage.setItem('kanavu_anniversary', annInput.value); } catch (e) {}
        refreshHome();
      }
    });
    var meetInput = $('v19-meet-date');
    if (meetInput) meetInput.addEventListener('change', function () {
      if (meetInput.value) {
        try { localStorage.setItem('kanavu-meet-date', meetInput.value); } catch (e) {}
        refreshHome();
      }
    });
    updateBadges();
  }

  function shortcut(act, icon, label) {
    return '<button type="button" class="v19-shortcut" data-act="sc-' + act + '">' +
      '<span class="v19-sc-icon">' + icon + '</span><span>' + label + '</span></button>';
  }
  function playCard(act, icon, title, desc) {
    return '<button type="button" class="v19-play-card" data-act="' + act + '">' +
      '<span class="v19-pc-icon">' + icon + '</span>' +
      '<span class="v19-pc-title">' + title + '</span>' +
      '<span class="v19-pc-desc">' + desc + '</span></button>';
  }

  /* ============================================================
     GAMES PANEL
     ============================================================ */
  function renderGames() {
    var wrap = $('v19-wrap-games');
    if (!wrap) return;
    var sc = loadSecret();
    var gm = loadGuess();
    wrap.innerHTML =
      '<div><h2>Games 🎮</h2>' +
      '<p class="v19-sub">Play live together, or leave a game waiting — ' +
      esc(partnerName()) + ' can pick it up whenever they wake up.</p></div>' +
      '<div class="v19-play-grid">' +
        playCard('secret-code', '🔐', 'Secret Code',
          sc && sc.status === 'playing'
            ? 'In progress — ' + (8 - sc.tries.length) + ' tries left'
            : 'Set a code, crack theirs. ♥ right place, ★ right digit') +
        playCard('guess-me', '💭', 'Guess Me',
          gm && gm.score ? 'Score so far: ' + gm.score : 'Guess what they would pick') +
        playCard('treasure', '🗺️', 'Treasure Hunt', 'Hide a gift somewhere on the island') +
        playCard('this-that', '🤔', 'This or That', 'Quick choices, together') +
      '</div>' +
      '<button type="button" class="v19-btn v19-btn-block" data-act="more-games">' +
        '🎲 More games on the island</button>' +
      '<p class="v19-small v19-center">Every game here is gentle — no timers, no losing streaks.</p>' +
      '<div class="v19-card v19-coming"><h3>Coming together soon</h3>' +
      '<p class="v19-small" style="margin:0">🎨 Draw &amp; Guess · 🌱 Shared Garden · 🃏 Memory Match · ☕ Café Date · 🏮 Lantern Wish — the next batch, made for two time zones.</p></div>';
  }

  /* ============================================================
     SECRET CODE
     kanavu-secret-code-v1: { mode:'easy3'|'classic4', secret,
       setter:'me'|'partner'|'solo',
       status:'waiting'|'playing'|'won'|'lost',
       tries:[{guess,hearts,stars}], pointsAwarded, startedAt, updatedAt }
     8 tries. ♥ = right digit, right place. ★ = right digit, wrong place.
     ============================================================ */
  var SECRET_MAX_TRIES = 8;
  function loadSecret() {
    var s = lsGet('kanavu-secret-code-v1', null);
    return (s && typeof s === 'object') ? s : null;
  }
  function saveSecret(s) {
    if (s) s.updatedAt = Date.now();
    lsSet('kanavu-secret-code-v1', s);
  }
  function codeLen(mode) { return mode === 'easy3' ? 3 : 4; }
  function randomCode(len) {
    var digits = '0123456789'.split(''), out = '';
    while (out.length < len) {
      var d = digits.splice(Math.floor(Math.random() * digits.length), 1)[0];
      out += d;
    }
    return out;
  }
  function scoreGuess(secret, guess) {
    var hearts = 0, stars = 0, i;
    var sLeft = {}, gLeft = {};
    for (i = 0; i < secret.length; i++) {
      if (guess[i] === secret[i]) hearts++;
      else {
        sLeft[secret[i]] = (sLeft[secret[i]] || 0) + 1;
        gLeft[guess[i]] = (gLeft[guess[i]] || 0) + 1;
      }
    }
    Object.keys(gLeft).forEach(function (d) {
      stars += Math.min(gLeft[d], sLeft[d] || 0);
    });
    return { hearts: hearts, stars: stars };
  }
  function clueHtml(hearts, stars) {
    if (!hearts && !stars) return '<span class="v19-clue-none">no matches yet</span>';
    var out = '';
    for (var i = 0; i < hearts; i++) out += '♥️';
    for (var j = 0; j < stars; j++) out += '⭐';
    return out;
  }

  var secretMode = 'classic4'; /* chooser state when no game is running */

  function openSecretCode() {
    currentTab = 'secret';
    markActive('games');
    renderSecret();
    openPanel('secret');
  }

  function renderSecret() {
    var wrap = $('v19-wrap-secret');
    if (!wrap) return;
    var game = loadSecret();
    var partner = partnerName();
    var html =
      '<div><h2>🔐 Secret Code</h2>' +
      '<p class="v19-sub">One of you hides a code. The other gets ' + SECRET_MAX_TRIES +
      ' tries. ♥ means right digit, right place. ⭐ means right digit, wrong place.</p></div>';

    if (!game) {
      html +=
        '<div class="v19-card">' +
          '<h3>Choose a mode</h3>' +
          '<div class="v19-mode-row">' +
            '<button type="button" class="v19-btn' + (secretMode === 'easy3' ? ' v19-btn-done' : '') +
              '" data-act="secret-mode" data-mode="easy3">Easy · 3 digits</button>' +
            '<button type="button" class="v19-btn' + (secretMode === 'classic4' ? ' v19-btn-done' : '') +
              '" data-act="secret-mode" data-mode="classic4">Classic · 4 digits</button>' +
          '</div>' +
          '<h3 style="margin-top:16px">Hide a code for ' + esc(partner) + '</h3>' +
          '<input class="v19-input v19-code-input" id="v19-secret-set" type="password" ' +
            'inputmode="numeric" autocomplete="off" maxlength="' + codeLen(secretMode) + '" ' +
            'placeholder="' + '•'.repeat(codeLen(secretMode)) + '" aria-label="Your secret code">' +
          '<p class="v19-small">Use each digit once. It stays masked — ' + esc(partner) +
            ' guesses whenever they next visit, even if that is tomorrow morning.</p>' +
          '<button type="button" class="v19-btn v19-btn-gold v19-btn-block" data-act="secret-set">' +
            'Hide it for ' + esc(partner) + '</button>' +
          '<div style="height:9px"></div>' +
          '<button type="button" class="v19-btn v19-btn-block" data-act="secret-solo">' +
            '🎲 Just me — guess a surprise code</button>' +
        '</div>';
    } else if (game.status === 'waiting') {
      html +=
        '<div class="v19-card v19-center">' +
          '<div style="font-size:42px">🌙</div>' +
          '<p class="v19-big" style="margin:6px 0">Your code is hidden</p>' +
          '<p class="v19-sub">' + esc(partner) + ' will guess when they wake up and visit the island. ' +
          'You will see how they did right here.</p>' +
          '<p class="v19-small">' + (game.mode === 'easy3' ? 'Easy · 3 digits' : 'Classic · 4 digits') +
          ' · set ' + relTime(game.startedAt) + '</p>' +
          '<button type="button" class="v19-btn" data-act="secret-cancel">Take it back</button>' +
        '</div>' + secretHistoryHtml(game, true);
    } else {
      var len = codeLen(game.mode);
      var left = SECRET_MAX_TRIES - game.tries.length;
      if (game.status === 'won') {
        html +=
          '<div class="v19-card"><div class="v19-win">' +
            '<div class="v19-win-emoji">🎉</div>' +
            '<p class="v19-big" style="margin:4px 0">' +
              (game.setter === 'me'
                ? esc(partner) + ' cracked your code in '
                : 'Cracked it in ') + game.tries.length +
              (game.tries.length === 1 ? ' try' : ' tries') + '!</p>' +
            '<p class="v19-sub">The code was <span class="v19-gold">' + esc(game.secret) + '</span>' +
              (game.pointsAwarded ? ' · +50 dream points ✨' : '') + '</p>' +
          '</div>' +
          '<button type="button" class="v19-btn v19-btn-gold v19-btn-block" data-act="secret-new">Play again</button>' +
          '</div>';
      } else if (game.status === 'lost') {
        html +=
          '<div class="v19-card"><div class="v19-win">' +
            '<div class="v19-win-emoji">🌙</div>' +
            '<p class="v19-big" style="margin:4px 0">So close</p>' +
            '<p class="v19-sub">The code was <span class="v19-gold">' + esc(game.secret) +
              '</span>. Another round?</p>' +
          '</div>' +
          '<button type="button" class="v19-btn v19-btn-gold v19-btn-block" data-act="secret-new">Play again</button>' +
          '</div>';
      } else {
        html +=
          '<div class="v19-card">' +
            '<div class="v19-row-between"><h3 style="margin:0">' +
              (game.setter === 'partner' ? esc(partner) + ' hid a code for you'
                : game.setter === 'solo' ? 'A surprise code, just for you'
                : 'Guess the code') + '</h3>' +
              '<span class="v19-badge">' + left + (left === 1 ? ' try' : ' tries') + ' left</span></div>' +
            '<div style="height:11px"></div>' +
            '<input class="v19-input v19-code-input" id="v19-secret-guess" type="text" ' +
              'inputmode="numeric" autocomplete="off" maxlength="' + len + '" ' +
              'placeholder="' + '–'.repeat(len) + '" aria-label="Your guess">' +
            '<div style="height:10px"></div>' +
            '<button type="button" class="v19-btn v19-btn-gold v19-btn-block" data-act="secret-guess">Guess</button>' +
            '<p class="v19-small v19-center" style="margin:9px 0 0">Take your time — ' +
              'your guesses are saved if you wander off.</p>' +
          '</div>';
      }
      html += secretHistoryHtml(game, false);
      if (game.status === 'playing') {
        html += '<button type="button" class="v19-btn v19-btn-block" data-act="secret-cancel">' +
          'Give up this round</button>';
      }
    }
    html += '<button type="button" class="v19-btn v19-btn-block" data-act="back-games">← All games</button>';
    wrap.innerHTML = html;
    var guessInput = $('v19-secret-guess');
    if (guessInput) {
      guessInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') submitGuess();
      });
    }
  }

  function secretHistoryHtml(game, watching) {
    if (!game.tries || !game.tries.length) {
      return watching
        ? '<p class="v19-small v19-center">No guesses yet — the hill is quiet.</p>' : '';
    }
    var rows = game.tries.map(function (t, i) {
      return '<div class="v19-guess-row">' +
        '<span class="v19-small">' + (i + 1) + '.</span>' +
        '<span class="v19-guess-digits">' + esc(t.guess) + '</span>' +
        '<span class="v19-clues">' + clueHtml(t.hearts, t.stars) + '</span></div>';
    }).join('');
    return '<div><h3>' + (watching ? esc(partnerName()) + '\'s guesses so far' : 'Your guesses') +
      '</h3><div class="v19-history">' + rows + '</div></div>';
  }

  function validCode(code, len) {
    if (!/^\d+$/.test(code) || code.length !== len) return false;
    var seen = {};
    for (var i = 0; i < code.length; i++) {
      if (seen[code[i]]) return false;
      seen[code[i]] = true;
    }
    return true;
  }

  function startSecret(game) {
    game.tries = game.tries || [];
    game.startedAt = Date.now();
    saveSecret(game);
    renderSecret();
  }

  function submitGuess() {
    var game = loadSecret();
    var input = $('v19-secret-guess');
    if (!game || game.status !== 'playing' || !input) return;
    var guess = String(input.value || '').replace(/\D/g, '');
    var len = codeLen(game.mode);
    if (!validCode(guess, len)) {
      toast('Use ' + len + ' different digits 🔢');
      return;
    }
    var scored = scoreGuess(game.secret, guess);
    game.tries.push({ guess: guess, hearts: scored.hearts, stars: scored.stars });
    var won = scored.hearts === len;
    if (won) {
      game.status = 'won';
      if (!game.pointsAwarded) {
        game.pointsAwarded = true;
        callSocial('addDreamPoints', 50, 'Secret Code');
      }
      spawnHearts(14);
    } else if (game.tries.length >= SECRET_MAX_TRIES) {
      game.status = 'lost';
    }
    saveSecret(game);
    send('secret-code', { action: won || game.status === 'lost' ? 'result' : 'guess',
      mode: game.mode, guess: guess, hearts: scored.hearts, stars: scored.stars,
      triesUsed: game.tries.length, won: won });
    renderSecret();
    if (won) toast('🎉 Cracked it! +50 dream points');
  }

  function onPartnerSecret(data) {
    if (!data || !data.action) return;
    var game = loadSecret();
    if (data.action === 'set' && data.code) {
      /* Partner hid a code for me — I guess when I wake up. */
      saveSecret({
        mode: data.mode === 'easy3' ? 'easy3' : 'classic4',
        secret: String(data.code), setter: 'partner',
        status: 'playing', tries: [], pointsAwarded: false,
        startedAt: Date.now()
      });
      toast('🔐 ' + partnerName() + ' hid a secret code for you');
      if (currentTab === 'secret') renderSecret();
      return;
    }
    if (!game) return;
    if ((data.action === 'guess' || data.action === 'result') && game.status === 'waiting') {
      game.tries = game.tries || [];
      if (data.guess) {
        game.tries.push({ guess: String(data.guess),
          hearts: data.hearts || 0, stars: data.stars || 0 });
      }
      if (data.action === 'result') {
        game.status = data.won ? 'won' : 'lost';
        toast(data.won
          ? '🎉 ' + partnerName() + ' cracked your code!'
          : '🌙 ' + partnerName() + ' ran out of tries — your code survived');
      } else {
        toast('🔐 ' + partnerName() + ' is guessing your code…');
      }
      saveSecret(game);
      if (currentTab === 'secret') renderSecret();
    }
  }

  /* ============================================================
     GUESS ME
     kanavu-guess-me-v1: { round, score,
       rounds: [{ pairId, prediction, partnerPick, matched, demo }] }
     Predict your partner's pick, then reveal. With mp the prediction
     is sent and the reveal waits for their pick; solo/guest reveals
     against a clearly-labelled demo pick.
     ============================================================ */
  var GUESS_PAIRS = [
    { id: 'drink',   q: 'What would they reach for first?', a: ['☕', 'Coffee'], b: ['🍵', 'Tea'] },
    { id: 'place',   q: 'Their perfect evening?', a: ['🏖️', 'Beach sunset'], b: ['🏔️', 'Mountain air'] },
    { id: 'sweet',   q: 'Sweet tooth says…', a: ['🍦', 'Ice cream'], b: ['🍫', 'Chocolate'] },
    { id: 'morning', q: 'How do they start the day?', a: ['🌅', 'Early bird'], b: ['🌙', 'Night owl'] },
    { id: 'trip',    q: 'Dream trip together?', a: ['🚂', 'Slow train ride'], b: ['✈️', 'Fly somewhere new'] },
    { id: 'movie',   q: 'Movie night pick?', a: ['💛', 'Old romance'], b: ['😂', 'Comedy'] },
    { id: 'home',    q: 'Cosy home means…', a: ['🛋️', 'Blanket fort'], b: ['🌿', 'Plants everywhere'] },
    { id: 'music',   q: 'On repeat lately?', a: ['🎸', 'Guitar songs'], b: ['🎹', 'Piano pieces'] },
    { id: 'rain',    q: 'Rainy day plan?', a: ['📖', 'Read inside'], b: ['☔', 'Walk in the rain'] },
    { id: 'gift',    q: 'A gift they would love?', a: ['💌', 'A handwritten note'], b: ['🎁', 'A surprise box'] }
  ];
  function loadGuess() {
    var g = lsGet('kanavu-guess-me-v1', null);
    if (!g || typeof g !== 'object') g = { round: 0, score: 0, rounds: [], pending: null };
    if (!Array.isArray(g.rounds)) g.rounds = [];
    return g;
  }
  function saveGuess(g) { lsSet('kanavu-guess-me-v1', g); }
  function currentPair(g) { return GUESS_PAIRS[g.round % GUESS_PAIRS.length]; }

  function openGuessMe() {
    currentTab = 'guess';
    markActive('games');
    renderGuess();
    openPanel('guess');
  }

  function renderGuess() {
    var wrap = $('v19-wrap-guess');
    if (!wrap) return;
    var g = loadGuess();
    var pair = currentPair(g);
    var partner = partnerName();
    var last = g.rounds.length ? g.rounds[g.rounds.length - 1] : null;
    var justRevealed = last && last.round === g.round - 1 && g.pending == null && g.revealRound === last.round;

    var html =
      '<div><h2>💭 Guess Me</h2>' +
      '<p class="v19-sub">Guess what ' + esc(partner) + ' would pick. ' +
      'A match is worth 10 points — and a little happy dance.</p></div>' +
      '<div class="v19-row-between"><span class="v19-small">Round ' + (g.round + 1) + '</span>' +
      '<span class="v19-badge">⭐ ' + (g.score || 0) + '</span></div>';

    if (justRevealed) {
      var pickDef = last.partnerPick === 'a' ? pairPrev(g, last) : pairPrev(g, last);
      html +=
        '<div class="v19-card v19-center">' +
          '<div style="font-size:42px">' + (last.matched ? '🎉' : '💛') + '</div>' +
          '<p class="v19-big" style="margin:6px 0">' +
            (last.matched ? 'You know them so well!' : 'Not this time — now you know') + '</p>' +
          '<p class="v19-sub">' + esc(partner) + ' picked <b>' +
            esc((last.partnerPick === 'a' ? pickDef.a : pickDef.b)[1]) + '</b>' +
            (last.demo ? ' <span class="v19-small">(demo pick, until you play together)</span>' : '') +
            (last.matched ? ' · +10 points' : '') + '</p>' +
          '<button type="button" class="v19-btn v19-btn-gold" data-act="guess-next">Next question</button>' +
        '</div>';
    } else if (g.pending) {
      html +=
        '<div class="v19-card v19-center">' +
          '<div style="font-size:42px">🌙</div>' +
          '<p class="v19-big" style="margin:6px 0">Your guess is tucked away</p>' +
          '<p class="v19-sub">When ' + esc(partner) + ' makes their pick, the reveal ' +
          'will be waiting for you here.</p>' +
          '<button type="button" class="v19-btn" data-act="guess-demo-reveal">Reveal a demo pick instead</button>' +
        '</div>';
    } else {
      html +=
        '<div class="v19-card">' +
          '<p class="v19-big v19-center" style="margin:2px 0 14px">' + esc(pair.q) + '</p>' +
          '<div class="v19-pair">' +
            '<button type="button" class="v19-choice" data-act="guess-pick" data-choice="a">' +
              '<span class="v19-choice-emoji">' + pair.a[0] + '</span>' + esc(pair.a[1]) + '</button>' +
            '<button type="button" class="v19-choice" data-act="guess-pick" data-choice="b">' +
              '<span class="v19-choice-emoji">' + pair.b[0] + '</span>' + esc(pair.b[1]) + '</button>' +
          '</div>' +
          '<p class="v19-small v19-center" style="margin:12px 0 0">Tap the one ' +
            esc(partner) + ' would choose.</p>' +
        '</div>';
    }
    if (g.rounds.length) {
      var matched = g.rounds.filter(function (r) { return r.matched; }).length;
      html += '<p class="v19-small v19-center">' + matched + ' of ' + g.rounds.length +
        ' guesses matched so far.</p>';
    }
    html += '<button type="button" class="v19-btn v19-btn-block" data-act="back-games">← All games</button>';
    wrap.innerHTML = html;
  }
  function pairPrev(g, roundEntry) {
    for (var i = 0; i < GUESS_PAIRS.length; i++) {
      if (GUESS_PAIRS[i].id === roundEntry.pairId) return GUESS_PAIRS[i];
    }
    return GUESS_PAIRS[0];
  }

  function revealGuess(partnerPick, demo) {
    var g = loadGuess();
    if (!g.pending) return;
    var matched = g.pending.prediction === partnerPick;
    if (matched) { g.score = (g.score || 0) + 10; spawnHearts(8); }
    g.rounds.push({
      round: g.round, pairId: g.pending.pairId,
      prediction: g.pending.prediction, partnerPick: partnerPick,
      matched: matched, demo: !!demo, at: Date.now()
    });
    g.revealRound = g.round;
    g.round += 1;
    g.pending = null;
    saveGuess(g);
    renderGuess();
  }

  function onPartnerGuess(data) {
    if (!data) return;
    if (data.action === 'pick' && data.choice) {
      var g = loadGuess();
      if (g.pending && data.round === g.round) {
        revealGuess(data.choice === 'a' ? 'a' : 'b', false);
        toast('💭 ' + partnerName() + ' made their pick!');
      }
    } else if (data.action === 'predict') {
      toast('💭 ' + partnerName() + ' guessed what you would pick — your turn in Guess Me');
    }
  }

  /* ============================================================
     FEELING HILL
     A place on the island where feelings pile up as faces, so the
     other person finds them on their next visit — and can answer.
     ============================================================ */
  function openFeelingHill(side) {
    currentTab = 'feeling';
    markActive('home');
    renderFeelingHill();
    openPanel('feeling');
    /* Mark partner feelings seen once the hill has been looked at. */
    var list = loadFeelings();
    var changed = false;
    list.forEach(function (f) {
      if (f.from === 'partner' && !f.seen) { f.seen = true; changed = true; }
    });
    if (changed) { saveFeelings(list); updateBadges(); }
    return side; /* side ('mine'|'partner') reserved for world placement */
  }

  function feelGridHtml(list) {
    return '<div class="v19-feel-grid">' + list.map(function (f) {
      return '<button type="button" class="v19-feel' +
        (pickedFeeling === f.id ? ' v19-picked' : '') +
        '" data-act="feel-pick" data-feeling="' + f.id + '">' +
        '<span class="v19-feel-emoji">' + f.emoji + '</span>' +
        '<span>' + esc(f.label) + '</span></button>';
    }).join('') + '</div>';
  }

  function renderFeelingHill() {
    var wrap = $('v19-wrap-feeling');
    if (!wrap) return;
    var partner = partnerName();
    var all = loadFeelings();
    var recent = recentFeelings(all);
    var journalCount = all.length - recent.length;

    var counts = {};
    recent.forEach(function (f) { counts[f.feeling] = (counts[f.feeling] || 0) + 1; });
    var countsHtml = Object.keys(counts).map(function (id) {
      var def = feelingById(id);
      return '<span>' + def.emoji + ' × ' + counts[id] + '</span>';
    }).join('');

    var latestPartner = null;
    for (var i = all.length - 1; i >= 0; i--) {
      if (all[i].from === 'partner' && !all[i].responded) { latestPartner = all[i]; break; }
    }

    var listHtml = recent.slice(-12).reverse().map(function (f) {
      var def = feelingById(f.feeling);
      var who = f.from === 'me' ? 'You' : partner;
      return '<div class="v19-feel-item' + (f.from === 'partner' && !f.seen ? ' v19-fi-new' : '') + '">' +
        '<span class="v19-fi-emoji">' + esc(f.emoji || def.emoji) + '</span>' +
        '<div class="v19-grow"><div>' + esc(who) + ' · ' + esc(def.label) +
          (f.demo ? ' <span class="v19-small">(demo)</span>' : '') + '</div>' +
          (f.note ? '<div class="v19-small">“' + esc(f.note) + '”</div>' : '') +
        '</div><span class="v19-small">' + relTime(f.at) + '</span></div>';
    }).join('');

    wrap.innerHTML =
      '<div><h2>⛰️ Feeling Hill</h2>' +
      '<p class="v19-sub">Drop how you feel on the hill. When ' + esc(partner) +
      ' next visits, your face will be waiting for them — and theirs for you.</p></div>' +

      (latestPartner
        ? '<div class="v19-card">' +
            '<h3>💌 ' + esc(partner) + ' left this for you' +
              (latestPartner.demo ? ' <span class="v19-small">(demo feeling, for preview)</span>' : '') + '</h3>' +
            '<div class="v19-row"><span style="font-size:38px">' +
              esc(latestPartner.emoji || feelingById(latestPartner.feeling).emoji) + '</span>' +
              '<div class="v19-grow"><div class="v19-big">' +
                esc(feelingById(latestPartner.feeling).label) + '</div>' +
                (latestPartner.note
                  ? '<div class="v19-small">“' + esc(latestPartner.note) + '”</div>' : '') +
                '<div class="v19-small">' + relTime(latestPartner.at) + '</div></div></div>' +
            '<input class="v19-input" id="v19-respond-note" maxlength="140" ' +
              'placeholder="A tiny note back (optional)" style="margin:11px 0 9px">' +
            '<div class="v19-mode-row">' +
              '<button type="button" class="v19-btn" data-act="feel-respond-face" data-feeling="' +
                esc(latestPartner.feeling) + '">Send one back</button>' +
              '<button type="button" class="v19-btn v19-btn-gold" data-act="feel-respond-hug">🤗 Hug back</button>' +
            '</div></div>'
        : '') +

      '<div class="v19-card">' +
        '<h3>How do you feel right now?</h3>' +
        feelGridHtml(FEELINGS_MAIN) +
        '<div class="v19-flirty-label">✨ Sweet &amp; flirty ✨</div>' +
        feelGridHtml(FEELINGS_FLIRTY) +
        '<input class="v19-input" id="v19-feel-note" maxlength="140" ' +
          'placeholder="A tiny note to go with it (optional)" style="margin:12px 0 10px">' +
        '<button type="button" class="v19-btn v19-btn-gold v19-btn-block" data-act="feel-drop"' +
          (pickedFeeling ? '' : ' disabled') + '>Drop it on the hill ⛰️</button>' +
      '</div>' +

      '<div class="v19-card">' +
        '<h3>The pile right now</h3>' +
        '<p class="v19-small" style="margin:0 0 8px">Seeded demo feelings are labelled (demo); extra smiling faces on the 3D hill are just decoration until real feelings pile up.</p>' +
        (countsHtml
          ? '<div class="v19-counts">' + countsHtml + '</div>'
          : '<p class="v19-small" style="margin:0">The hill is bare and waiting for its first face 🌱</p>') +
        (journalCount > 0
          ? '<p class="v19-small" style="margin:9px 0 0">📖 ' + journalCount +
            (journalCount === 1 ? ' older feeling has' : ' older feelings have') +
            ' faded gently into your journal.</p>'
          : '') +
      '</div>' +

      (listHtml
        ? '<div><h3>Latest on the hill</h3><div class="v19-feel-list">' + listHtml + '</div></div>'
        : '') +

      '<button type="button" class="v19-btn v19-btn-block" data-act="back-home">← Back home</button>';
  }

  function markResponded() {
    var list = loadFeelings();
    for (var i = list.length - 1; i >= 0; i--) {
      if (list[i].from === 'partner' && !list[i].responded) {
        list[i].responded = true;
        break;
      }
    }
    saveFeelings(list);
  }

  /* ============================================================
     Delegated actions
     ============================================================ */
  function socialOrToast(name, fallbackMsg) {
    if (hasSocial(name)) { closePanels(); callSocial(name); return true; }
    toast(fallbackMsg);
    return false;
  }

  function onActionClick(e) {
    var btn = e.target.closest ? e.target.closest('[data-act]') : null;
    if (!btn) return;
    var act = btn.getAttribute('data-act');

    switch (act) {
      /* home shortcuts — every old side-bar feature lives here */
      case 'sc-chat':
        if (!socialOrToast('openChatPanel', 'Chat opens from the island in this build 💬')) {}
        break;
      case 'sc-gift':
        socialOrToast('openGifts', 'Gifts open from the island in this build 🎁');
        break;
      case 'sc-hug':
        if (hasSocial('sendHugRequest')) { closePanels(); showTabKeep('map'); callSocial('sendHugRequest'); }
        else toast('🤗 A hug, sent with love');
        spawnHearts(6);
        break;
      case 'sc-kiss':
        if (hasSocial('sendKissRequest')) { closePanels(); showTabKeep('map'); callSocial('sendKissRequest'); }
        else toast('😘 A kiss, sent with love');
        spawnHearts(6);
        break;
      case 'sc-voice':
        if (hasSocial('toggleVoice')) callSocial('toggleVoice');
        else toast('🎙️ Voice chat opens from the island in this build');
        break;
      case 'sc-moments': {
        var m = $('v19-moments');
        if (m) m.classList.add('v19-open');
        break;
      }

      case 'feeling-hill': openFeelingHill('partner'); break;
      case 'back-home': showTab('home'); break;
      case 'back-games': showTab('games'); break;

      case 'today-save': {
        var ta = $('v19-today-answer');
        var answer = ta ? String(ta.value || '').trim() : '';
        lsSet('kanavu-today-v1', { date: todayKey(), question: todaysQuestion(), answer: answer });
        send('today-answer', { date: todayKey(), answer: answer });
        toast(answer ? 'Saved for ' + partnerName() + ' 💛' : 'Cleared');
        refreshHome();
        break;
      }
      case 'ritual-morning': doRitual('morning'); break;
      case 'ritual-night': doRitual('night'); break;

      /* play cards */
      case 'secret-code': openSecretCode(); break;
      case 'guess-me': openGuessMe(); break;
      case 'treasure':
        socialOrToast('openGiftHunt', 'Treasure Hunt opens from the island in this build 🗺️');
        break;
      case 'this-that':
        socialOrToast('openThisThat', 'This or That opens from the island in this build 🤔');
        break;
      case 'more-games':
        socialOrToast('openGames', 'More games open from the island in this build 🎲');
        break;

      /* secret code */
      case 'secret-mode':
        secretMode = btn.getAttribute('data-mode') === 'easy3' ? 'easy3' : 'classic4';
        renderSecret();
        break;
      case 'secret-set': {
        var setInput = $('v19-secret-set');
        var code = setInput ? String(setInput.value || '').replace(/\D/g, '') : '';
        if (!validCode(code, codeLen(secretMode))) {
          toast('Pick ' + codeLen(secretMode) + ' different digits 🔢');
          break;
        }
        startSecret({ mode: secretMode, secret: code, setter: 'me',
                      status: 'waiting', pointsAwarded: false });
        send('secret-code', { action: 'set', mode: secretMode, code: code });
        toast('🔐 Hidden. ' + partnerName() + ' guesses when they wake up');
        break;
      }
      case 'secret-solo':
        startSecret({ mode: secretMode, secret: randomCode(codeLen(secretMode)),
                      setter: 'solo', status: 'playing', pointsAwarded: false });
        break;
      case 'secret-guess': submitGuess(); break;
      case 'secret-cancel':
      case 'secret-new':
        saveSecret(null);
        renderSecret();
        break;

      /* guess me */
      case 'guess-pick': {
        var g = loadGuess();
        var pair = currentPair(g);
        var choice = btn.getAttribute('data-choice') === 'a' ? 'a' : 'b';
        g.pending = { pairId: pair.id, prediction: choice, at: Date.now() };
        g.revealRound = null;
        saveGuess(g);
        send('guess-me', { action: 'predict', round: g.round, pairId: pair.id, choice: choice });
        if (mp && typeof mp.sendMsg === 'function') {
          renderGuess(); /* waiting for their pick */
        } else {
          revealGuess(Math.random() < 0.5 ? 'a' : 'b', true);
        }
        break;
      }
      case 'guess-demo-reveal':
        revealGuess(Math.random() < 0.5 ? 'a' : 'b', true);
        break;
      case 'guess-next': {
        var g2 = loadGuess();
        g2.revealRound = null;
        saveGuess(g2);
        renderGuess();
        break;
      }

      /* feeling hill */
      case 'feel-pick':
        pickedFeeling = btn.getAttribute('data-feeling');
        renderFeelingHill();
        break;
      case 'feel-drop': {
        if (!pickedFeeling) break;
        var noteEl = $('v19-feel-note');
        dropFeeling(pickedFeeling, noteEl ? noteEl.value : '');
        pickedFeeling = null;
        spawnHearts(5);
        renderFeelingHill();
        break;
      }
      case 'feel-respond-face': {
        var rn = $('v19-respond-note');
        dropFeeling(btn.getAttribute('data-feeling') || 'happy', rn ? rn.value : '');
        markResponded();
        renderFeelingHill();
        break;
      }
      case 'feel-respond-hug': {
        var rn2 = $('v19-respond-note');
        dropFeeling('hug', rn2 ? rn2.value : '');
        markResponded();
        if (hasSocial('sendHugRequest')) callSocial('sendHugRequest');
        spawnHearts(8);
        renderFeelingHill();
        break;
      }
    }
  }

  /* Like showTab but without re-rendering a panel (hug/kiss go to map). */
  function showTabKeep(tab) {
    currentTab = tab;
    markActive(tab);
  }

  function doRitual(which) {
    var r = ritualState();
    var key = todayKey();
    r.days[key] = r.days[key] || {};
    var turningOn = !r.days[key][which];
    r.days[key][which] = turningOn;
    lsSet('kanavu-ritual-v1', r);
    if (turningOn) {
      send('ritual', { kind: which, date: key });
      toast(which === 'morning'
        ? '☀️ Good morning, ' + partnerName()
        : '🌙 Good night, ' + partnerName());
      spawnHearts(4);
    }
    refreshHome();
  }

  /* ============================================================
     Multiplayer wiring (broadcast; guarded, bound once)
     mp.onMessage handlers receive { type, data, from, t } in the
     current multiplayer build — accept a raw payload too.
     ============================================================ */
  function bindMp() {
    if (handlersBound || !mp || typeof mp.onMessage !== 'function') return;
    handlersBound = true;
    function unwrap(fn) {
      return function (msg) {
        try { fn(msg && msg.data ? msg.data : msg); } catch (e) {}
      };
    }
    try {
      mp.onMessage('feeling', unwrap(onPartnerFeeling));
      mp.onMessage('secret-code', unwrap(onPartnerSecret));
      mp.onMessage('guess-me', unwrap(onPartnerGuess));
    } catch (e) {}
  }

  /* ============================================================
     Init + self-init fallback
     ============================================================ */
  function init(world, multiplayer) {
    if (world) worldApi = world;
    if (multiplayer !== undefined) mp = multiplayer;
    if (!worldApi && window.worldApi) worldApi = window.worldApi;
    buildDom();
    document.body.classList.add('v19-on');
    seedDemoFeelings();
    bindMp();
    pushPileToWorld();
    updateBadges();
    if (!inited) {
      inited = true;
      markActive('map');
      setInterval(pollMovement, 250);
      clockTimer = setInterval(function () {
        if (currentTab !== 'home') return;
        var me = $('v19-clock-me'), pa = $('v19-clock-partner');
        if (me) me.textContent = fmtTime();
        if (pa) pa.textContent = fmtTime(partnerTz());
      }, 20000);
    }
    return true;
  }

  /* If index.html never calls init: once the game screen has been
     visible for ~3s and a worldApi exists, init ourselves. */
  var visibleSince = null;
  var fallbackTimer = setInterval(function () {
    if (inited) { clearInterval(fallbackTimer); return; }
    var screen = $('game-screen');
    var visible = false;
    if (screen) {
      try {
        var style = window.getComputedStyle(screen);
        visible = style.display !== 'none' && style.visibility !== 'hidden' &&
          !screen.classList.contains('hidden');
      } catch (e) {}
    }
    if (!visible) { visibleSince = null; return; }
    if (visibleSince == null) visibleSince = Date.now();
    if (Date.now() - visibleSince >= 3000 && (window.worldApi || window.KanavuWorldApi)) {
      clearInterval(fallbackTimer);
      init(window.worldApi || window.KanavuWorldApi, window.mp || null);
    }
  }, 500);

  window.KanavuV19 = {
    init: init,
    openFeelingHill: openFeelingHill,
    showTab: showTab,
    refreshHome: refreshHome,
    openSecretCode: openSecretCode,
    openGuessMe: openGuessMe
  };
})();
