// Dev harness only. Classic script that runs before the modules on real.html. Gives the real
// hermes-client.js the parts of chrome.* it uses: storage (local, session) and tabs. A "tab" is an
// overlay iframe, because a popup cannot be driven from here. The login page inside it is the mock's real one.
(function () {
  function area(backing, prefix) {
    return {
      get: function (keys) {
        var out = {};
        [].concat(keys).forEach(function (k) {
          var raw = backing.getItem(prefix + k);
          if (raw !== null) out[k] = JSON.parse(raw);
        });
        return Promise.resolve(out);
      },
      set: function (obj) {
        Object.keys(obj).forEach(function (k) { backing.setItem(prefix + k, JSON.stringify(obj[k])); });
        return Promise.resolve();
      },
      remove: function (keys) {
        [].concat(keys).forEach(function (k) { backing.removeItem(prefix + k); });
        return Promise.resolve();
      },
    };
  }

  function events() {
    var set = new Set();
    return {
      addListener: function (f) { set.add(f); },
      removeListener: function (f) { set.delete(f); },
      hasListener: function (f) { return set.has(f); },
      fire: function () { var a = arguments; [].slice.call(Array.from(set)).forEach(function (f) { f.apply(null, a); }); },
    };
  }

  var onUpdated = events();
  var onRemoved = events();
  var open = new Map();
  var next = 100;

  function remove(id) {
    var tab = open.get(id);
    if (!tab) return Promise.resolve();
    open.delete(id);
    tab.box.remove();
    onRemoved.fire(id, { windowId: 1, isWindowClosing: false });
    return Promise.resolve();
  }

  globalThis.chrome = {
    runtime: {},
    storage: { local: area(localStorage, 'ccb-real:local:'), session: area(sessionStorage, 'ccb-real:session:') },
    tabs: {
      create: function (options) {
        var id = next++;
        var box = document.createElement('div');
        box.className = 'harness-tab';
        var bar = document.createElement('div');
        bar.className = 'harness-tab-bar';
        var label = document.createElement('span');
        label.textContent = 'Hermes login (a browser tab in the extension)';
        var close = document.createElement('button');
        close.type = 'button';
        close.textContent = 'Close tab';
        close.addEventListener('click', function () { remove(id); });
        bar.append(label, close);
        var frame = document.createElement('iframe');
        frame.className = 'harness-tab-frame';
        frame.title = 'Hermes login page';
        frame.addEventListener('load', function () {
          var url = '';
          try { url = frame.contentWindow.location.href; } catch (e) { return; }
          if (url && url !== 'about:blank') onUpdated.fire(id, { url: url }, { id: id, url: url });
        });
        frame.src = options.url;
        box.append(bar, frame);
        document.body.appendChild(box);
        open.set(id, { box: box, frame: frame });
        return Promise.resolve({ id: id });
      },
      remove: remove,
      onRemoved: onRemoved,
      onUpdated: onUpdated,
    },
  };
})();
