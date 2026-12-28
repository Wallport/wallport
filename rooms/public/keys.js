/* Keys, sealed notes and signatures. Uses tweetnacl, because the browser's own
   crypto is missing from pages served over plain http on a local network. */
(function (WP) {
  "use strict";
  var ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

  function encode(bytes) {
    var out = "";
    for (var i = 0; i < bytes.length; i += 3) {
      var n = (bytes[i] << 16) | ((bytes[i + 1] || 0) << 8) | (bytes[i + 2] || 0);
      out += ALPHABET[n >> 18] + ALPHABET[(n >> 12) & 63];
      if (i + 1 < bytes.length) out += ALPHABET[(n >> 6) & 63];
      if (i + 2 < bytes.length) out += ALPHABET[n & 63];
    }
    return out;
  }
  function decode(text) {
    var out = new Uint8Array(Math.floor((text.length * 3) / 4));
    var bits = 0, held = 0, at = 0;
    for (var i = 0; i < text.length; i++) {
      var v = ALPHABET.indexOf(text[i]);
      if (v < 0) throw new Error("Not base64url");
      held = ((held << 6) | v) & 0xffffff;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out[at++] = (held >> bits) & 255;
      }
    }
    return out;
  }
  function toBytes(text) {
    var s = unescape(encodeURIComponent(text));
    var out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  function toText(bytes) {
    var s = "";
    for (var i = 0; i < bytes.length; i += 4096) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 4096));
    return decodeURIComponent(escape(s));
  }
  function hash(text) {
    return encode(nacl.hash(toBytes(text)).subarray(0, 32));
  }
  function random(bytes) {
    return encode(nacl.randomBytes(bytes));
  }

  /** A device's own pair. Its public key is its name in the room. */
  function newDevice() {
    var pair = nacl.box.keyPair();
    return { key: encode(pair.publicKey), secret: encode(pair.secretKey) };
  }
  /** The owner's signing pair. The public key is the room's id. */
  function newOwner() {
    var pair = nacl.sign.keyPair();
    return { room: encode(pair.publicKey), secret: encode(pair.secretKey) };
  }

  /** A signing pair for a member that the owner lets choose apps. */
  function newSigner() {
    var pair = newOwner();
    return { key: pair.room, secret: pair.secret };
  }

  /** Only `to` can open it, and it proves which device sealed it. */
  function seal(device, to, body) {
    var nonce = nacl.randomBytes(24);
    var box = nacl.box(toBytes(JSON.stringify(body)), nonce, decode(to), decode(device.secret));
    return device.key + "." + encode(nonce) + "." + encode(box);
  }
  function unseal(device, note) {
    try {
      var parts = note.split(".");
      var plain = nacl.box.open(decode(parts[2]), decode(parts[1]), decode(parts[0]), decode(device.secret));
      return plain ? { from: parts[0], body: JSON.parse(toText(plain)) } : null;
    } catch (e) {
      return null;
    }
  }

  function sign(secret, text) {
    return encode(nacl.sign.detached(toBytes(text), decode(secret)));
  }
  function verify(key, text, sig) {
    try {
      return nacl.sign.detached.verify(toBytes(text), decode(sig), decode(key));
    } catch (e) {
      return false;
    }
  }

  function invitePair(seed) {
    return nacl.sign.keyPair.fromSeed(nacl.hash(toBytes("wallport invite " + seed)).subarray(0, 32));
  }
  /** Shows that a person holds the room's join code, without the owner being there. */
  function makePass(seed, key, name) {
    return { key: key, name: name, sig: sign(encode(invitePair(seed).secretKey), key + " " + name) };
  }
  function checkPass(seed, pass) {
    return !!(
      seed && pass && typeof pass.key === "string" && typeof pass.name === "string" && pass.name.length <= 40 &&
      verify(encode(invitePair(seed).publicKey), pass.key + " " + pass.name, pass.sig)
    );
  }

  WP.keys = {
    encode: encode, decode: decode, hash: hash, random: random, newDevice: newDevice, newOwner: newOwner, newSigner: newSigner,
    seal: seal, unseal: unseal, sign: sign, verify: verify, makePass: makePass, checkPass: checkPass
  };
})(typeof window === "undefined" ? (globalThis.WP = globalThis.WP || {}) : (window.WP = window.WP || {}));
