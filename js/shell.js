/*
 * vIOS setup shell.
 *
 * Owns the IndexedDB filesystem, the firmware installer, the device frames
 * and the Serial Debug console. The virtual system is mounted inside
 * #viosScreen only — the shell itself is never replaced.
 */
(function () {
  'use strict';

  const FRAMES = {
    home: {
      label: 'Home Button',
      device: 'iPhone 8',
      model: 'iPhone10,1',
      width: 375,
      height: 667,
      scale: 2
    },
    notch: {
      label: 'Large Notch',
      device: 'iPhone 13',
      model: 'iPhone14,5',
      width: 390,
      height: 844,
      scale: 3
    },
    smallnotch: {
      label: 'Small Notch',
      device: 'iPhone 15',
      model: 'iPhone15,4',
      width: 393,
      height: 852,
      scale: 3
    },
    island: {
      label: 'Dynamic Island',
      device: 'iPhone 15 Pro',
      model: 'iPhone16,1',
      width: 393,
      height: 852,
      scale: 3
    }
  };

  const TEXT_FILE = /(\.(vjs|vjson|vplist|vtxt|vlog|vxml|vcss|js|json|css|html|svg|txt|md|vios|viosmod|log|plist|xml)|(^|\/)hosts)$/i;

  const MOBILEGESTALT_PATH =
    '/private/var/containers/Shared/SystemGroup/systemgroup.com.apple.mobilegestaltcache/Library/Caches/com.apple.MobileGestalt.vplist';

  function mobileGestaltForFrame(frame, identity) {
    const spec = FRAMES[frame] || FRAMES.island;
    return {
      CacheExtra: {
        ProductType: spec.model,
        ProductVersion: '15.0',
        ProductBuildVersion: '22A3354',
        UniqueDeviceID: identity ? identity.udid : 'SIMULATOR-0001',
        DeviceName: spec.device,
        HardwareModel: spec.model,
        DeviceClassNumber: 1,
        MainScreenWidth: spec.width,
        MainScreenHeight: spec.height,
        MainScreenScale: spec.scale,
        ScreenScale: spec.scale,
        NativeScale: spec.scale
      },
      CacheData: {
        MarketingName: spec.device,
        DeviceClass: 'iPhone',
        ScreenWidth: spec.width,
        ScreenHeight: spec.height,
        ScreenScale: spec.scale
      }
    };
  }

  function $(id) {
    return document.getElementById(id);
  }

  function delay(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function formatBytes(value) {
    return window.ViosFirmware.formatBytes(value);
  }

  function randomHex(length) {
    const alphabet = '0123456789ABCDEF';
    let output = '';
    const source = new Uint8Array(length);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(source);
    } else {
      for (let i = 0; i < length; i++) source[i] = Math.floor(Math.random() * 256);
    }
    for (let i = 0; i < length; i++) output += alphabet[source[i] % 16];
    return output;
  }

  function ViosShell() {
    this.fs = new window.ViosVFS();
    this.state = {
      frame: 'island',
      fullscreen: false,
      viewMode: 'framed',
      bootOnLoad: true
    };
    this.kernel = null;
    this.launched = false;
    this.preFullscreenMode = 'framed';
    this.booting = false;
    this.busy = false;
    this.powered = false;
    this.firmwareSource = null;
    this.firmwareParsed = null;
    this.firmwareRecord = null;
    this.identity = null;
    this.fsCwd = '/';
    this.history = [];
    this.historyIndex = -1;
    this.layoutQueued = false;

    this.el = {
      device: $('device'),
      deviceScreen: $('deviceScreen'),
      viosScreen: $('viosScreen'),
      screenOff: $('screenOff'),
      screenOffTitle: $('screenOffTitle'),
      screenOffText: $('screenOffText'),
      screenOffBoot: $('screenOffBoot'),
      homeButton: $('homeButton'),
      stage: $('stage'),
      stageFit: $('stageFit'),
      stageMeta: $('stageMeta'),
      badge: $('firmwareBadge'),
      powerButton: $('powerButton'),
      fullscreenButton: $('fullscreenButton'),
      fullscreenExit: $('fullscreenExit'),
      launchButton: $('launchButton'),
      launchHint: $('launchHint'),
      firmwareFile: $('firmwareFile'),
      fwSource: $('fwSource'),
      fwVersion: $('fwVersion'),
      fwBuild: $('fwBuild'),
      fwSize: $('fwSize'),
      fwFiles: $('fwFiles'),
      fwInstalled: $('fwInstalled'),
      progressFill: $('progressFill'),
      progressLabel: $('progressLabel'),
      btnInstall: $('btnInstall'),
      btnCleanInstall: $('btnCleanInstall'),
      btnChooseFirmware: $('btnChooseFirmware'),
      btnResetData: $('btnResetData'),
      storageBackend: $('storageBackend'),
      storageUsed: $('storageUsed'),
      storagePaths: $('storagePaths'),
      fsPath: $('fsPath'),
      fsList: $('fsList'),
      fsPreview: $('fsPreview'),
      fsUp: $('fsUp'),
      fsRefresh: $('fsRefresh'),
      serial: $('serial'),
      serialList: $('serialList'),
      serialForm: $('serialForm'),
      serialInput: $('serialInput'),
      btnClearLog: $('btnClearLog'),
      btnDownloadLog: $('btnDownloadLog'),
      bootOnLoad: $('bootOnLoad'),
      viewMode: $('viewMode')
    };

    this.bridge = {
      mount: this.el.viosScreen,
      fs: this.fs,
      log: (text, level) => window.ViosSerial.log(text, level),
      device: () => this.deviceInfo(),
      firmware: () => this.firmwareRecord,
      setKernel: (kernel) => {
        this.kernel = kernel;
        window.ViosSerial.log('host: kernel registered (' + kernel.kernel.name + ' ' + kernel.kernel.version + ')');
        this.updatePowerButton();
      },
      reboot: () => this.reboot(),
      powerOff: () => this.powerOff()
    };
  }

  ViosShell.prototype.init = async function () {
    window.ViosSerial.attach(this.el.serial, this.el.serialList);
    window.ViosSerial.log('vIOS setup shell 0.1.0', 'info');
    window.ViosSerial.onChange((line) => {
      if (line.level === 'error') this.applyErrorState(line.text);
    });

    try {
      await this.fs.open();
    } catch (error) {
      window.ViosSerial.log('host: filesystem mount failed: ' + error.message, 'error');
      return;
    }

    if (this.fs.backend === 'memory') {
      window.ViosSerial.log('host: IndexedDB unavailable (' + this.fs.fallbackReason + ')', 'warn');
      window.ViosSerial.log('host: filesystem is running in memory; data will not persist', 'warn');
    } else {
      window.ViosSerial.log('host: filesystem mounted on IndexedDB');
    }

    await this.loadIdentity();
    await this.loadSettings();
    await this.refreshFirmwareState();
    await this.refreshStorage();
    await this.renderFiles();

    this.bindUI();
    this.applyFrame(this.state.frame, false);
    this.applyViewMode(this.state.viewMode === 'framed' ? 'framed' : 'launch');
    this.el.bootOnLoad.checked = this.state.bootOnLoad;
    this.updatePowerButton();

    this.loadDefaultFirmware();

    if (this.state.viewMode === 'framed' && this.firmwareRecord && this.firmwareRecord.bootAvailable && this.state.bootOnLoad) {
      setTimeout(() => {
        if (!this.powered && this.firmwareRecord && this.firmwareRecord.bootAvailable) this.boot();
      }, 400);
    }
  };

  ViosShell.prototype.loadIdentity = async function () {
    let identity = await this.fs.getMeta('device.identity');
    if (!identity) {
      identity = {
        udid: randomHex(24),
        serial: 'F2L' + randomHex(9)
      };
      await this.fs.setMeta('device.identity', identity);
      window.ViosSerial.log('host: provisioned device identity ' + identity.serial);
    }
    this.identity = identity;
  };

  ViosShell.prototype.deviceInfo = function () {
    const frame = FRAMES[this.state.frame] || FRAMES.island;
    return {
      frame: this.state.frame,
      frameLabel: frame.label,
      model: frame.model,
      name: frame.device,
      screen: { width: frame.width, height: frame.height },
      scale: frame.scale,
      serial: this.identity ? this.identity.serial : 'F2L000000000',
      udid: this.identity ? this.identity.udid : ''
    };
  };

  ViosShell.prototype.loadSettings = async function () {
    const saved = await this.fs.getMeta('shell.settings');
    if (saved) {
      if (saved.frame) this.state.frame = saved.frame;
      if (typeof saved.bootOnLoad === 'boolean') this.state.bootOnLoad = saved.bootOnLoad;
      if (saved.viewMode === 'framed' || saved.viewMode === 'launch' || saved.viewMode === 'fullscreen') {
        this.state.viewMode = saved.viewMode;
      }
      if (saved.preFullscreenMode === 'framed' || saved.preFullscreenMode === 'launch') {
        this.preFullscreenMode = saved.preFullscreenMode;
      }
    }
    if (!FRAMES[this.state.frame]) this.state.frame = 'island';
    this.state.fullscreen = false;
    window.ViosSerial.log('host: shell settings loaded (frame=' + this.state.frame + ', view=' + this.state.viewMode + ')');
  };

  ViosShell.prototype.saveSettings = async function () {
    await this.fs.setMeta('shell.settings', {
      frame: this.state.frame,
      viewMode: this.state.viewMode,
      preFullscreenMode: this.preFullscreenMode,
      bootOnLoad: this.state.bootOnLoad
    });
  };

  ViosShell.prototype.bindUI = function () {
    document.querySelectorAll('.tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        document.querySelectorAll('.tab').forEach((item) => item.classList.toggle('is-active', item === tab));
        document.querySelectorAll('.pane').forEach((pane) => {
          pane.classList.toggle('is-active', pane.dataset.pane === tab.dataset.pane);
        });
        if (tab.dataset.pane === 'files') this.renderFiles();
      });
    });

    document.querySelectorAll('.frame-option').forEach((option) => {
      option.addEventListener('click', () => this.applyFrame(option.dataset.frame, true));
    });

    document.querySelectorAll('#viewMode .segmented__item').forEach((option) => {
      option.addEventListener('click', () => {
        const mode = option.dataset.mode;
        if (mode === 'fullscreen') {
          this.enterFullscreen();
        } else if (this.isFullscreen()) {
          this.preFullscreenMode = mode;
          this.exitFullscreen();
        } else {
          this.applyViewMode(mode);
          this.saveSettings();
        }
      });
    });

    this.el.fullscreenButton.addEventListener('click', () => {
      if (this.state.fullscreen) this.exitFullscreen();
      else this.enterFullscreen();
    });
    this.el.launchButton.addEventListener('click', () => this.enterFullscreen());
    this.bindFullscreenExit();

    this.el.powerButton.addEventListener('click', () => {
      if (!this.firmwareRecord) return;
      if (this.powered) this.reboot();
      else this.boot();
    });

    this.el.screenOffBoot.addEventListener('click', () => this.boot());
    let lastHomePress = 0;
    this.el.homeButton.addEventListener('click', () => {
      if (!this.kernel || !this.kernel.pressHome) return;
      const now = Date.now();
      const doublePress = now - lastHomePress < 400;
      lastHomePress = now;
      if (doublePress && this.kernel.showSwitcher) this.kernel.showSwitcher();
      else this.kernel.pressHome();
    });

    this.el.btnInstall.addEventListener('click', () => this.installFirmware(false));
    this.el.btnCleanInstall.addEventListener('click', () => {
      if (window.confirm('Erase all user data and install this firmware as a clean system?')) {
        this.installFirmware(true);
      }
    });
    this.el.btnChooseFirmware.addEventListener('click', () => this.el.firmwareFile.click());
    this.el.firmwareFile.addEventListener('change', () => this.pickFirmwareFile());
    this.el.btnResetData.addEventListener('click', () => this.resetAllData());

    this.el.bootOnLoad.addEventListener('change', async () => {
      this.state.bootOnLoad = this.el.bootOnLoad.checked;
      await this.saveSettings();
    });

    this.el.fsUp.addEventListener('click', () => {
      this.fsCwd = window.viosPath.parentOf(this.fsCwd) || '/';
      this.renderFiles();
    });
    this.el.fsRefresh.addEventListener('click', () => this.renderFiles());

    this.el.btnClearLog.addEventListener('click', () => window.ViosSerial.clear());
    this.el.btnDownloadLog.addEventListener('click', () => window.ViosSerial.download('vios-serial.log'));
    this.el.serialForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const command = this.el.serialInput.value.trim();
      this.el.serialInput.value = '';
      if (!command) return;
      this.history.unshift(command);
      this.historyIndex = -1;
      this.runCommand(command);
    });
    this.el.serialInput.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        this.historyIndex = Math.min(this.historyIndex + 1, this.history.length - 1);
        this.el.serialInput.value = this.history[this.historyIndex] || '';
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        this.historyIndex = Math.max(this.historyIndex - 1, -1);
        this.el.serialInput.value = this.historyIndex >= 0 ? this.history[this.historyIndex] : '';
      }
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && this.state.fullscreen) this.exitFullscreen();
    });
    const syncFullscreen = () => {
      if (this.isFullscreen()) this.activateSimulator();
      else this.deactivateSimulator();
    };
    document.addEventListener('fullscreenchange', syncFullscreen);
    document.addEventListener('webkitfullscreenchange', syncFullscreen);
    document.addEventListener('MSFullscreenChange', syncFullscreen);

    window.addEventListener('resize', () => this.queueLayout());
  };

  ViosShell.prototype.queueLayout = function () {
    if (this.layoutQueued) return;
    this.layoutQueued = true;
    requestAnimationFrame(() => {
      this.layoutQueued = false;
      this.layout();
    });
  };

  ViosShell.prototype.layout = function () {
    if (this.state.viewMode !== 'framed') return;
    const device = this.el.device;
    const fit = this.el.stageFit;
    const body = device.querySelector('.device__body');
    const screen = this.el.deviceScreen;
    device.style.transform = 'none';
    fit.style.width = 'auto';
    fit.style.height = 'auto';
    void fit.offsetWidth;
    const bodyStyle = window.getComputedStyle(body);
    const horizontalInsets =
      parseFloat(bodyStyle.paddingLeft) + parseFloat(bodyStyle.paddingRight) +
      parseFloat(bodyStyle.borderLeftWidth) + parseFloat(bodyStyle.borderRightWidth);
    const verticalInsets =
      parseFloat(bodyStyle.paddingTop) + parseFloat(bodyStyle.paddingBottom) +
      parseFloat(bodyStyle.borderTopWidth) + parseFloat(bodyStyle.borderBottomWidth);
    const naturalWidth = screen.offsetWidth + horizontalInsets;
    const naturalHeight = screen.offsetHeight + verticalInsets;
    device.style.width = naturalWidth + 'px';
    device.style.height = naturalHeight + 'px';
    const stageRect = this.el.stage.getBoundingClientRect();
    const availableWidth = Math.max(240, stageRect.width - 56);
    const availableHeight = Math.max(360, stageRect.height - 86);
    const scale = Math.min(1, availableWidth / naturalWidth, availableHeight / naturalHeight);
    device.style.transform = 'scale(' + scale + ')';
    fit.style.width = naturalWidth * scale + 'px';
    fit.style.height = naturalHeight * scale + 'px';
  };

  ViosShell.prototype.syncMobileGestalt = async function (frame) {
    if (!this.fs) return null;
    const key = frame || this.state.frame;
    const spec = FRAMES[key] || FRAMES.island;
    const payload = mobileGestaltForFrame(key, this.identity);
    try {
      const directory = MOBILEGESTALT_PATH.slice(0, MOBILEGESTALT_PATH.lastIndexOf('/'));
      await this.fs.mkdirp(directory);
      await this.fs.writeJSON(MOBILEGESTALT_PATH, payload);
      this.mobileGestalt = payload;
      return payload;
    } catch (error) {
      window.ViosSerial.log('host: MobileGestalt update failed: ' + error.message, 'warn');
      return null;
    }
  };

  ViosShell.prototype.applyFrame = function (frame, persist) {
    if (!FRAMES[frame]) return;
    this.state.frame = frame;
    const spec = FRAMES[frame];
    this.el.device.dataset.frame = frame;
    this.el.deviceScreen.style.width = spec.width + 'px';
    this.el.deviceScreen.style.height = spec.height + 'px';
    this.el.stageMeta.textContent = spec.device + ' · ' + spec.width + ' × ' + spec.height + ' · ' + spec.label;
    document.querySelectorAll('.frame-option').forEach((option) => {
      option.classList.toggle('is-active', option.dataset.frame === frame);
    });
    this.queueLayout();
    const gestaltUpdate = this.syncMobileGestalt(frame);
    if (persist) {
      window.ViosSerial.log('host: device frame changed to ' + spec.label + ' (' + spec.model + ' @' + spec.scale + 'x)');
      this.saveSettings();
      gestaltUpdate.then((payload) => {
        if (!payload) return;
        window.ViosSerial.log('host: MobileGestalt updated for ' + spec.device + ' (' +
          spec.width + '×' + spec.height + ' @' + spec.scale + 'x)');
        if (this.kernel) window.ViosSerial.log('vXNU: MobileGestalt updated; restart to apply fully', 'warn');
      });
    }
  };

  ViosShell.prototype.isFullscreen = function () {
    return !!(document.fullscreenElement || document.webkitFullscreenElement || document.msFullscreenElement);
  };

  ViosShell.prototype.applyViewMode = function (mode) {
    const fullscreen = mode === 'fullscreen';
    const launch = mode === 'launch';
    this.state.fullscreen = fullscreen;
    this.state.viewMode = fullscreen ? 'fullscreen' : launch ? 'launch' : 'framed';
    document.body.classList.toggle('mode-fullscreen', fullscreen);
    document.body.classList.toggle('mode-launch', launch);
    document.body.classList.toggle('mode-framed', !fullscreen && !launch);
    document.querySelectorAll('#viewMode .segmented__item').forEach((option) => {
      option.classList.toggle('is-active', option.dataset.mode === this.state.viewMode);
    });
    this.el.fullscreenButton.textContent = fullscreen ? 'Exit Full Screen' : 'Launch';
    this.el.deviceScreen.style.width = FRAMES[this.state.frame].width + 'px';
    this.el.deviceScreen.style.height = FRAMES[this.state.frame].height + 'px';
    if (!fullscreen) this.queueLayout();
  };

  ViosShell.prototype.setLaunchState = function (state, message) {
    const button = this.el.launchButton;
    const hint = this.el.launchHint;
    if (!button || !hint) return;
    button.disabled = state === 'entering';
    button.textContent = state === 'entering' ? 'Entering full screen…' : 'Launch Simulator';
    if (state === 'idle') {
      hint.textContent = 'Full screen requires a click. Hold the pill at the top to exit.';
      hint.classList.remove('is-error');
    } else if (state === 'entering') {
      hint.textContent = 'Entering full screen…';
      hint.classList.remove('is-error');
    } else if (state === 'error') {
      hint.textContent = message || 'Full screen was blocked. Click Launch again.';
      hint.classList.add('is-error');
    }
  };

  ViosShell.prototype.activateSimulator = function () {
    if (this.launched) return;
    this.launched = true;
    this.applyViewMode('fullscreen');
    this.setLaunchState('idle');
    this.saveSettings();
    window.ViosSerial.log('host: simulator launched in fullscreen');
    if (this.firmwareRecord && this.firmwareRecord.bootAvailable && this.state.bootOnLoad && !this.powered) {
      setTimeout(() => {
        if (this.launched) this.boot();
      }, 180);
    }
  };

  ViosShell.prototype.deactivateSimulator = function () {
    if (!this.launched && !this.state.fullscreen) return;
    this.launched = false;
    this.applyViewMode(this.preFullscreenMode || 'framed');
    this.setLaunchState('idle');
    this.saveSettings();
    window.ViosSerial.log('host: fullscreen exited');
  };

  ViosShell.prototype.enterFullscreen = function () {
    if (this.isFullscreen()) {
      this.activateSimulator();
      return;
    }

    if (this.state.viewMode !== 'fullscreen') {
      this.preFullscreenMode = this.state.viewMode;
    }

    const element = document.documentElement;
    const requestFullscreen = element.requestFullscreen ||
      element.webkitRequestFullscreen ||
      element.msRequestFullscreen;

    if (!requestFullscreen) {
      this.setLaunchState('error', 'Fullscreen API is not supported by this browser.');
      window.ViosSerial.log('host: Fullscreen API is not supported', 'error');
      return;
    }

    this.setLaunchState('entering');
    let result;
    try {
      result = requestFullscreen.call(element);
    } catch (error) {
      this.setLaunchState('error', 'Full screen was blocked. Click Launch again.');
      window.ViosSerial.log('host: fullscreen request failed: ' + error.message, 'error');
      return;
    }

    if (result && typeof result.then === 'function') {
      result.then(() => {
        if (this.isFullscreen()) this.activateSimulator();
      }).catch((error) => {
        this.setLaunchState('error', 'Full screen was blocked. Click Launch again.');
        window.ViosSerial.log('host: fullscreen request failed: ' + error.message, 'error');
      });
    }
  };

  ViosShell.prototype.exitFullscreen = function () {
    if (!this.isFullscreen()) {
      this.deactivateSimulator();
      return;
    }

    const exitFullscreen = document.exitFullscreen ||
      document.webkitExitFullscreen ||
      document.msExitFullscreen;

    if (!exitFullscreen) {
      window.ViosSerial.log('host: Fullscreen API cannot exit this display', 'error');
      return;
    }

    try {
      const result = exitFullscreen.call(document);
      if (result && typeof result.catch === 'function') {
        result.catch((error) => {
          window.ViosSerial.log('host: fullscreen exit failed: ' + error.message, 'error');
        });
      }
    } catch (error) {
      window.ViosSerial.log('host: fullscreen exit failed: ' + error.message, 'error');
    }
  };

  ViosShell.prototype.bindFullscreenExit = function () {
    const button = this.el.fullscreenExit;
    const label = button.querySelector('.fullscreen-exit__label');
    const holdDuration = 900;
    let holdTimer = null;
    let holding = false;

    const cancelHold = () => {
      if (holdTimer) clearTimeout(holdTimer);
      holdTimer = null;
      holding = false;
      button.classList.remove('is-holding');
      label.textContent = 'Hold to exit';
    };

    const startHold = (event) => {
      if (!this.state.fullscreen || holding || event.repeat) return;
      if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      holding = true;
      button.classList.add('is-holding');
      label.textContent = 'Keep holding';
      holdTimer = setTimeout(() => {
        holdTimer = null;
        holding = false;
        button.classList.remove('is-holding');
        label.textContent = 'Hold to exit';
        if (this.state.fullscreen) this.exitFullscreen();
      }, holdDuration);
    };

    const releaseHold = () => {
      if (holding) cancelHold();
    };

    button.addEventListener('pointerdown', startHold);
    button.addEventListener('keydown', startHold);
    window.addEventListener('pointerup', releaseHold);
    window.addEventListener('pointercancel', releaseHold);
    button.addEventListener('keyup', (event) => {
      if (event.key === 'Enter' || event.key === ' ') releaseHold();
    });
    window.addEventListener('blur', releaseHold);
    button.addEventListener('contextmenu', (event) => event.preventDefault());
  };

  ViosShell.prototype.updatePowerButton = function () {
    if (!this.firmwareRecord) {
      this.el.powerButton.disabled = true;
      this.el.powerButton.textContent = 'Boot';
      return;
    }
    this.el.powerButton.disabled = false;
    this.el.powerButton.textContent = this.powered ? 'Restart' : 'Boot';
  };

  ViosShell.prototype.showScreenOff = function (title, text, bootable) {
    this.el.screenOff.hidden = false;
    this.el.screenOffTitle.textContent = title;
    this.el.screenOffText.textContent = text;
    this.el.screenOffBoot.hidden = !bootable;
  };

  ViosShell.prototype.hideScreenOff = function () {
    this.el.screenOff.hidden = true;
  };

  ViosShell.prototype.updateBadge = function () {
    if (this.firmwareRecord) {
      this.el.badge.textContent = 'vIOS ' + this.firmwareRecord.version + ' (' + this.firmwareRecord.build + ')';
    } else if (this.firmwareParsed) {
      this.el.badge.textContent = 'Firmware ready to install';
    } else {
      this.el.badge.textContent = 'No system installed';
    }
  };

  ViosShell.prototype.refreshFirmwareState = async function () {
    this.firmwareRecord = await window.ViosFirmware.installedInfo(this.fs);
    this.el.fwInstalled.textContent = this.firmwareRecord ? 'Yes' : 'No';
    if (this.firmwareRecord) {
      this.el.fwVersion.textContent = this.firmwareRecord.version;
      this.el.fwBuild.textContent = this.firmwareRecord.build || '—';
      this.el.fwSize.textContent = formatBytes(this.firmwareRecord.byteCount);
      this.el.fwFiles.textContent = String(this.firmwareRecord.fileCount || '—');
      if (this.firmwareRecord.bootAvailable && !this.powered) {
        this.showScreenOff('System installed', 'vIOS ' + this.firmwareRecord.version + ' is ready.', true);
      }
    } else {
      this.el.fwVersion.textContent = '—';
      this.el.fwBuild.textContent = '—';
      this.el.fwSize.textContent = '—';
      this.el.fwFiles.textContent = '—';
    }
    if (!this.powered) this.updatePowerButton();
    this.updateBadge();
  };

  ViosShell.prototype.loadDefaultFirmware = async function () {
    this.el.fwSource.textContent = 'Loading…';
    this.el.progressLabel.textContent = 'Looking for vIOS.vipsw';
    try {
      const source = await window.ViosFirmware.loadDefault('dist/vIOS.vipsw', 'dist/vIOS.vipsw.js');
      this.acceptFirmwareSource(source);
      window.ViosSerial.log('host: firmware loaded via ' + source.method + ' (' + source.name + ')');
    } catch (error) {
      this.el.fwSource.textContent = 'Not found';
      this.el.progressLabel.textContent = window.location.protocol === 'file:'
        ? 'Select a .vipsw file (file:// cannot fetch local files)'
        : 'Build the system or select a .vipsw file';
      window.ViosSerial.log('host: no firmware image loaded', 'warn');
      (error.attempts || [error.message]).forEach((attempt) => {
        window.ViosSerial.log('host:   ' + attempt, 'warn');
      });
    }
  };

  ViosShell.prototype.acceptFirmwareSource = function (source) {
    let parsed;
    try {
      parsed = window.ViosFirmware.parse(source.buffer);
    } catch (error) {
      this.firmwareSource = null;
      this.firmwareParsed = null;
      this.el.fwSource.textContent = 'Invalid image';
      this.el.progressLabel.textContent = error.message;
      window.ViosSerial.log('host: firmware rejected: ' + error.message, 'error');
      this.updateInstallButtons();
      return;
    }
    this.firmwareSource = source;
    this.firmwareParsed = parsed;
    const meta = parsed.meta;
    this.el.fwSource.textContent = source.name + ' · ' + source.method;
    this.el.fwVersion.textContent = meta.version;
    this.el.fwBuild.textContent = meta.build || '—';
    this.el.fwSize.textContent = formatBytes(source.buffer.byteLength);
    this.el.fwFiles.textContent = String(meta.fileCount || parsed.entries.filter((e) => e.type === 'file').length);
    this.el.progressLabel.textContent = 'Firmware verified';
    this.updateInstallButtons();
    this.updateBadge();
  };

  ViosShell.prototype.updateInstallButtons = function () {
    const ready = !!this.firmwareParsed && !this.busy;
    this.el.btnInstall.disabled = !ready;
    this.el.btnCleanInstall.disabled = !ready;
  };

  ViosShell.prototype.pickFirmwareFile = async function () {
    const file = this.el.firmwareFile.files && this.el.firmwareFile.files[0];
    this.el.firmwareFile.value = '';
    if (!file) return;
    window.ViosSerial.log('host: selected firmware ' + file.name + ' (' + formatBytes(file.size) + ')');
    try {
      const source = await window.ViosFirmware.fromFile(file);
      this.acceptFirmwareSource(source);
    } catch (error) {
      window.ViosSerial.log('host: cannot read firmware: ' + error.message, 'error');
    }
  };

  ViosShell.prototype.setProgress = function (value, label) {
    this.el.progressFill.style.width = Math.max(0, Math.min(1, value)) * 100 + '%';
    if (label) this.el.progressLabel.textContent = label;
  };

  ViosShell.prototype.installFirmware = async function (erase) {
    if (!this.firmwareParsed || this.busy) return;
    this.busy = true;
    this.powered = false;
    this.kernel = null;
    this.el.viosScreen.innerHTML = '';
    this.showScreenOff(erase ? 'Erasing system' : 'Updating system', 'Writing the firmware image to IndexedDB.', false);
    this.updatePowerButton();
    this.updateInstallButtons();
    this.setProgress(0, 'Starting installation');
    window.ViosSerial.log('host: ' + (erase ? 'clean' : 'update') + ' install of vIOS ' + this.firmwareParsed.meta.version, 'info');

    try {
      const record = await window.ViosFirmware.install(this.fs, this.firmwareParsed, {
        erase: erase,
        source: this.firmwareSource ? this.firmwareSource.method : 'local',
        log: (text, level) => window.ViosSerial.log(text, level),
        onProgress: (value, label) => this.setProgress(value, label)
      });
      this.firmwareRecord = record;
      await this.refreshFirmwareState();
      await this.refreshStorage();
      this.fsCwd = '/';
      await this.renderFiles();
      window.ViosSerial.log('host: installation complete');
      this.setProgress(1, 'Installed vIOS ' + record.version + ' (' + record.build + ')');
      await delay(250);
      this.busy = false;
      this.updateInstallButtons();
      if (this.launched || this.state.viewMode === 'framed') {
        this.boot();
      } else {
        this.showScreenOff('System installed', 'vIOS ' + record.version + ' is ready. Launch the simulator to boot.', true);
      }
    } catch (error) {
      this.busy = false;
      this.updateInstallButtons();
      this.setProgress(0, 'Installation failed');
      this.showScreenOff('Installation failed', error.message, !!this.firmwareRecord);
      window.ViosSerial.log('host: installation failed: ' + (error.stack || error.message), 'error');
      await this.refreshFirmwareState();
    }
  };

  ViosShell.prototype.resetAllData = async function () {
    const confirmed = window.confirm(
      'Reset all vIOS data?\n\nThis deletes the IndexedDB filesystem, including the installed system and all user data.'
    );
    if (!confirmed) return;
    this.powered = false;
    this.kernel = null;
    this.busy = true;
    this.el.viosScreen.innerHTML = '';
    window.ViosSerial.log('host: resetting virtual storage', 'warn');
    await this.fs.reset();
    this.firmwareRecord = null;
    this.identity = null;
    this.fsCwd = '/';
    this.busy = false;
    this.setProgress(0, 'Storage reset');
    this.showScreenOff('System not installed', 'Install a .vipsw firmware image to begin.', false);
    await this.loadIdentity();
    await this.loadSettings();
    await this.refreshFirmwareState();
    await this.refreshStorage();
    await this.renderFiles();
    this.updatePowerButton();
    this.updateInstallButtons();
    window.ViosSerial.log('host: storage reset complete');
  };

  ViosShell.prototype.refreshStorage = async function () {
    try {
      const usage = await this.fs.usage();
      this.el.storageBackend.textContent = this.fs.backend === 'indexeddb' ? 'IndexedDB' : 'Memory (fallback)';
      this.el.storageUsed.textContent = formatBytes(usage.bytes);
      this.el.storagePaths.textContent = usage.files + ' files / ' + usage.directories + ' dirs';
    } catch (error) {
      this.el.storageBackend.textContent = 'Unavailable';
      this.el.storageUsed.textContent = '—';
      this.el.storagePaths.textContent = '—';
    }
  };

  ViosShell.prototype.renderFiles = async function () {
    let listing;
    try {
      listing = await this.fs.list(this.fsCwd);
    } catch (error) {
      this.fsCwd = '/';
      try {
        listing = await this.fs.list('/');
      } catch (inner) {
        this.el.fsList.innerHTML = '<div class="fs-empty">Filesystem is not mounted</div>';
        return;
      }
    }

    this.el.fsPath.textContent = this.fsCwd;
    this.el.fsUp.disabled = this.fsCwd === '/';
    this.el.fsList.innerHTML = '';
    this.el.fsPreview.hidden = true;
    this.el.fsPreview.innerHTML = '';

    if (!listing.entries.length) {
      this.el.fsList.innerHTML = '<div class="fs-empty">Empty directory</div>';
      return;
    }

    listing.entries.forEach((entry) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'fs-item';
      const name = document.createElement('span');
      name.className = 'fs-item__name' + (entry.type === 'dir' || entry.type === 'link' ? ' fs-item__name--dir' : '');
      name.textContent = entry.name;
      const size = document.createElement('span');
      size.className = 'fs-item__size';
      size.textContent = entry.type === 'link' ? 'link → ' + entry.target : entry.type === 'dir' ? 'dir' : formatBytes(entry.size);
      row.append(name, size);
      row.addEventListener('click', () => {
        if (entry.type === 'dir' || entry.type === 'link') {
          this.fsCwd = entry.path;
          this.renderFiles();
        } else {
          this.previewFile(entry);
        }
      });
      this.el.fsList.appendChild(row);
    });
  };

  ViosShell.prototype.previewFile = async function (entry) {
    const preview = this.el.fsPreview;
    preview.hidden = false;
    preview.innerHTML = '';

    const head = document.createElement('div');
    head.className = 'fs-preview__head';
    const path = document.createElement('span');
    path.textContent = entry.path;
    const size = document.createElement('span');
    size.textContent = formatBytes(entry.size);
    head.append(path, size);

    const body = document.createElement('pre');
    try {
      if (TEXT_FILE.test(entry.name)) {
        const text = await this.fs.readText(entry.path);
        body.textContent = text.length > 12000 ? text.slice(0, 12000) + '\n…' : text;
      } else {
        const binary = await this.fs.readBinary(entry.path);
        body.textContent = 'Binary file · ' + formatBytes(binary.byteLength);
      }
    } catch (error) {
      body.textContent = error.message;
    }

    preview.append(head, body);
  };

  ViosShell.prototype.boot = async function () {
    if (this.booting) return;
    if (!this.firmwareRecord || !this.firmwareRecord.bootAvailable) {
      window.ViosSerial.log('host: cannot boot, no installed firmware', 'error');
      return;
    }
    this.booting = true;
    this.powered = true;
    this.kernel = null;
    this.hideScreenOff();
    this.el.viosScreen.innerHTML = '';
    this.updatePowerButton();
    window.ViosSerial.log('host: booting ' + this.firmwareRecord.bootPath);
    try {
      const bootPath = this.firmwareRecord.bootPath;
      if (!(await this.fs.exists(bootPath))) throw new Error('Boot loader not found: ' + bootPath);
      await this.syncMobileGestalt(this.state.frame);
      const source = await this.fs.readText(bootPath);
      new Function('VIOS', source)(this.bridge);
    } catch (error) {
      this.powered = false;
      this.showScreenOff('Boot failed', error.message, true);
      this.updatePowerButton();
      window.ViosSerial.log('host: boot failed: ' + (error.stack || error.message), 'error');
    } finally {
      setTimeout(() => { this.booting = false; }, 500);
    }
  };

  ViosShell.prototype.reboot = async function () {
    if (this.booting) return;
    this.powered = false;
    this.kernel = null;
    this.el.viosScreen.innerHTML = '';
    this.updatePowerButton();
    await delay(250);
    this.boot();
  };

  ViosShell.prototype.powerOff = function () {
    this.powered = false;
    this.kernel = null;
    this.el.viosScreen.innerHTML = '';
    this.showScreenOff('System is off', 'The virtual device is powered down.', !!this.firmwareRecord);
    this.updatePowerButton();
    window.ViosSerial.log('host: powered off');
  };

  ViosShell.prototype.applyErrorState = function (text) {
    if (/IndexedDB unavailable/i.test(text)) {
      this.el.storageBackend.textContent = 'Memory (fallback)';
    }
  };

  ViosShell.prototype.runCommand = async function (raw) {
    window.ViosSerial.log('vios> ' + raw, 'shell');
    const parts = raw.split(/\s+/);
    const command = (parts.shift() || '').toLowerCase();
    const rest = parts.join(' ');
    const print = (text, level) => window.ViosSerial.log(text, level);

    try {
      switch (command) {
        case 'help':
          print('ls [path]      list directory');
          print('cat <path>     print text file');
          print('stat <path>    show node details');
          print('rm <path>      remove file or directory');
          print('mkdir <path>   create directory');
          print('df             filesystem usage');
          print('prefs          print system preferences');
          print('devmode on|off toggle Developer Mode');
          print('boot           boot the installed system');
          print('reboot         restart the system');
          print('poweroff       power down');
          print('clear          clear serial output');
          break;
        case 'ls': {
          const path = rest || this.fsCwd;
          const listing = await this.fs.list(path);
          if (!listing.entries.length) print('(empty)');
          listing.entries.forEach((entry) => {
            print((entry.type === 'dir' ? 'd ' : '- ') + entry.name + (entry.type === 'dir' ? '/' : '  ' + formatBytes(entry.size)));
          });
          break;
        }
        case 'cat': {
          if (!rest) throw new Error('Usage: cat <path>');
          const text = await this.fs.readText(rest);
          text.slice(0, 4000).split('\n').forEach((line) => print(line));
          if (text.length > 4000) print('… output truncated');
          break;
        }
        case 'stat': {
          if (!rest) throw new Error('Usage: stat <path>');
          print(JSON.stringify(await this.fs.stat(rest), null, 2));
          break;
        }
        case 'rm': {
          if (!rest) throw new Error('Usage: rm <path>');
          await this.fs.removeTree(rest);
          print('removed ' + rest);
          await this.renderFiles();
          await this.refreshStorage();
          break;
        }
        case 'mkdir': {
          if (!rest) throw new Error('Usage: mkdir <path>');
          await this.fs.mkdirp(rest);
          print('created ' + rest);
          await this.renderFiles();
          break;
        }
        case 'df': {
          const usage = await this.fs.usage();
          print('backend : ' + this.fs.backend);
          print('files   : ' + usage.files);
          print('dirs    : ' + usage.directories);
          print('used    : ' + formatBytes(usage.bytes));
          break;
        }
        case 'prefs': {
          if (!this.kernel) throw new Error('Kernel is not running');
          print(JSON.stringify(await this.kernel.prefs.all(), null, 2));
          break;
        }
        case 'devmode': {
          if (!this.kernel) throw new Error('Kernel is not running');
          if (rest !== 'on' && rest !== 'off') throw new Error('Usage: devmode on|off');
          await this.kernel.developerMode.set(rest === 'on');
          print('Developer Mode ' + rest);
          break;
        }
        case 'boot':
          await this.boot();
          break;
        case 'reboot':
          await this.reboot();
          break;
        case 'poweroff':
          this.powerOff();
          break;
        case 'clear':
          window.ViosSerial.clear();
          break;
        default:
          print('Unknown command: ' + command + ' (try help)', 'warn');
      }
    } catch (error) {
      print(error.message, 'error');
    }
  };

  const shell = new ViosShell();
  window.viosShell = shell;
  shell.init().catch((error) => {
    window.ViosSerial.log('shell init failed: ' + (error.stack || error.message), 'error');
  });
})();
