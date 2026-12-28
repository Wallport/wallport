#!/bin/sh
# Rebuilds public/vendor/nostr.js: the hash and signature that Nostr relays ask for.
cd "$(dirname "$0")/.." || exit 1
printf '%s\n' 'export { schnorr } from "@noble/curves/secp256k1.js"; export { sha256 } from "@noble/hashes/sha2.js";' |
  npx esbuild --bundle --minify --format=iife --global-name=nostrCrypto --target=es2020 --legal-comments=inline --outfile=public/vendor/nostr.js
