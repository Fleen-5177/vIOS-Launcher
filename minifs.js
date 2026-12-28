/*
 * minifs — vIOS virtual filesystem.
 *
 * All system and user data lives in IndexedDB (store "nodes", keyed by
 * absolute path). If IndexedDB is unavailable — for example a browser that
 * blocks it on file:// — the same API transparently falls back to memory so
 * the page still boots, with a visible warning in Serial Debug.
 */
(function (global) {
  'use strict';

  var DEFAULT_DB_NAME = 'vios.system';
  var DEFAULT_DB_VERSION = 1;
  var DEFAULT_STORE_NODES = 'nodes';
  var DEFAULT_STORE_META = 'meta';
  var encoder = new TextEncoder();
  var decoder = new TextDecoder();

  function normalize(input) {
    if (!input) return '/';
    var parts = String(input).replace(/\\/g, '/').split('/');
    var stack = [];
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (!part || part === '.') continue;
      if (part === '..') stack.pop();
      else stack.push(part);
    }
    return '/' + stack.join('/');
  }

  function parentOf(path) {
    if (path === '/') return null;
    var index = path.lastIndexOf('/');
    return index <= 0 ? '/' : path.slice(0, index);
  }

  function nameOf(path) {
    return path === '/' ? '/' : path.slice(path.lastIndexOf('/') + 1);
  }

  function requestToPromise(request) {
    return new Promise(function (resolve, reject) {
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error); };
    });
  }

  function transactionDone(tx) {
    return new Promise(function (resolve, reject) {
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error); };
      tx.onabort = function () { reject(tx.error || new Error('Transaction aborted')); };
    });
  }

  function ViosVFS(options) {
    options = options || {};
    this.db = null;
    this.memory = null;
    this.backend = 'none';
    this.fallbackReason = null;
    this.name = options.databaseName || DEFAULT_DB_NAME;
    this.version = options.databaseVersion || DEFAULT_DB_VERSION;
    this.storeNodes = options.objectStoreName || DEFAULT_STORE_NODES;
    this.storeMeta = options.metadataStoreName || DEFAULT_STORE_META;
  }

  ViosVFS.prototype.open = async function () {
    if (this.db || this.memory) return this;
    try {
      var self = this;
      this.db = await new Promise(function (resolve, reject) {
        var request = indexedDB.open(self.name, self.version);
        request.onupgradeneeded = function () {
          var db = request.result;
          if (!db.objectStoreNames.contains(self.storeNodes)) {
            var nodes = db.createObjectStore(self.storeNodes, { keyPath: 'path' });
            nodes.createIndex('parent', 'parent', { unique: false });
          }
          if (!db.objectStoreNames.contains(self.storeMeta)) {
            db.createObjectStore(self.storeMeta, { keyPath: 'key' });
          }
        };
        request.onsuccess = function () { resolve(request.result); };
        request.onerror = function () { reject(request.error || new Error('IndexedDB open failed')); };
        request.onblocked = function () { reject(new Error('IndexedDB is blocked by another tab')); };
      });
      this.backend = 'indexeddb';
    } catch (error) {
      this.memory = new Map();
      this.memoryMeta = new Map();
      this.backend = 'memory';
      this.fallbackReason = error.message;
    }
    if (await this.exists('/')) return this;
    await this._put({ path: '/', name: '/', parent: null, type: 'dir', mtime: Date.now() });
    return this;
  };

  ViosVFS.prototype._ensureOpen = function () {
    if (!this.db && !this.memory) throw new Error('Filesystem is not mounted');
  };

  ViosVFS.prototype._put = async function (node) {
    this._ensureOpen();
    if (this.memory) {
      this.memory.set(node.path, node);
      return node;
    }
    var db = this.db;
    var tx = db.transaction(this.storeNodes, 'readwrite');
    tx.objectStore(this.storeNodes).put(node);
    await transactionDone(tx);
    return node;
  };

  ViosVFS.prototype._getRaw = async function (path) {
    this._ensureOpen();
    var key = normalize(path);
    if (this.memory) return this.memory.get(key) || null;
    var tx = this.db.transaction(this.storeNodes, 'readonly');
    return (await requestToPromise(tx.objectStore(this.storeNodes).get(key))) || null;
  };

  ViosVFS.prototype.resolvePath = async function (path) {
    var pending = normalize(path).split('/').filter(Boolean);
    var resolved = [];
    var hops = 0;
    for (var i = 0; i < pending.length; i++) {
      resolved.push(pending[i]);
      var candidate = '/' + resolved.join('/');
      var node = await this._getRaw(candidate);
      if (node && node.type === 'link') {
        if (++hops > 40) throw new Error('Too many symbolic links: ' + normalize(path));
        resolved = normalize(node.target).split('/').filter(Boolean);
        pending = resolved.concat(pending.slice(i + 1));
        resolved = [];
        i = -1;
      }
    }
    return '/' + resolved.join('/');
  };

  ViosVFS.prototype._get = async function (path) {
    return this._getRaw(await this.resolvePath(path));
  };

  ViosVFS.prototype._delete = async function (path) {
    this._ensureOpen();
    var key = normalize(path);
    if (this.memory) {
      this.memory.delete(key);
      return;
    }
    var tx = this.db.transaction(this.storeNodes, 'readwrite');
    tx.objectStore(this.storeNodes).delete(key);
    await transactionDone(tx);
  };

  ViosVFS.prototype._all = async function () {
    this._ensureOpen();
    if (this.memory) return Array.from(this.memory.values());
    var tx = this.db.transaction(this.storeNodes, 'readonly');
    return await requestToPromise(tx.objectStore(this.storeNodes).getAll());
  };

  ViosVFS.prototype.exists = async function (path) {
    return !!(await this._get(path));
  };

  ViosVFS.prototype.stat = async function (path) {
    var node = await this._get(path);
    if (!node) return null;
    return {
      path: node.path,
      name: node.name,
      parent: node.parent,
      type: node.type,
      encoding: node.encoding || null,
      size: node.size || 0,
      mtime: node.mtime
    };
  };

  ViosVFS.prototype.mkdirp = async function (path) {
    var target = await this.resolvePath(path);
    if (target === '/') return;
    var parts = target.slice(1).split('/');
    var current = '';
    for (var i = 0; i < parts.length; i++) {
      current += '/' + parts[i];
      var node = await this._get(current);
      if (node) {
        if (node.type !== 'dir') throw new Error('Not a directory: ' + current);
        continue;
      }
      var parent = parentOf(current);
      var parentNode = await this._get(parent);
      if (!parentNode) throw new Error('Missing parent directory: ' + parent);
      await this._put({
        path: current,
        name: parts[i],
        parent: parent,
        type: 'dir',
        mtime: Date.now()
      });
    }
  };

  ViosVFS.prototype.list = async function (path) {
    var dir = await this.resolvePath(path);
    var node = await this._get(dir);
    if (!node) throw new Error('No such directory: ' + dir);
    if (node.type !== 'dir') throw new Error('Not a directory: ' + dir);
    var children;
    if (this.memory) {
      children = Array.from(this.memory.values()).filter(function (entry) { return entry.parent === dir; });
    } else {
      var tx = this.db.transaction(this.storeNodes, 'readonly');
      children = await requestToPromise(tx.objectStore(this.storeNodes).index('parent').getAll(dir));
    }
    children.sort(function (a, b) {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return {
      path: dir,
      parent: parentOf(dir),
      entries: children.map(function (entry) {
        return {
          name: entry.name,
          path: entry.path,
          type: entry.type,
          target: entry.target || null,
          size: entry.size || 0,
          mtime: entry.mtime
        };
      })
    };
  };

  ViosVFS.prototype.writeFile = async function (path, data, options) {
    options = options || {};
    var target = await this.resolvePath(path);
    if (target === '/') throw new Error('Cannot write to root');
    await this.mkdirp(parentOf(target));
    var binary = !!options.binary;
    var stored = data;
    var size;
    if (binary) {
      if (data instanceof ArrayBuffer) stored = data;
      else if (ArrayBuffer.isView(data)) stored = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
      else throw new TypeError('Binary writes require an ArrayBuffer');
      size = stored.byteLength;
    } else {
      stored = String(data);
      size = encoder.encode(stored).length;
    }
    await this._put({
      path: target,
      name: nameOf(target),
      parent: parentOf(target),
      type: 'file',
      encoding: binary ? 'binary' : 'utf8',
      size: size,
      mtime: Date.now(),
      data: stored
    });
    return { path: target, size: size };
  };

  ViosVFS.prototype.writeText = function (path, text) {
    return this.writeFile(path, text, { binary: false });
  };

  ViosVFS.prototype.writeBinary = function (path, bytes) {
    return this.writeFile(path, bytes, { binary: true });
  };

  ViosVFS.prototype.readBinary = async function (path) {
    var node = await this._get(path);
    if (!node) throw new Error('No such file: ' + normalize(path));
    if (node.type !== 'file') throw new Error('Not a file: ' + normalize(path));
    if (node.encoding === 'binary') return node.data;
    return encoder.encode(node.data).buffer;
  };

  ViosVFS.prototype.readText = async function (path) {
    var node = await this._get(path);
    if (!node) throw new Error('No such file: ' + normalize(path));
    if (node.type !== 'file') throw new Error('Not a file: ' + normalize(path));
    if (node.encoding === 'binary') return decoder.decode(node.data);
    return node.data;
  };

  ViosVFS.prototype.readJSON = async function (path, fallback) {
    try {
      return JSON.parse(await this.readText(path));
    } catch (error) {
      if (arguments.length > 1) return fallback;
      throw error;
    }
  };

  ViosVFS.prototype.writeJSON = function (path, value) {
    return this.writeText(path, JSON.stringify(value, null, 2) + '\n');
  };

  ViosVFS.prototype.removeTree = async function (path) {
    var target = normalize(path);
    if (target === '/') {
      var all = await this._all();
      for (var i = 0; i < all.length; i++) {
        if (all[i].path !== '/') await this._delete(all[i].path);
      }
      return;
    }
    var rawNode = await this._getRaw(target);
    if (rawNode && rawNode.type === 'link') {
      await this._delete(target);
      return;
    }
    target = await this.resolvePath(target);
    var list = await this.list(target);
    for (var j = 0; j < list.entries.length; j++) {
      if (list.entries[j].type === 'dir') await this.removeTree(list.entries[j].path);
      else await this._delete(list.entries[j].path);
    }
    await this._delete(target);
  };

  ViosVFS.prototype.copyTree = async function (from, to) {
    var source = normalize(from);
    var target = normalize(to);
    var node = await this._get(source);
    if (!node) throw new Error('No such path: ' + source);
    if (node.type === 'dir') {
      await this.mkdirp(target);
      var list = await this.list(source);
      for (var i = 0; i < list.entries.length; i++) {
        await this.copyTree(list.entries[i].path, target + '/' + list.entries[i].name);
      }
    } else if (node.encoding === 'binary') {
      await this.writeBinary(target, node.data);
    } else {
      await this.writeText(target, node.data);
    }
  };

  ViosVFS.prototype.allPaths = async function () {
    var all = await this._all();
    return all.map(function (node) {
      return { path: node.path, type: node.type, target: node.target || null, size: node.size || 0 };
    });
  };

  ViosVFS.prototype.createSymlink = async function (path, target) {
    var linkPath = normalize(path);
    var linkTarget = normalize(target);
    if (linkPath === '/' || linkTarget === linkPath) throw new Error('Invalid symbolic link');
    await this.mkdirp(parentOf(linkPath));
    var existing = await this._getRaw(linkPath);
    if (existing) {
      if (existing.type === 'link' && existing.target === linkTarget) return existing;
      throw new Error('Path already exists: ' + linkPath);
    }
    if (!(await this._get(linkTarget))) throw new Error('Symbolic link target does not exist: ' + linkTarget);
    return this._put({
      path: linkPath,
      name: nameOf(linkPath),
      parent: parentOf(linkPath),
      type: 'link',
      target: linkTarget,
      mtime: Date.now()
    });
  };

  ViosVFS.prototype.usage = async function () {
    var all = await this._all();
    var files = 0;
    var dirs = 0;
    var bytes = 0;
    for (var i = 0; i < all.length; i++) {
      if (all[i].type === 'file') {
        files++;
        bytes += all[i].size || 0;
      } else if (all[i].type === 'dir') {
        dirs++;
      } else {
        files++;
      }
    }
    return { files: files, directories: dirs, bytes: bytes };
  };

  ViosVFS.prototype.reset = async function () {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
    this.memory = null;
    if (this.backend === 'indexeddb') {
      var dbName = this.name;
      await new Promise(function (resolve) {
        var request = indexedDB.deleteDatabase(dbName);
        request.onsuccess = resolve;
        request.onerror = resolve;
        request.onblocked = resolve;
      });
    }
    await this.open();
  };

  ViosVFS.prototype.getMeta = async function (key) {
    if (this.memory) {
      return this.memoryMeta.has(key) ? this.memoryMeta.get(key) : null;
    }
    var tx = this.db.transaction(this.storeMeta, 'readonly');
    var record = await requestToPromise(tx.objectStore(this.storeMeta).get(key));
    return record ? record.value : null;
  };

  ViosVFS.prototype.setMeta = async function (key, value) {
    if (this.memory) {
      this.memoryMeta.set(key, value);
      return;
    }
    var tx = this.db.transaction(this.storeMeta, 'readwrite');
    tx.objectStore(this.storeMeta).put({ key: key, value: value });
    await transactionDone(tx);
  };

  ViosVFS.prototype.deleteMeta = async function (key) {
    if (this.memory) {
      this.memoryMeta.delete(key);
      return;
    }
    var tx = this.db.transaction(this.storeMeta, 'readwrite');
    tx.objectStore(this.storeMeta).delete(key);
    await transactionDone(tx);
  };

  function createFs(options) {
    return new ViosVFS(options);
  }

  global.ViosVFS = ViosVFS;
  global.createFs = createFs;
  global.viosPath = { normalize: normalize, parentOf: parentOf, nameOf: nameOf };
  if (typeof module === 'object' && module.exports) {
    module.exports = { ViosVFS: ViosVFS, createFs: createFs };
  }
})(typeof window !== 'undefined' ? window : globalThis);
