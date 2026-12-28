/* minimal serial console used by the vIOS shell and the virtual kernel. */
(function (global) {
  'use strict';

  var MAX_LINES = 1489;
  var lines = [];
  var listeners = [];
  var container = null;
  var listElement = null;

  function time() {
    var now = new Date();
    function pad(value) { return String(value).padStart(2, '0'); }
    return pad(now.getHours()) + ':' + pad(now.getMinutes()) + ':' + pad(now.getSeconds());
  }

  function emit(line) {
    lines.push(line);
    if (lines.length > MAX_LINES) lines.shift();
    for (var i = 0; i < listeners.length; i++) listeners[i](line);
    if (listElement) {
      var row = document.createElement('div');
      row.className = 'serial__line serial__line--' + line.level;
      row.innerHTML = '<span class="serial__time">' + line.time + '</span><span class="serial__text"></span>';
      row.lastChild.textContent = line.text;
      listElement.appendChild(row);
      while (listElement.childElementCount > MAX_LINES) listElement.removeChild(listElement.firstChild);
      container.scrollTop = container.scrollHeight;
    }
  }

  function attach(containerElement, list) {
    container = containerElement;
    listElement = list;
    listElement.innerHTML = '';
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var row = document.createElement('div');
      row.className = 'serial__line serial__line--' + line.level;
      row.innerHTML = '<span class="serial__time">' + line.time + '</span><span class="serial__text"></span>';
      row.lastChild.textContent = line.text;
      listElement.appendChild(row);
    }
  }

  function log(text, level) {
    emit({ time: time(), text: String(text), level: level || 'info' });
  }

  function clear() {
    lines = [];
    if (listElement) listElement.innerHTML = '';
  }

  function download(fileName) {
    var payload = lines.map(function (line) {
      return '[' + line.time + '] ' + line.level.toUpperCase() + ' ' + line.text;
    }).join('\r\n');
    var blob = new Blob([payload], { type: 'text/plain' });
    var url = URL.createObjectURL(blob);
    var anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName || 'vios-serial.log';
    anchor.click();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function onChange(callback) {
    listeners.push(callback);
  }

  global.ViosSerial = {
    attach: attach,
    log: log,
    clear: clear,
    download: download,
    onChange: onChange,
    getLines: function () { return lines.slice(); }
  };
})(window);

//передаю привет NoRecovery