/*
 * Firmware handling: loading .vipsw images, validating them and applying
 * them to the virtual filesystem. Update vs. reset is driven by the
 * firmware manifest (`preservePaths`), never by hardcoded system paths.
 * клод вайбкод победа
 */
(function (global) {
  'use strict';

  var decoder = new TextDecoder();

  function isPreserved(path, preservePaths) {
    for (var i = 0; i < preservePaths.length; i++) {
      var prefix = preservePaths[i];
      if (path === prefix || path.indexOf(prefix + '/') === 0) return true;
    }
    return false;
  }

  function formatBytes(value) {
    if (!value) return '0 B';
    if (value < 1024) return value + ' B';
    if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB';
    return (value / 1024 / 1024).toFixed(2) + ' MB';
  }

  function parse(buffer) {
    var parsed = global.ViosPackage.read(buffer);
    if (parsed.kind !== 'vipsw') {
      throw new Error('This file is not a vIOS firmware image (.vipsw)');
    }
    var meta = parsed.meta || {};
    if (!meta.version) throw new Error('Firmware manifest has no version');
    if (!meta.bootPath) throw new Error('Firmware manifest has no boot path');
    return parsed;
  }

  function verify(parsed, onProgress) {
    var files = parsed.entries.filter(function (entry) { return entry.type === 'file'; });
    for (var i = 0; i < files.length; i++) {
      if (!parsed.verify(files[i])) {
        throw new Error('Integrity check failed for ' + files[i].path);
      }
      if (onProgress && (i % 25 === 0 || i === files.length - 1)) {
        onProgress((i + 1) / files.length);
      }
    }
    return files.length;
  }

  async function install(fs, parsed, options) {
    options = options || {};
    var onProgress = options.onProgress || function () {};
    var log = options.log || function () {};
    var erase = !!options.erase;
    var meta = parsed.meta;
    var preservePaths = meta.preservePaths || [];
    var steps = [];

    onProgress(0.01, erase ? 'Erasing virtual storage' : 'Preparing system update');
    if (erase) {
      await fs.reset();
      log('firmware: storage erased', 'warn');
    }

    onProgress(0.04, 'Verifying package integrity');
    var fileCount = verify(parsed, function (part) {
      onProgress(0.04 + part * 0.08, 'Verifying package integrity');
    });
    log('firmware: integrity ok, ' + fileCount + ' files');

    var incoming = new Set();
    for (var i = 0; i < parsed.entries.length; i++) incoming.add(parsed.entries[i].path);

    onProgress(0.13, 'Removing outdated system files');
    var existing = await fs.allPaths();
    var stale = existing
      .filter(function (node) {
        return node.path !== '/' && !incoming.has(node.path) && !isPreserved(node.path, preservePaths);
      })
      .sort(function (a, b) { return b.path.length - a.path.length; });

    for (var s = 0; s < stale.length; s++) {
      await fs.removeTree(stale[s].path);
    }
    if (stale.length) log('firmware: removed ' + stale.length + ' obsolete path(s)');

    var dirs = parsed.entries.filter(function (entry) { return entry.type === 'dir'; });
    var files = parsed.entries.filter(function (entry) { return entry.type === 'file'; });
    var links = parsed.entries.filter(function (entry) { return entry.type === 'link'; });
    var total = dirs.length + files.length + links.length;
    var done = 0;

    for (var d = 0; d < dirs.length; d++) {
      await fs.mkdirp(dirs[d].path);
      done++;
      if (done % 20 === 0) onProgress(0.15 + 0.8 * (done / total), 'Writing system image');
    }

    for (var f = 0; f < files.length; f++) {
      var entry = files[f];
      if (isPreserved(entry.path, preservePaths) && await fs.exists(entry.path)) {
        done++;
        continue;
      }
      if (entry.binary) await fs.writeBinary(entry.path, entry.data);
      else await fs.writeText(entry.path, decoder.decode(entry.data));
      done++;
      if (done % 10 === 0 || f === files.length - 1) {
        onProgress(0.15 + 0.8 * (done / total), 'Writing system image');
      }
    }

    for (var l = 0; l < links.length; l++) {
      var link = links[l];
      if (isPreserved(link.path, preservePaths) && await fs.exists(link.path)) {
        done++;
        continue;
      }
      await fs.createSymlink(link.path, link.target);
      done++;
    }

    var record = Object.assign({}, meta, {
      installedAt: new Date().toISOString(),
      installedFiles: files.length,
      installedBytes: meta.byteCount || parsed.dataLength,
      source: options.source || 'local'
    });
    await fs.setMeta('firmware', record);
    onProgress(0.98, 'Finishing installation');
    await fs.writeText(
      '/private/var/mobile/Library/Logs/install.vlog',
      '[' + new Date().toISOString() + '] installed vIOS ' + meta.version +
        ' (' + meta.build + ') ' + (erase ? 'clean' : 'update') + '\n'
    );
    onProgress(1, 'Firmware installed');
    return record;
  }

  async function installedInfo(fs) {
    var record = await fs.getMeta('firmware');
    if (!record) return null;
    var bootExists = await fs.exists(record.bootPath || '/System/Library/CoreServices/bootmgr.vjs');
    return Object.assign({}, record, { bootAvailable: bootExists });
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var script = document.createElement('script');
      script.src = src;
      script.onload = resolve;
      script.onerror = function () { reject(new Error('Cannot load ' + src)); };
      document.head.appendChild(script);
    });
  }

  function isFileProtocol() {
    return typeof location !== 'undefined' && location.protocol === 'file:';
  }

  function withParent(url) {
    if (!url || /^([a-z]+:)?\/\//i.test(url) || url.indexOf('../') === 0) return [];
    return [url, '../' + url];
  }

  /**
   * Try to obtain the firmware without a server.
   *   http(s): fetch() first, then the base64 wrapper (dist/vIOS.vipsw.js)
   *   file://: never fetch() — browsers block it with CORS; load the wrapper
   *            through a <script> tag instead, which works from disk.
   */
  async function loadDefault(url, embeddedUrl) {
    var attempts = [];
    var fetchCandidates = withParent(url);
    var embeddedCandidates = withParent(embeddedUrl);

    if (!isFileProtocol()) {
      for (var i = 0; i < fetchCandidates.length; i++) {
        try {
          var response = await fetch(fetchCandidates[i], { cache: 'no-store' });
          if (!response.ok) throw new Error('HTTP ' + response.status);
          return {
            name: fetchCandidates[i].split('/').pop(),
            method: 'fetch',
            buffer: await response.arrayBuffer()
          };
        } catch (error) {
          attempts.push('fetch ' + fetchCandidates[i] + ': ' + error.message);
        }
      }
    }

    for (var j = 0; j < embeddedCandidates.length; j++) {
      try {
        if (!global.VIOS_FIRMWARE) await loadScript(embeddedCandidates[j]);
        if (global.VIOS_FIRMWARE && global.VIOS_FIRMWARE.base64) {
          var bytes = global.ViosPackage.fromBase64(global.VIOS_FIRMWARE.base64);
          return {
            name: global.VIOS_FIRMWARE.name || 'vIOS.vipsw',
            method: 'embedded',
            buffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
          };
        }
        attempts.push('embedded ' + embeddedCandidates[j] + ': manifest missing');
      } catch (error) {
        attempts.push('embedded ' + embeddedCandidates[j] + ': ' + error.message);
      }
    }

    if (isFileProtocol()) {
      attempts.push('file:// blocks fetch() of local .vipsw — keep dist/vIOS.vipsw.js next to the page or use "Select .vipsw…"');
    }

    var failure = new Error('Firmware not found');
    failure.attempts = attempts;
    throw failure;
  }

  async function fromFile(file) {
    return { name: file.name, method: 'file', buffer: await file.arrayBuffer() };
  }

  global.ViosFirmware = {
    parse: parse,
    verify: verify,
    install: install,
    installedInfo: installedInfo,
    loadDefault: loadDefault,
    fromFile: fromFile,
    formatBytes: formatBytes,
    isPreserved: isPreserved
  };
})(window);
