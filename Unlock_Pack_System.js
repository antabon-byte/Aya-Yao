/**
 * ============================================================================
 * AYA ET YAO — SYSTÈME CENTRAL DE DÉBLOCAGE DES PACKS PAR CLASSE
 * Version : 2.0.0
 *
 * Responsabilités :
 * 1. Centraliser l'état des sections débloquées de façon permanente :
 *    - Mémoire vive (instantanée, zéro latence)
 *    - localStorage (persistance rapide web / WebView)
 *    - IndexedDB (persistance robuste côté appareil)
 *    - Pont vers la facturation native Android (Google Play Billing)
 * 2. Fournir un point d'entrée unique pour l'achat via Google Play Billing
 *    (pont natif « AndroidBilling ») et la vérification de clé de licence Chariow.
 * 3. Notifier instantanément l'interface (menus de classe, badges, modales, toasts)
 *    dès qu'une classe est débloquée, sans rechargement de page.
 * ============================================================================
 */
(function (global) {
  'use strict';

  var STORAGE_KEY_UNLOCKS = 'aya_yao_permanent_unlocks_v1';
  var STORAGE_KEY_DEVICE_ID = 'aya_yao_device_id_v1';
  var DB_NAME = 'AyaYaoUnlockDB';
  var DB_VERSION = 1;
  var DB_STORE = 'unlocks';

  var DEFAULT_CONFIG = {
    verifyUrl: 'https://api.chariow.com/v1/licenses/activate',
    validateUrl: 'https://api.chariow.com/v1/licenses/validate',
    productId: 'prd_hlbn4vbl',
    currency: 'XOF',
    amountXOF: 10000,
    timeoutMs: 15000,
    // ID des produits (achats uniques non consommables) créés dans la Play Console.
    // Clé = section, valeur = ID du produit. Surchargeable via window.AYA_YAO_UNLOCK_CONFIG.playProductIds
    playProductIds: {
      ps: 'pack_petite_section_',
      ms: 'pack_moyenne_section_',
      gs: 'pack_grande_section_'
    },
    // ID des produits Chariow (codes d'activation) par section.
    // Si une section n'a pas d'ID propre, l'ID par défaut (productId) est utilisé.
    chariowProductIds: {
      ps: 'prd_hlbn4vbl',
      ms: 'prd_2k0v4dsu',
      gs: 'prd_pvlv8ytv'
    }
  };

  function getChariowProductId(sectionId) {
    var norm = normalizeSectionId(sectionId);
    var map = config.chariowProductIds || {};
    return (norm && map[norm]) || config.productId;
  }

  var SECTION_META = {
    ps: { id: 'ps', label: 'Petite Section', shortLabel: 'PS' },
    ms: { id: 'ms', label: 'Moyenne Section', shortLabel: 'MS' },
    gs: { id: 'gs', label: 'Grande Section', shortLabel: 'GS' },
    cp: { id: 'cp', label: 'CP', shortLabel: 'CP' },
    ce1: { id: 'ce1', label: 'CE1', shortLabel: 'CE1' },
    ce2: { id: 'ce2', label: 'CE2', shortLabel: 'CE2' },
    cm1: { id: 'cm1', label: 'CM1', shortLabel: 'CM1' },
    cm2: { id: 'cm2', label: 'CM2', shortLabel: 'CM2' }
  };

  var config = Object.assign({}, DEFAULT_CONFIG, global.AYA_YAO_UNLOCK_CONFIG || {});
  var unlockedMap = Object.create(null);
  var listeners = [];
  var dbPromise = null;

  function normalizeSectionId(sectionId) {
    if (!sectionId) return '';
    var s = String(sectionId).trim().toLowerCase();
    if (s === 'maternelle') return 'ps';
    return SECTION_META[s] ? s : s;
  }

  function getSectionLabel(sectionId) {
    var norm = normalizeSectionId(sectionId);
    return (SECTION_META[norm] && SECTION_META[norm].label) || String(sectionId || '').toUpperCase();
  }

  // --- Google Play Billing : état reçu du pont natif ---
  var playPrices = Object.create(null);   // productId -> prix localisé (ex : "10 000 FCFA")
  var playReady = false;

  function getPlayProductId(sectionId) {
    var norm = normalizeSectionId(sectionId);
    var map = config.playProductIds || {};
    return (norm && map[norm]) || '';
  }

  function hasNativeBilling() {
    return !!(global.AndroidBilling && typeof global.AndroidBilling.buy === 'function');
  }

  function getPriceLabel(sectionId) {
    var norm = normalizeSectionId(sectionId);
    var playPid = getPlayProductId(norm);
    if (playPid && playPrices[playPid]) return String(playPrices[playPid]);
    var customPrices = config.pricesBySection && typeof config.pricesBySection === 'object'
      ? config.pricesBySection
      : null;
    var rawAmount = (norm && customPrices && customPrices[norm] != null)
      ? customPrices[norm]
      : config.amountXOF;
    var amount = Number(rawAmount);
    if (!isFinite(amount) || amount <= 0) amount = 10000;
    var formatted = amount.toLocaleString('fr-FR');
    var cur = config.currency || 'XOF';
    return formatted + ' ' + cur;
  }

  function getAllSectionIds() {
    return Object.keys(SECTION_META);
  }

  function getDeviceId() {
    try {
      var existing = global.localStorage ? global.localStorage.getItem(STORAGE_KEY_DEVICE_ID) : '';
      if (existing && existing.length >= 8) return existing;
      var generated = 'dev_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
      if (global.localStorage) {
        global.localStorage.setItem(STORAGE_KEY_DEVICE_ID, generated);
      }
      return generated;
    } catch (_) {
      return 'dev_fallback_' + Math.random().toString(36).slice(2, 10);
    }
  }

  function readLocalStorageUnlocks() {
    var result = Object.create(null);
    try {
      if (!global.localStorage) return result;
      var raw = global.localStorage.getItem(STORAGE_KEY_UNLOCKS);
      if (!raw) return result;
      var parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        parsed.forEach(function (item) {
          var id = normalizeSectionId(typeof item === 'string' ? item : item && item.sectionId);
          if (id) {
            result[id] = typeof item === 'object' && item !== null ? item : { unlocked: true, sectionId: id };
          }
        });
      } else if (parsed && typeof parsed === 'object') {
        Object.keys(parsed).forEach(function (k) {
          var id = normalizeSectionId(k);
          var entry = parsed[k];
          if (id && entry) {
            result[id] = typeof entry === 'object' ? Object.assign({ sectionId: id }, entry) : { sectionId: id, unlocked: Boolean(entry) };
          }
        });
      }
    } catch (_) {}
    return result;
  }

  function writeLocalStorageUnlocks() {
    try {
      if (!global.localStorage) return;
      global.localStorage.setItem(STORAGE_KEY_UNLOCKS, JSON.stringify(unlockedMap));
    } catch (_) {}
  }

  function openUnlockDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve) {
      try {
        var idb = global.indexedDB || global.mozIndexedDB || global.webkitIndexedDB || global.msIndexedDB;
        if (!idb) {
          resolve(null);
          return;
        }
        var req = idb.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = function (ev) {
          var db = ev.target.result;
          if (!db.objectStoreNames.contains(DB_STORE)) {
            db.createObjectStore(DB_STORE, { keyPath: 'sectionId' });
          }
        };
        req.onsuccess = function (ev) {
          resolve(ev.target.result);
        };
        req.onerror = function () {
          resolve(null);
        };
      } catch (_) {
        resolve(null);
      }
    });
    return dbPromise;
  }

  function readIndexedDBUnlocks() {
    return openUnlockDB().then(function (db) {
      if (!db) return Object.create(null);
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(DB_STORE, 'readonly');
          var store = tx.objectStore(DB_STORE);
          var req = store.getAll();
          req.onsuccess = function () {
            var map = Object.create(null);
            var rows = req.result || [];
            rows.forEach(function (row) {
              var id = normalizeSectionId(row && row.sectionId);
              if (id && row.unlocked !== false) {
                map[id] = Object.assign({}, row, { sectionId: id, unlocked: true });
              }
            });
            resolve(map);
          };
          req.onerror = function () {
            resolve(Object.create(null));
          };
        } catch (_) {
          resolve(Object.create(null));
        }
      });
    });
  }

  function writeIndexedDBUnlock(record) {
    return openUnlockDB().then(function (db) {
      if (!db) return false;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(DB_STORE, 'readwrite');
          var store = tx.objectStore(DB_STORE);
          var req = store.put(record);
          req.onsuccess = function () { resolve(true); };
          req.onerror = function () { resolve(false); };
        } catch (_) {
          resolve(false);
        }
      });
    });
  }

  function emitChange(detail) {
    detail = detail || {};
    if (!detail.unlocked) {
      var um = {};
      getUnlockedSections().forEach(function (id) { um[id] = true; });
      detail.unlocked = um;
    }
    listeners.slice().forEach(function (fn) {
      try {
        fn(detail);
      } catch (_) {}
    });
    try {
      if (typeof global.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        global.dispatchEvent(new CustomEvent('ayayao:unlock-changed', { detail: detail }));
      }
    } catch (_) {}
  }

  function mergeRecordIntoMemory(record) {
    if (!record) return false;
    var id = normalizeSectionId(record.sectionId);
    if (!id) return false;
    var wasUnlocked = Boolean(unlockedMap[id] && unlockedMap[id].unlocked);
    var merged = Object.assign(
      {
        sectionId: id,
        unlocked: true,
        source: 'unknown',
        code: '',
        unlockedAt: Date.now()
      },
      unlockedMap[id] || {},
      record,
      { sectionId: id, unlocked: true }
    );
    unlockedMap[id] = merged;
    return !wasUnlocked;
  }

  function hydrateFromStorage() {
    var lsMap = readLocalStorageUnlocks();
    var anyAdded = false;
    Object.keys(lsMap).forEach(function (k) {
      if (lsMap[k] && lsMap[k].unlocked !== false) {
        if (mergeRecordIntoMemory(lsMap[k])) anyAdded = true;
      }
    });
    writeLocalStorageUnlocks();

    return readIndexedDBUnlocks().then(function (idbMap) {
      var idbAdded = false;
      Object.keys(idbMap).forEach(function (k) {
        if (mergeRecordIntoMemory(idbMap[k])) {
          idbAdded = true;
        }
        writeIndexedDBUnlock(unlockedMap[k]);
      });
      if (idbAdded || anyAdded) {
        writeLocalStorageUnlocks();
        emitChange({
          type: 'hydrated',
          unlockedSections: getUnlockedSections()
        });
      }
      return getUnlockedSections();
    });
  }

  function isSectionUnlocked(sectionId) {
    var id = normalizeSectionId(sectionId);
    if (!id) return false;
    if (unlockedMap[id] && unlockedMap[id].unlocked === true) {
      return true;
    }
    var lsMap = readLocalStorageUnlocks();
    if (lsMap[id] && lsMap[id].unlocked === true) {
      mergeRecordIntoMemory(lsMap[id]);
      return true;
    }
    return false;
  }

  function isSectionLocked(sectionId) {
    return !isSectionUnlocked(sectionId);
  }

  function getUnlockedSections() {
    return Object.keys(unlockedMap).filter(function (k) {
      return unlockedMap[k] && unlockedMap[k].unlocked === true;
    });
  }

  function getUnlockDetails(sectionId) {
    var id = normalizeSectionId(sectionId);
    return unlockedMap[id] ? Object.assign({}, unlockedMap[id]) : null;
  }

  function grantPermanentUnlock(sectionId, source, codeOrMeta) {
    var id = normalizeSectionId(sectionId);
    if (!id) return null;

    var meta = typeof codeOrMeta === 'object' && codeOrMeta !== null
      ? codeOrMeta
      : { code: codeOrMeta ? String(codeOrMeta).trim() : '' };

    var record = Object.assign(
      {
        sectionId: id,
        unlocked: true,
        source: source || 'manual',
        code: meta.code || '',
        transactionId: meta.transactionId || '',
        deviceId: getDeviceId(),
        unlockedAt: Date.now()
      },
      unlockedMap[id] || {},
      {
        sectionId: id,
        unlocked: true,
        source: source || (unlockedMap[id] && unlockedMap[id].source) || 'manual',
        code: meta.code || (unlockedMap[id] && unlockedMap[id].code) || '',
        transactionId: meta.transactionId || (unlockedMap[id] && unlockedMap[id].transactionId) || '',
        deviceId: getDeviceId(),
        unlockedAt: (unlockedMap[id] && unlockedMap[id].unlockedAt) || Date.now()
      }
    );

    unlockedMap[id] = record;
    writeLocalStorageUnlocks();
    writeIndexedDBUnlock(record);

    try {
      if (global.AndroidBilling && typeof global.AndroidBilling.markUnlocked === 'function') {
        global.AndroidBilling.markUnlocked(id, record.source, record.code || record.transactionId || '');
      }
    } catch (_) {}

    emitChange({
      type: 'unlocked',
      sectionId: id,
      label: getSectionLabel(id),
      record: Object.assign({}, record),
      unlockedSections: getUnlockedSections()
    });

    return Object.assign({}, record);
  }

  function revokeUnlock(sectionId) {
    var id = normalizeSectionId(sectionId);
    if (!id) return;
    delete unlockedMap[id];
    writeLocalStorageUnlocks();
    openUnlockDB().then(function (db) {
      if (!db) return;
      try {
        var tx = db.transaction(DB_STORE, 'readwrite');
        tx.objectStore(DB_STORE).delete(id);
      } catch (_) {}
    });
    emitChange({
      type: 'revoked',
      sectionId: id,
      unlockedSections: getUnlockedSections()
    });
  }

  function isResponseValid(body) {
    if (!body || typeof body !== 'object') return false;
    var d = body.data && typeof body.data === 'object' ? body.data : {};
    if (body.is_expired === true || d.is_expired === true) return false;

    var validFlag =
      body.is_valid === true ||
      d.is_valid === true ||
      body.valid === true ||
      d.valid === true ||
      body.activated === true ||
      d.activated === true ||
      body.success === true;

    var status = String(body.status || d.status || '').toLowerCase();
    var statusOk = status === 'active' || status === 'valid' || status === 'activated';

    if (d.device_activated === false && d.can_activate === false) {
      return false;
    }

    return Boolean(validFlag || statusOk);
  }

  function postLicenseEndpoint(url, payload) {
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = null;
    if (controller && config.timeoutMs > 0) {
      timer = setTimeout(function () {
        try { controller.abort(); } catch (_) {}
      }, config.timeoutMs);
    }

    return fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify(payload),
      signal: controller ? controller.signal : undefined
    })
      .then(function (res) {
        return res.text().then(function (text) {
          var parsed = null;
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch (_) {
            parsed = { raw: text };
          }
          return { ok: res.ok, status: res.status, body: parsed };
        });
      })
      .finally(function () {
        if (timer) clearTimeout(timer);
      });
  }

  function verifyChariowKey(keyInput, sectionId) {
    var cleanKey = String(keyInput || '').trim().toUpperCase();
    var sid = normalizeSectionId(sectionId);

    if (sid && isSectionUnlocked(sid)) {
      return Promise.resolve({
        ok: true,
        alreadyUnlocked: true,
        sectionId: sid,
        message: getSectionLabel(sid) + ' déjà débloquée.'
      });
    }

    if (!cleanKey || cleanKey.length < 6) {
      return Promise.resolve({
        ok: false,
        code: 'INVALID_FORMAT',
        message: 'Veuillez saisir une clé d’activation valide.'
      });
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return Promise.resolve({
        ok: false,
        code: 'OFFLINE',
        message: 'Connexion internet requise pour vérifier la clé d’activation.'
      });
    }

    if (typeof fetch !== 'function') {
      return Promise.resolve({
        ok: false,
        code: 'NO_FETCH',
        message: 'La vérification réseau n’est pas disponible dans cet environnement.'
      });
    }

    var payload = {
      product_id: getChariowProductId(sid),
      license_key: cleanKey,
      device_identifier: getDeviceId()
    };

    return postLicenseEndpoint(config.verifyUrl, payload)
      .then(function (attempt) {
        if (!attempt.ok && attempt.status === 400 && config.validateUrl) {
          return postLicenseEndpoint(config.validateUrl, payload).then(function (fallback) {
            return fallback.ok ? fallback : attempt;
          });
        }
        return attempt;
      })
      .then(function (result) {
        var body = result.body || {};
        var dataObj = body.data && typeof body.data === 'object' ? body.data : {};

        if (result.ok && isResponseValid(body)) {
          var record = sid ? grantPermanentUnlock(sid, 'chariow', cleanKey) : null;
          return {
            ok: true,
            sectionId: sid,
            record: record,
            message: body.message || 'Clé d’activation vérifiée. Déblocage permanent activé !'
          };
        }

        var serverMsg = body.message || body.error || dataObj.message || '';
        return {
          ok: false,
          code: 'REJECTED',
          status: result.status,
          message: serverMsg || 'Clé d’activation refusée par Chariow.'
        };
      })
      .catch(function (err) {
        var isAbort = err && err.name === 'AbortError';
        return {
          ok: false,
          code: isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
          message: isAbort
            ? 'La vérification a expiré. Vérifiez votre connexion et réessayez.'
            : 'Erreur réseau lors de la vérification de la clé.'
        };
      });
  }

  // --- Google Play Billing -------------------------------------------------
  // Le paiement est réalisé par le code natif Android (BillingClient) exposé via
  // window.AndroidBilling.buy(productId). Le résultat revient par window.onBillingState.
  function payWithGooglePlay(sectionId) {
    var sid = normalizeSectionId(sectionId);
    var label = getSectionLabel(sid);

    if (sid && isSectionUnlocked(sid)) {
      return Promise.resolve({
        ok: true,
        alreadyUnlocked: true,
        sectionId: sid,
        message: label + ' est déjà débloquée.'
      });
    }

    if (!hasNativeBilling()) {
      return Promise.resolve({
        ok: false,
        code: 'NOT_SUPPORTED',
        message: 'Le paiement Google Play n’est disponible que dans l’application installée depuis le Play Store.'
      });
    }

    var productId = getPlayProductId(sid);
    if (!productId) {
      return Promise.resolve({
        ok: false,
        code: 'NO_PRODUCT',
        message: 'Aucun produit Google Play n’est associé à cette section.'
      });
    }

    try {
      global.AndroidBilling.buy(productId);
      return Promise.resolve({
        ok: true,
        pending: true,
        sectionId: sid,
        message: 'Ouverture de Google Play…'
      });
    } catch (_) {
      return Promise.resolve({
        ok: false,
        code: 'BILLING_ERROR',
        message: 'Impossible d’ouvrir Google Play. Réessayez dans un instant.'
      });
    }
  }

  function restorePurchases() {
    if (!hasNativeBilling() || typeof global.AndroidBilling.refresh !== 'function') {
      return Promise.resolve({
        ok: false,
        message: 'La restauration n’est disponible que dans l’application installée depuis le Play Store.'
      });
    }
    try {
      global.AndroidBilling.refresh();
      return Promise.resolve({ ok: true, pending: true, message: 'Recherche de vos achats Google Play…' });
    } catch (_) {
      return Promise.resolve({ ok: false, message: 'Impossible de contacter Google Play.' });
    }
  }

  // Rappel appelé par le code natif : { owned: [productId], prices: {productId: "prix"}, message }
  function handleBillingState(state) {
    state = state || {};
    playReady = true;
    if (state.prices && typeof state.prices === 'object') {
      Object.keys(state.prices).forEach(function (pid) {
        if (state.prices[pid]) playPrices[pid] = String(state.prices[pid]);
      });
    }
    var owned = Array.isArray(state.owned) ? state.owned : [];
    var map = config.playProductIds || {};
    var granted = false;
    Object.keys(map).forEach(function (sec) {
      if (owned.indexOf(map[sec]) !== -1) {
        var wasUnlocked = isSectionUnlocked(sec);
        grantPermanentUnlock(sec, 'google_play', { transactionId: map[sec] });
        if (!wasUnlocked) granted = true;
      }
    });
    // Les déblocages existants (ex. code Chariow) ne sont jamais révoqués ici.
    emitChange({
      type: 'billing',
      granted: granted,
      unlockedSections: getUnlockedSections(),
      message: state.message || ''
    });
  }

  global.onBillingState = handleBillingState;

  function subscribe(listener) {
    if (typeof listener !== 'function') return function () {};
    listeners.push(listener);
    return function unsubscribe() {
      var idx = listeners.indexOf(listener);
      if (idx !== -1) listeners.splice(idx, 1);
    };
  }

  hydrateFromStorage();

  try {
    if (hasNativeBilling() && typeof global.AndroidBilling.refresh === 'function') {
      global.AndroidBilling.refresh();
    }
  } catch (_) {}

  var api = {
    version: '2.0.0',
    config: config,
    SECTION_META: SECTION_META,
    normalizeSectionId: normalizeSectionId,
    getSectionLabel: getSectionLabel,
    getPriceLabel: getPriceLabel,
    getAllSectionIds: getAllSectionIds,
    getDeviceId: getDeviceId,
    isSectionUnlocked: isSectionUnlocked,
    isSectionLocked: isSectionLocked,
    getUnlockedSections: getUnlockedSections,
    getUnlockDetails: getUnlockDetails,
    grantPermanentUnlock: grantPermanentUnlock,
    revokeUnlock: revokeUnlock,
    verifyChariowKey: verifyChariowKey,
    payWithGooglePlay: payWithGooglePlay,
    restorePurchases: restorePurchases,
    hasNativeBilling: hasNativeBilling,
    hydrateFromStorage: hydrateFromStorage,
    subscribe: subscribe
  };

  global.Unlock_Pack_System = api;
})(typeof window !== 'undefined' ? window : this);