// Dev harness only. A classic script that runs before the modules: gives the page the small part
// of chrome.storage.local that chat.js uses, backed by sessionStorage and kept apart per scenario.
(function () {
  var params = new URLSearchParams(location.search);
  var scenario = params.get('scenario') || 'default';
  var prefix = 'ccb-fake:' + scenario + ':';
  if (params.get('fresh')) {
    Object.keys(sessionStorage).forEach(function (k) {
      if (k.indexOf('ccb-fake') === 0 && k.indexOf(scenario) !== -1) sessionStorage.removeItem(k);
    });
  }
  function read(key) {
    var raw = sessionStorage.getItem(prefix + key);
    return raw === null ? undefined : JSON.parse(raw);
  }
  globalThis.chrome = {
    storage: {
      local: {
        get: function (keys) {
          var out = {};
          [].concat(keys).forEach(function (k) { var v = read(k); if (v !== undefined) out[k] = v; });
          return Promise.resolve(out);
        },
        set: function (obj) {
          Object.keys(obj).forEach(function (k) { sessionStorage.setItem(prefix + k, JSON.stringify(obj[k])); });
          return Promise.resolve();
        },
        remove: function (keys) {
          [].concat(keys).forEach(function (k) { sessionStorage.removeItem(prefix + k); });
          return Promise.resolve();
        },
      },
    },
  };
})();
