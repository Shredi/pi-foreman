// Shell page of a shared plan (plan-sharing D14, D15). Plain script, no framework. It holds the token, so only this file talks to the API; the plan itself runs
// in a sandboxed frame that can only send it anchor messages (accepted only from that frame's window). Every text that comes from outside (names, comments,
// answers, quotes) is set with textContent, never as markup.
"use strict";
(function () {
  var m = /^\/s\/([a-z2-7]{26})\//.exec(location.pathname);
  var root = document.getElementById("app");
  if (!m) {
    root.textContent = "Unknown address.";
    return;
  }
  var shareId = m[1];
  var KEY = "pf-share:" + shareId;
  var MSG_ANCHORS = "pf-share-anchors";
  var MSG_SELECT = "pf-share-select";
  var MSG_HIGHLIGHT = "pf-share-highlight";

  // ---------------------------------------------------------------- helpers

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }
  function keyOf(a) {
    return JSON.stringify([a.quote, a.occurrence]);
  }
  function isAnchor(a) {
    return !!a && typeof a === "object" && typeof a.quote === "string" && a.quote.length <= 300 && typeof a.occurrence === "number" && Math.floor(a.occurrence) === a.occurrence && a.occurrence >= 0 && a.occurrence <= 100000;
  }
  function short(s, n) {
    return s.length > n ? s.slice(0, n) + "..." : s;
  }
  function loadStore() {
    try {
      var j = JSON.parse(localStorage.getItem(KEY) || "null");
      return j && typeof j.token === "string" && typeof j.frame === "string" ? j : null;
    } catch {
      return null;
    }
  }
  function saveStore(o) {
    try {
      localStorage.setItem(KEY, JSON.stringify(o));
    } catch {
      // storage refused: the login lasts until the page is closed
    }
  }
  function dropStore() {
    try {
      localStorage.removeItem(KEY);
    } catch {
      // nothing stored
    }
  }

  // ---------------------------------------------------------------- state

  var gen = 0; // bumped on login view and logout: ends the poll loop of the earlier session
  var pollAbort = null;
  var sess = null;
  var ui = null;

  function stop() {
    gen++;
    if (pollAbort) pollAbort.abort();
    pollAbort = null;
    sess = null;
    ui = null;
  }

  function api(method, path, body, signal) {
    var headers = {};
    if (sess) headers.Authorization = "Bearer " + sess.token;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    return fetch("api/" + path, { method: method, headers: headers, body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store", signal: signal }).then(function (r) {
      return r.text().then(function (t) {
        var j = null;
        try {
          j = t ? JSON.parse(t) : null;
        } catch {
          j = null;
        }
        return { status: r.status, json: j };
      });
    });
  }

  // ---------------------------------------------------------------- login view

  function fingerprint() {
    if (!window.crypto || !window.crypto.subtle) return Promise.reject(new Error("no crypto"));
    return fetch("/cert.pem", { cache: "no-store" })
      .then(function (r) {
        return r.text();
      })
      .then(function (t) {
        var bin = atob(t.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, ""));
        var u = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
        return crypto.subtle.digest("SHA-256", u);
      })
      .then(function (buf) {
        return Array.prototype.map
          .call(new Uint8Array(buf), function (b) {
            return ("0" + b.toString(16)).slice(-2).toUpperCase();
          })
          .join(":");
      });
  }

  var LOGIN_ERRORS = {
    "wrong-pin": "Wrong PIN.",
    locked: "Too many wrong PINs: this share is locked. Ask the owner for a new PIN.",
    name: "Enter a name.",
    pin: "Enter the PIN.",
    "too-many-logins": "Too many people logged in to this share."
  };

  function showLogin(message) {
    stop();
    var saved = "";
    try {
      var j = JSON.parse(localStorage.getItem(KEY) || "null");
      if (j && typeof j.name === "string") saved = j.name;
    } catch {
      saved = "";
    }
    clear(root);
    var box = el("form", "login");
    box.appendChild(el("h1", "", "Shared plan"));
    box.appendChild(el("p", "note", "Enter your name and the PIN you were given. Your comments show this name."));
    var nameL = el("label", "", "Name");
    nameL.htmlFor = "pf-name";
    var name = el("input");
    name.id = "pf-name";
    name.maxLength = 40;
    name.autocomplete = "name";
    name.value = saved;
    var pinL = el("label", "", "PIN");
    pinL.htmlFor = "pf-pin";
    var pin = el("input");
    pin.id = "pf-pin";
    pin.type = "password";
    pin.setAttribute("inputmode", "numeric");
    pin.autocomplete = "off";
    pin.maxLength = 12;
    var row = el("div", "row");
    var go = el("button", "primary", "Join");
    go.type = "submit";
    row.appendChild(go);
    var err = el("p", "error", message || "");
    var cert = el("p", "note");
    cert.appendChild(document.createTextNode("This server uses its own certificate. The owner tells you its SHA-256 fingerprint through another channel; compare that with your browser's certificate details or the downloaded file. This value is a convenience only: "));
    var fp = el("code", "", "calculating...");
    cert.appendChild(fp);
    cert.appendChild(document.createTextNode(" "));
    var dl = el("a", "", "Download the certificate");
    dl.href = "/cert.pem";
    dl.setAttribute("download", "pi-foreman-share.pem");
    cert.appendChild(dl);
    cert.appendChild(document.createTextNode(" to install it once and silence the browser warning."));
    [nameL, name, pinL, pin, row, err, cert].forEach(function (n) {
      box.appendChild(n);
    });
    root.appendChild(box);
    fingerprint().then(
      function (h) {
        fp.textContent = h;
      },
      function () {
        fp.textContent = "not available in this browser; use the downloaded file";
      }
    );
    box.addEventListener("submit", function (ev) {
      ev.preventDefault();
      err.textContent = "";
      go.disabled = true;
      api("POST", "login", { name: name.value, pin: pin.value, kind: "human" }).then(
        function (r) {
          go.disabled = false;
          if (r.status === 200 && r.json && typeof r.json.token === "string" && typeof r.json.frame === "string") {
            var share = r.json.share || {};
            var o = { token: r.json.token, frame: r.json.frame, name: name.value.trim(), title: typeof share.title === "string" ? share.title : "" };
            saveStore(o);
            enter(o, typeof share.planVersion === "number" ? share.planVersion : 0);
          } else if (r.status === 404) err.textContent = "This share does not exist or has ended.";
          else err.textContent = (r.json && LOGIN_ERRORS[r.json.reason]) || "Login failed (" + r.status + ").";
        },
        function () {
          go.disabled = false;
          err.textContent = "The server did not answer.";
        }
      );
    });
  }

  // ---------------------------------------------------------------- main view

  function enter(o, planVersion) {
    stop();
    sess = { token: o.token, name: o.name, frame: o.frame, title: o.title || "Shared plan", loadedVersion: planVersion, planVersion: planVersion, seq: 0, comments: {}, master: null, agents: [], commentsOpen: true, expiresAt: 0, frameKeys: null, selected: null, first: true };
    buildMain();
    poll(gen);
  }

  function buildMain() {
    clear(root);
    var shell = el("div", "shell");
    var bar = el("div", "bar");
    var title = el("span", "title", sess.title);
    var master = el("span");
    var agents = el("span");
    var expires = el("span", "note");
    var out = el("button", "", "Log out");
    var spacer = el("span", "spacer");
    [title, master, agents, expires, spacer, out].forEach(function (n) {
      bar.appendChild(n);
    });
    var banner = el("div", "banner hidden");
    var bannerText = el("span");
    var reload = el("button", "", "Reload the plan");
    banner.appendChild(bannerText);
    banner.appendChild(reload);
    var main = el("div", "main");
    var frame = document.createElement("iframe");
    frame.className = "frame";
    frame.setAttribute("sandbox", "allow-scripts");
    frame.title = "Plan";
    frame.src = sess.frame;
    var side = el("div", "side");
    var target = el("div", "target");
    var form = el("form");
    var clearSel = el("button", "", "Whole plan");
    clearSel.type = "button";
    var text = el("textarea");
    text.maxLength = 2000;
    text.placeholder = "Your comment";
    var send = el("button", "primary", "Send comment");
    send.type = "submit";
    var ferr = el("p", "error");
    var closedNote = el("p", "note hidden", "Comments are closed.");
    var listTitle = el("h2", "", "Comments");
    var list = el("div");
    var lostTitle = el("h2", "hidden", "Not attached");
    var lostNote = el("p", "note hidden", "The shown plan has no list item for these comments any more.");
    var lost = el("div");
    [target, clearSel, text, send, ferr, closedNote].forEach(function (n) {
      form.appendChild(n);
    });
    [form, listTitle, list, lostTitle, lostNote, lost].forEach(function (n) {
      side.appendChild(n);
    });
    main.appendChild(frame);
    main.appendChild(side);
    [bar, banner, main].forEach(function (n) {
      shell.appendChild(n);
    });
    root.appendChild(shell);
    ui = { master: master, agents: agents, expires: expires, banner: banner, bannerText: bannerText, frame: frame, target: target, text: text, send: send, ferr: ferr, closedNote: closedNote, list: list, lostTitle: lostTitle, lostNote: lostNote, lost: lost };

    out.addEventListener("click", function () {
      var s = sess;
      if (s) api("POST", "logout", {}).then(noop, noop);
      dropStore();
      showLogin("");
    });
    reload.addEventListener("click", function () {
      sess.loadedVersion = sess.planVersion;
      sess.frameKeys = null;
      sess.selected = null;
      ui.frame.src = sess.frame;
      render();
    });
    clearSel.addEventListener("click", function () {
      sess.selected = null;
      renderTarget();
    });
    form.addEventListener("submit", function (ev) {
      ev.preventDefault();
      var body = text.value.trim();
      if (!body) {
        ferr.textContent = "Write a comment first.";
        return;
      }
      ferr.textContent = "";
      send.disabled = true;
      api("POST", "comments", { anchor: sess.selected, text: body, planVersion: sess.loadedVersion }).then(
        function (r) {
          send.disabled = false;
          if (r.status === 200) {
            text.value = "";
            sess.selected = null;
            renderTarget();
          } else if (r.status === 404) endSession();
          else ferr.textContent = commentError(r);
        },
        function () {
          send.disabled = false;
          ferr.textContent = "The server did not answer.";
        }
      );
    });
    renderTarget();
  }

  function noop() {}

  function commentError(r) {
    var reason = r.json && r.json.reason;
    if (reason === "comments-closed") return "Comments are closed.";
    if (reason === "rate") return "Too many comments in a minute. Wait a moment.";
    if (reason === "text-too-long") return "The comment is too long (2000 characters at most).";
    if (reason === "share-full") return "This share has reached its comment limit.";
    return "The comment was not sent (" + r.status + ").";
  }

  function endSession() {
    dropStore();
    showLogin("The share has ended, or you were logged out.");
  }

  // ---------------------------------------------------------------- polling

  function poll(g) {
    if (g !== gen || !sess) return;
    var ac = new AbortController();
    pollAbort = ac;
    var wait = sess.first ? 0 : 25;
    api("GET", "state?after=" + sess.seq + "&wait=" + wait, undefined, ac.signal).then(
      function (r) {
        if (g !== gen) return;
        if (r.status === 404) return endSession();
        if (r.status === 200 && r.json && typeof r.json.seq === "number") {
          sess.first = false;
          apply(r.json);
          return poll(g);
        }
        setTimeout(function () {
          poll(g);
        }, 3000);
      },
      function () {
        if (g !== gen) return;
        setTimeout(function () {
          poll(g);
        }, 3000);
      }
    );
  }

  function apply(j) {
    sess.seq = j.seq;
    if (typeof j.planVersion === "number") sess.planVersion = j.planVersion;
    if (j.share) {
      sess.commentsOpen = j.share.commentsOpen !== false;
      if (typeof j.share.expiresAt === "number") sess.expiresAt = j.share.expiresAt;
    }
    sess.master = j.master && typeof j.master.name === "string" ? j.master : null;
    sess.agents = Array.isArray(j.agents) ? j.agents.filter(function (a) { return a && typeof a.name === "string"; }) : [];
    (Array.isArray(j.comments) ? j.comments : []).forEach(function (c) {
      if (c && typeof c.id === "string" && typeof c.text === "string") sess.comments[c.id] = c;
    });
    render();
  }

  // ---------------------------------------------------------------- render

  function render() {
    if (!ui || !sess) return;
    clear(ui.master);
    if (sess.master) {
      ui.master.appendChild(el("span", "dot" + (sess.master.connected ? " on" : "")));
      ui.master.appendChild(document.createTextNode("Main agent: " + sess.master.name + (sess.master.connected ? " (connected)" : " (not connected)")));
    }
    ui.agents.textContent = sess.agents.length === 0 ? "No other agents" : "Agents (" + sess.agents.length + "): " + sess.agents.map(function (a) { return (typeof a.agent === "string" && a.agent ? a.agent : "agent") + " (agent of " + a.name + ")"; }).join(", ");
    ui.expires.textContent = sess.expiresAt ? "Ends " + new Date(sess.expiresAt).toLocaleString() : "";
    var changed = sess.planVersion !== sess.loadedVersion;
    ui.banner.classList.toggle("hidden", !changed);
    ui.bannerText.textContent = "The plan changed (version " + sess.loadedVersion + " is shown, version " + sess.planVersion + " is current).";
    ui.closedNote.classList.toggle("hidden", sess.commentsOpen);
    ui.text.disabled = !sess.commentsOpen;
    ui.send.disabled = !sess.commentsOpen;
    renderComments();
    postHighlight();
  }

  function renderTarget() {
    if (!ui) return;
    ui.target.textContent = sess.selected ? 'Comment on: "' + short(sess.selected.quote, 120) + '"' : "Comment on the whole plan (click a list item in the plan to comment on it)";
  }

  function attached(c) {
    return !c.anchor || !isAnchor(c.anchor) || sess.frameKeys === null || !!sess.frameKeys[keyOf(c.anchor)];
  }

  function commentNode(c) {
    var box = el("div", "comment" + (c.state === "answered" && typeof c.outcome === "string" ? " " + c.outcome : ""));
    var who = typeof c.name === "string" ? c.name : "";
    if (c.kind === "agent" && typeof c.agent === "string" && c.agent) who = c.agent + " (agent of " + who + ")";
    box.appendChild(el("div", "who", who));
    if (c.anchor && typeof c.anchor.quote === "string") box.appendChild(el("div", "quote", short(c.anchor.quote, 160)));
    box.appendChild(el("div", "body", c.text));
    var st = c.state === "answered" ? "answered: " + String(c.outcome || "") : c.state === "picked-up" ? "picked up" : "sent";
    if (typeof c.planVersion === "number" && c.planVersion !== sess.loadedVersion) st += " (plan version " + c.planVersion + ")";
    box.appendChild(el("div", "status", st));
    if (c.state === "answered" && c.answer && typeof c.answer.text === "string" && c.answer.text) box.appendChild(el("div", "answer", c.answer.text));
    return box;
  }

  function renderComments() {
    clear(ui.list);
    clear(ui.lost);
    var ids = Object.keys(sess.comments).sort(function (a, b) {
      return sess.comments[a].seq - sess.comments[b].seq;
    });
    var lostCount = 0;
    ids.forEach(function (id) {
      var c = sess.comments[id];
      if (attached(c)) ui.list.appendChild(commentNode(c));
      else {
        lostCount++;
        ui.lost.appendChild(commentNode(c));
      }
    });
    if (ids.length - lostCount === 0) ui.list.appendChild(el("p", "note", "No comments yet."));
    ui.lostTitle.classList.toggle("hidden", lostCount === 0);
    ui.lostNote.classList.toggle("hidden", lostCount === 0);
  }

  function postHighlight() {
    if (!ui || !ui.frame.contentWindow || !sess || sess.frameKeys === null) return;
    var anchors = [];
    Object.keys(sess.comments).forEach(function (id) {
      var a = sess.comments[id].anchor;
      if (isAnchor(a) && attached(sess.comments[id])) anchors.push({ quote: a.quote, occurrence: a.occurrence });
    });
    // the frame has an opaque origin (a sandbox that does not grant same-origin), so "*" is the only target that reaches it; the message holds no secret
    ui.frame.contentWindow.postMessage({ type: MSG_HIGHLIGHT, anchors: anchors }, "*");
  }

  // ---------------------------------------------------------------- messages from the plan frame (untrusted)

  window.addEventListener("message", function (e) {
    if (!ui || !sess || e.source !== ui.frame.contentWindow) return;
    var d = e.data;
    if (!d || typeof d !== "object") return;
    if (d.type === MSG_SELECT) {
      if (d.anchor === null) sess.selected = null;
      else if (isAnchor(d.anchor)) sess.selected = { quote: d.anchor.quote, occurrence: d.anchor.occurrence };
      else return;
      renderTarget();
      ui.text.focus();
    } else if (d.type === MSG_ANCHORS) {
      if (!Array.isArray(d.anchors) || d.anchors.length > 5000 || !d.anchors.every(isAnchor)) return;
      var keys = {};
      d.anchors.forEach(function (a) {
        keys[keyOf(a)] = true;
      });
      sess.frameKeys = keys;
      render();
    }
  });

  // ---------------------------------------------------------------- start

  var saved = loadStore();
  if (!saved) showLogin("");
  else {
    // a stored token: ask for the state once; 404 means the token or the share is gone
    sess = { token: saved.token };
    api("GET", "state?wait=0").then(
      function (r) {
        if (r.status === 200 && r.json && typeof r.json.planVersion === "number") enter(saved, r.json.planVersion);
        else showLogin(r.status === 404 ? "" : "The server did not answer as expected.");
        if (r.status === 404) dropStore();
      },
      function () {
        showLogin("The server did not answer.");
      }
    );
  }
})();
