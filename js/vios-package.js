/*
 * vIOS package container — shared by the Node build tools and the browser.
 *
 * One container format is used for both firmware images (.vipsw) and
 * application packages (.vipa):
 *
 *   [ 8 bytes magic "VIOSPKG1" ]
 *   [ u32 LE container version ]
 *   [ u32 LE header JSON length ]
 *   [ header JSON (UTF-8) ]
 *   [ raw entry data, concatenated ]
 *
 * The header is the only source of truth: every file entry carries its
 * offset, size and an FNV-1a integrity hash. No external dependencies are
 * required on either side, so the page keeps working from file://.
 */
(function (root, factory) {
  var api = factory();
  if (typeof vios !== 'undefined' && vios && typeof vios.defineModule === 'function') {
    vios.defineModule('com.vios.package', function () { return api; });
  } else if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.ViosPackage = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var MAGIC = 'VIOSPKG1';
  var CONTAINER_VERSION = 1;
  var encoder = new TextEncoder();
  var decoder = new TextDecoder();

  function fnv1a(bytes) {
    var hash = 0x811c9dc5;
    for (var i = 0; i < bytes.length; i++) {
      hash ^= bytes[i];
      hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0;
    }
    return ('0000000' + hash.toString(16)).slice(-8);
  }

  function toBytes(value) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (typeof value === 'string') return encoder.encode(value);
    throw new TypeError('Cannot convert value to bytes');
  }

  /**
   * Build a container.
   * entries: [{ path, type: 'file'|'dir', binary?: boolean, data: string|Uint8Array }]
   */
  function write(options) {
    var kind = options.kind;
    if (kind !== 'vipsw' && kind !== 'vipa') {
      throw new Error('Unknown package kind: ' + kind);
    }

    var headerEntries = [];
    var blobs = [];
    var offset = 0;

    for (var i = 0; i < options.entries.length; i++) {
      var entry = options.entries[i];
      if (entry.type === 'dir') {
        headerEntries.push({ path: entry.path, type: 'dir' });
        continue;
      }
      if (entry.type === 'link') {
        headerEntries.push({ path: entry.path, type: 'link', target: entry.target });
        continue;
      }
      var bytes = toBytes(entry.data);
      headerEntries.push({
        path: entry.path,
        type: 'file',
        binary: !!entry.binary,
        offset: offset,
        size: bytes.length,
        hash: fnv1a(bytes)
      });
      blobs.push(bytes);
      offset += bytes.length;
    }

    var header = {
      kind: kind,
      meta: options.meta || {},
      createdAt: new Date().toISOString(),
      entryCount: headerEntries.length,
      dataLength: offset,
      entries: headerEntries
    };

    var headerBytes = encoder.encode(JSON.stringify(header));
    var total = 8 + 4 + 4 + headerBytes.length + offset;
    var out = new Uint8Array(total);
    out.set(encoder.encode(MAGIC), 0);

    var view = new DataView(out.buffer);
    view.setUint32(8, CONTAINER_VERSION, true);
    view.setUint32(12, headerBytes.length, true);
    out.set(headerBytes, 16);

    var cursor = 16 + headerBytes.length;
    for (var b = 0; b < blobs.length; b++) {
      out.set(blobs[b], cursor);
      cursor += blobs[b].length;
    }
    return out;
  }

  /**
   * Parse a container. Returns header fields plus:
   *   entries[].data — Uint8Array (files only)
   *   verify(entry) — compares the stored hash
   */
  function read(input) {
    var bytes = toBytes(input);
    if (bytes.length < 16) throw new Error('Package is too small');

    var magic = decoder.decode(bytes.subarray(0, 8));
    if (magic !== MAGIC) throw new Error('Not a vIOS package (bad magic)');

    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var version = view.getUint32(8, true);
    if (version !== CONTAINER_VERSION) {
      throw new Error('Unsupported package version: ' + version);
    }

    var headerLength = view.getUint32(12, true);
    var headerEnd = 16 + headerLength;
    if (headerEnd > bytes.length) throw new Error('Package header is truncated');

    var header;
    try {
      header = JSON.parse(decoder.decode(bytes.subarray(16, headerEnd)));
    } catch (error) {
      throw new Error('Package header is not valid JSON');
    }

    var dataStart = headerEnd;
    var entries = (header.entries || []).map(function (entry) {
      if (entry.type === 'dir') {
        return { path: entry.path, type: 'dir' };
      }
      if (entry.type === 'link') {
        return { path: entry.path, type: 'link', target: entry.target };
      }
      var start = dataStart + entry.offset;
      var end = start + entry.size;
      if (end > bytes.length) throw new Error('Entry is out of bounds: ' + entry.path);
      return {
        path: entry.path,
        type: 'file',
        binary: !!entry.binary,
        size: entry.size,
        hash: entry.hash,
        data: bytes.subarray(start, end)
      };
    });

    return {
      kind: header.kind,
      meta: header.meta || {},
      createdAt: header.createdAt,
      entryCount: header.entryCount,
      dataLength: header.dataLength,
      entries: entries,
      verify: function (entry) {
        return entry.type === 'file' && fnv1a(entry.data) === entry.hash;
      }
    };
  }

  function readText(entry) {
    return decoder.decode(entry.data);
  }

  function toBase64(bytes) {
    var source = toBytes(bytes);
    var chunks = [];
    for (var i = 0; i < source.length; i += 0x8000) {
      chunks.push(String.fromCharCode.apply(null, source.subarray(i, i + 0x8000)));
    }
    return btoa(chunks.join(''));
  }

  function fromBase64(text) {
    var binary = atob(text);
    var out = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  }

  return {
    MAGIC: MAGIC,
    VERSION: CONTAINER_VERSION,
    write: write,
    read: read,
    readText: readText,
    toBytes: toBytes,
    toBase64: toBase64,
    fromBase64: fromBase64,
    fnv1a: fnv1a
  };
});
